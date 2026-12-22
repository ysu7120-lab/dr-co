import type { DatabaseSync } from "node:sqlite";
import { postIfNew, prepareBriefing, type ExternalEntry } from "@drco/autonomy";
import { ensureWorkSchema } from "@drco/workmodel";
import { localDate } from "@drco/workspace";
import { Auth, oauthLogin, type TokenResponse } from "./auth.js";
import { CONNECTORS } from "./connectors/index.js";
import { Http, HttpError } from "./http.js";
import { ConnStore, sha } from "./store.js";
import { AuthError, type ConnConfig, type ConnKind, type Connection, type ConnectorCtx, type ExtAction, type ExternalItem } from "./types.js";
import type { TokenVault } from "./vault.js";

const DEFAULT_HOST: Partial<Record<ConnKind, string>> = { github: "https://api.github.com", gchat: "https://chat.googleapis.com", figma: "https://api.figma.com" };

export interface HubDeps {
  db: DatabaseSync;
  vault: TokenVault;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** 동기화 최소 간격(ms). 기본 10분 */
  intervalMs?: number;
}

export interface SyncReport {
  connId: string;
  ok: boolean;
  fetched: number;
  added: number;
  changed: number;
  requests: number;
  error?: string;
}

const KIND_LABEL: Record<ConnKind, string> = { jira: "Jira", github: "GitHub", gitlab: "GitLab", gchat: "Google Chat", figma: "Figma" };

/** 외부 도구 연결의 중심: 연결·상태 확인·변경분 동기화·일 모델 연결·브리핑에 줄 항목 */
export class ConnectorHub {
  readonly store: ConnStore;
  readonly auth: Auth;
  private readonly now: () => Date;
  private lastRun = new Map<string, number>();
  /** 동기화로 바뀐 것이 있을 때(브리핑을 다시 만들 때 쓴다) */
  onChanged: (() => void) | null = null;

  constructor(private readonly d: HubDeps) {
    this.now = d.now ?? (() => new Date());
    ensureWorkSchema(d.db);
    this.store = new ConnStore(d.db, this.now);
    this.auth = new Auth(this.store, d.vault, (c) => this.httpFor(c), () => this.now().getTime());
  }

  origins(c: Pick<Connection, "kind" | "config">): string[] {
    const out = new Set<string>();
    const host = c.config.baseUrl ?? DEFAULT_HOST[c.kind];
    if (host) out.add(new URL(host).origin);
    if (c.config.oauth?.tokenUrl) out.add(new URL(c.config.oauth.tokenUrl).origin);
    return [...out];
  }
  httpFor(c: Pick<Connection, "kind" | "config">): Http {
    return new Http(this.origins(c), 15_000, this.d.fetchImpl);
  }
  private ctx(c: Connection, http = this.httpFor(c)): ConnectorCtx {
    return { cfg: c.config, token: () => this.auth.token(c.id), http, now: this.now(), who: c.who };
  }

  /**
   * 연결한다. 토큰은 보관소에만 저장하고, 바로 상태를 확인한다. 실패하면 연결과 토큰을 지운다.
   * 토큰은 사용자가 앱 화면에 직접 입력하거나 브라우저 로그인(OAuth)으로 받은 것이다.
   */
  async connect(o: { kind: ConnKind; name?: string; config: ConnConfig; token: string; refreshToken?: string; expiresInSec?: number; clientSecret?: string }): Promise<{ ok: true; connection: Connection } | { ok: false; error: string }> {
    if (!CONNECTORS[o.kind]) return { ok: false, error: "지원하지 않는 도구다" };
    if (!o.token.trim()) return { ok: false, error: "토큰이 비어 있다" };
    const cfg = { auth: "pat" as const, ...o.config };
    const need = o.kind === "jira" || o.kind === "gitlab";
    if (need && !cfg.baseUrl) return { ok: false, error: `${KIND_LABEL[o.kind]} 서버 주소가 필요하다` };
    if (o.kind === "jira" && cfg.flavor !== "datacenter" && !cfg.email) return { ok: false, error: "Jira Cloud 는 이메일이 필요하다" };
    if (cfg.baseUrl) {
      try {
        const u = new URL(cfg.baseUrl);
        if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))) return { ok: false, error: "서버 주소는 https 여야 한다" };
      } catch { return { ok: false, error: "서버 주소 형식이 맞지 않는다" }; }
    }
    const conn = this.store.create(o.kind, o.name?.trim() || KIND_LABEL[o.kind], cfg);
    try {
      await this.auth.saveToken(conn.id, o.token.trim(), { refresh: o.refreshToken, expiresInSec: o.expiresInSec });
      if (o.clientSecret) await this.d.vault.set(`conn:${conn.id}:client_secret`, o.clientSecret);
      const h = await this.health(conn.id);
      if (!h.ok) throw new Error(h.error);
      return { ok: true, connection: this.store.get(conn.id) as Connection };
    } catch (e) {
      await this.disconnect(conn.id);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 브라우저 로그인으로 연결한다(OAuth). 사용자가 브라우저에서 직접 로그인·동의한다. */
  async connectOAuth(o: { kind: ConnKind; name?: string; config: ConnConfig; authorizeUrl: string; tokenUrl: string; clientId: string; clientSecret?: string; scopes: string[]; openBrowser: (url: string) => void | Promise<void> }): ReturnType<ConnectorHub["connect"]> {
    const cfg: ConnConfig = { ...o.config, auth: "oauth", oauth: { tokenUrl: o.tokenUrl, clientId: o.clientId } };
    const http = this.httpFor({ kind: o.kind, config: cfg });
    let t: TokenResponse;
    try {
      t = await oauthLogin({ authorizeUrl: o.authorizeUrl, tokenUrl: o.tokenUrl, clientId: o.clientId, clientSecret: o.clientSecret, scopes: o.scopes, http, openBrowser: o.openBrowser });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return this.connect({ kind: o.kind, name: o.name, config: cfg, token: t.access_token, refreshToken: t.refresh_token, expiresInSec: t.expires_in ?? 3600, clientSecret: o.clientSecret });
  }

  async disconnect(id: string): Promise<void> {
    await this.auth.forget(id).catch(() => undefined);
    await this.d.vault.delete(`conn:${id}:client_secret`).catch(() => undefined);
    this.store.remove(id);
  }

  async health(id: string): Promise<{ ok: boolean; who?: string; error?: string }> {
    const c = this.store.get(id);
    if (!c) return { ok: false, error: "연결이 없다" };
    try {
      const r = await CONNECTORS[c.kind].health(this.ctx(c));
      this.store.setStatus(id, "connected", { who: r.who });
      return { ok: true, who: r.who };
    } catch (e) {
      const msg = this.explain(e);
      this.store.setStatus(id, e instanceof AuthError ? "needs_reauth" : "error", { error: msg });
      return { ok: false, error: msg };
    }
  }

  private explain(e: unknown): string {
    if (e instanceof AuthError) return `${e.message}. 설정에서 다시 연결한다`;
    if (e instanceof HttpError) return e.status === 429 || e.status === 0 || e.status === 403 ? e.message : `서버가 오류를 돌려줬다(${e.status})`;
    return e instanceof Error ? e.message : String(e);
  }

  /** 마지막 위치 이후 바뀐 것만 가져와 거울에 반영한다. 인증이 거부되면 한 번 갱신해 다시 해 본다. */
  async sync(id: string): Promise<SyncReport> {
    const c = this.store.get(id);
    if (!c) return { connId: id, ok: false, fetched: 0, added: 0, changed: 0, requests: 0, error: "연결이 없다" };
    const impl = CONNECTORS[c.kind];
    const http = this.httpFor(c);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const before = http.requests;
        const r = await impl.sync(this.ctx(c, http), this.store.cursor(id));
        const { added, changed } = this.store.apply(id, r.items, r.cursor, http.requests - before);
        this.store.setStatus(id, "connected");
        this.link();
        return { connId: id, ok: true, fetched: r.items.length, added, changed, requests: http.requests - before };
      } catch (err) {
        let e: unknown = err;
        if (e instanceof AuthError && attempt === 0 && c.config.auth === "oauth") {
          try { await this.auth.refresh(c); continue; } catch (e2) { e = e2; /* 갱신 실패의 종류(거절/일시 오류)로 아래에서 상태를 정한다 */ }
        }
        const msg = this.explain(e);
        if (e instanceof AuthError) this.store.setStatus(id, "needs_reauth", { error: msg });
        else this.store.setStatus(id, "error", { error: msg });
        return { connId: id, ok: false, fetched: 0, added: 0, changed: 0, requests: http.requests, error: msg };
      }
    }
    return { connId: id, ok: false, fetched: 0, added: 0, changed: 0, requests: 0, error: "동기화하지 못했다" };
  }

  async syncAll(): Promise<SyncReport[]> {
    const out: SyncReport[] = [];
    for (const c of this.store.list()) if (c.status !== "needs_reauth") out.push(await this.sync(c.id));
    return out;
  }

  /** 번호·주소가 일 모델 항목(글·출처 문장)에 적혀 있으면 연결한다. AI 를 부르지 않는다. */
  link(): number {
    const work = (this.d.db.prepare("SELECT w.id id, w.text || ' ' || coalesce((SELECT group_concat(anchor, ' ') FROM work_item_sources s WHERE s.item_id = w.id), '') hay FROM work_items w").all() as { id: string; hay: string }[]).map((w) => ({ id: w.id, hay: w.hay.toLowerCase() }));
    const items = this.d.db.prepare("SELECT conn_id c, ext_id e, key, url FROM ext_items").all() as { c: string; e: string; key: string | null; url: string }[];
    const put = this.d.db.prepare("INSERT OR IGNORE INTO ext_links (conn_id, ext_id, work_item_id, via) VALUES (?, ?, ?, ?)");
    /** 번호가 더 긴 번호의 일부(ORD-12 ⊂ ORD-123)로만 나오는 것은 치지 않는다. 모든 위치를 본다. */
    const mentions = (hay: string, needle: string): boolean => {
      for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
        if (!/[a-z0-9]/.test(hay[i - 1] ?? "") && !/[0-9]/.test(hay[i + needle.length] ?? "")) return true;
      }
      return false;
    };
    let n = 0;
    // 지우고 다시 넣는 일을 한 덩어리로(중간에 실패하면 예전 연결이 그대로 남는다)
    this.d.db.exec("SAVEPOINT ext_link");
    try {
      this.d.db.exec("DELETE FROM ext_links");
      for (const it of items) {
        const needles: [string, string][] = [];
        if (it.key) needles.push([it.key.toLowerCase(), "번호"]);
        needles.push([it.url.toLowerCase(), "주소"]);
        for (const w of work) {
          const hit = needles.find(([needle]) => mentions(w.hay, needle));
          if (!hit) continue;
          put.run(it.c, it.e, w.id, hit[1]);
          n++;
        }
      }
      this.d.db.exec("RELEASE ext_link");
    } catch (e) {
      this.d.db.exec("ROLLBACK TO ext_link; RELEASE ext_link");
      throw e;
    }
    return n;
  }

  linkedWorkItems(connId: string, extId: string): string[] {
    return (this.d.db.prepare("SELECT work_item_id w FROM ext_links WHERE conn_id = ? AND ext_id = ?").all(connId, extId) as { w: string }[]).map((r) => r.w);
  }

  /** 브리핑에 올릴 외부 항목: 열려 있고 나와 관련된 것. 기한 → 최근 순. */
  externalEntries(limit = 12, today = localDate(this.now())): ExternalEntry[] {
    const conns = new Map(this.store.list().map((c) => [c.id, c]));
    const texts = new Map((this.d.db.prepare("SELECT id, text FROM work_items").all() as { id: string; text: string }[]).map((r) => [r.id, r.text]));
    const all = this.store.items({ openOnly: true, limit: 500 }).filter((i) => i.mine && conns.has(i.connId));
    all.sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || b.updatedAt.localeCompare(a.updatedAt));
    return all.slice(0, limit).map((i) => {
      const c = conns.get(i.connId) as Connection;
      const label = KIND_LABEL[c.kind];
      const linked = this.linkedWorkItems(i.connId, i.extId);
      const bits = [`${label}${i.key ? " " + i.key : ""}`, i.status];
      if (i.due) bits.push(i.due < today ? `기한 ${i.due} 지남` : `기한 ${i.due}`);
      if (i.labels.length) bits.push(i.labels.join("·"));
      if (linked.length) bits.push(`일 모델 연결: ${linked.map((w) => texts.get(w) ?? w).slice(0, 2).join(" / ")}`);
      return { id: `ext:${i.connId}:${i.extId}`, text: i.title, owner: i.assignee, due: i.due, source: label, project: i.project, reason: bits.join(" · "), flags: linked.length ? ["일 모델과 연결됨"] : [], url: i.url, linkLabel: `${label}${i.key ? " " + i.key : ""}`, linkedItemIds: linked };
    });
  }

  /** 승인된 외부 쓰기를 실행한다(승인기만 부른다) */
  async execute(connId: string, a: ExtAction): Promise<{ url: string | null }> {
    const c = this.store.get(connId);
    if (!c) throw new Error("연결이 없다");
    const impl = CONNECTORS[c.kind];
    if (!impl.act) throw new Error(`${KIND_LABEL[c.kind]} 는 쓰기를 지원하지 않는다`);
    const item = a.kind === "comment" ? this.store.item(connId, a.target) : null;
    return impl.act(this.ctx(c), a, item);
  }

  /** 자율 루프 단계: 간격이 지난 연결만 동기화한다. 변경이 있으면 피드에 한 번 알리고 브리핑을 다시 만든다. */
  readonly step = {
    run: async (_o: { trigger: string; remainingTokens: number }) => {
      const every = this.d.intervalMs ?? 10 * 60_000;
      const t = this.now().getTime();
      let changed = 0;
      for (const c of this.store.list()) {
        if (c.status === "needs_reauth" || t - (this.lastRun.get(c.id) ?? 0) < every) continue;
        this.lastRun.set(c.id, t);
        const r = await this.sync(c.id);
        changed += r.added + r.changed;
        if (r.added + r.changed > 0) this.announce(c, r);
      }
      if (changed > 0) this.onChanged?.();
      return { analyzed: 0, aiCalls: 0, posts: [] as number[] };
    },
  };

  private announce(c: Connection, r: SyncReport): void {
    const mine = this.store.items({ connId: c.id, openOnly: true, limit: 10 }).filter((i) => i.mine);
    if (mine.length === 0) return;
    postIfNew(this.d.db, {
      kind: "change", forDate: localDate(this.now()), title: `${KIND_LABEL[c.kind]}에서 ${r.added + r.changed}개가 바뀌었습니다`,
      body: { entries: mine.map((i) => ({ text: i.title, reason: `${i.key ?? i.kind} · ${i.status}`, sources: [], links: [{ label: i.key ?? KIND_LABEL[c.kind], url: i.url }] })) },
      hash: sha(mine.map((i) => `${i.extId}|${i.status}|${i.updatedAt}`).join("\n")), now: this.now(),
    });
  }

  /** 브리핑을 다시 만든다(외부 항목 반영) */
  rebuildBriefing(o: { today: string; me?: string | null; lens?: import("@drco/autonomy").Lens | null }): void {
    prepareBriefing(this.d.db, { today: o.today, me: o.me, lens: o.lens, external: this.externalEntries(12, o.today), now: this.now() });
  }
}

export type { ExternalItem };
