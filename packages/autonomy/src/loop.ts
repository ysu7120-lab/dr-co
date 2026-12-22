import type { DatabaseSync } from "node:sqlite";
import { MAX_FAILURES_PER_DAY, listItems, refreshWorkModel, type DoneVerifier, type Extractor, type WorkItem } from "@drco/workmodel";
import { autonomousSpend, avgTokensPerCall } from "./budget.js";
import { localDate } from "@drco/workspace";
import type { ExternalEntry, Lens } from "./briefing.js";
import { DEFAULT_NOTIFY, notifyIfUrgent, postIfNew, prepareBriefing, sha, type Notifier, type NotifyPolicy } from "./feed.js";
import { ensureAutonomySchema, getState, setState } from "./schema.js";
import type { Triager } from "./triage.js";

export interface AutonomyConfig {
  /** 내 이름(브리핑에서 내 일만 고르는 기준) */
  me: string | null;
  /** 하루 동안 자율 루프가 쓸 수 있는 토큰(입력+캐시+출력 합계) */
  dailyBudgetTokens: number;
  /** 아침 브리핑을 준비하는 시각 "HH:MM" */
  morning: string;
  /** 다음 날 브리핑을 미리 준비하는 시각 */
  evening: string;
  notify: NotifyPolicy;
  /** 한 번의 유휴 틱에서 밀린 파일을 읽는 최대 수 */
  backfillPerTick: number;
  /** 한 번의 변경에서 파일이 이 수보다 많으면(처음 색인 등) 선별하지 않고 유휴 때 천천히 읽는다 */
  burst: number;
  /**
   * 자율 루프가 쓸 수 있는 구독 한도의 몫(0~1). 두뇌가 알려 주는 사용률(가장 많이 쓴 구간)이 이 값에 닿으면
   * 자율 작업을 멈춘다. 남은 몫은 사용자가 직접 묻는 대화에 쓴다. 두뇌가 한도를 알려 주지 않으면 토큰 예산만 쓴다.
   */
  limitShare: number;
}

export const DEFAULT_CONFIG: AutonomyConfig = {
  me: null, dailyBudgetTokens: 600_000, morning: "08:30", evening: "17:30", notify: DEFAULT_NOTIFY, backfillPerTick: 4, burst: 12, limitShare: 0.5,
};

/** 자율 루프가 부르는 "DB 점검" 단계. 구현은 @drco/dbconn 에 있다(루프는 DB 를 모른다). */
export interface DbStepReport {
  /** 분석한 연결 수 */
  analyzed: number;
  aiCalls: number;
  posts: number[];
}
export interface DbStep {
  /** 연결된 DB 를 확인하고, 바뀌었으면(유휴일 때만) 문서와 교차 분석한다. 바뀌지 않았으면 AI 를 부르지 않는다. */
  run(o: { trigger: string; remainingTokens: number; analyze?: boolean }): Promise<DbStepReport>;
  /** 문서가 바뀐 뒤 AI 없이 기존 발견을 다시 확인한다 */
  recheck?(): Promise<unknown>;
}

export interface AutonomyDeps {
  db: DatabaseSync;
  triager: Triager;
  extractor: Extractor;
  verifier?: DoneVerifier;
  dbStep?: DbStep;
  /** 상시 위임 실행 단계(@drco/writeops). 제안만 만들고 승인은 하지 못한다. */
  delegationStep?: DbStep;
  notifier?: Notifier;
  /** 직무 관점(페르소나 팩). 브리핑을 만들 때마다 지금 값을 읽는다 */
  lens?: () => Lens | null;
  /** 외부 도구 항목(커넥터 허브). 브리핑을 만들 때마다 지금 값을 읽는다 */
  external?: () => ExternalEntry[] | null;
  /** 외부 도구 동기화 단계(@drco/connectors). AI 를 부르지 않는다 */
  connectorStep?: DbStep;
  isIdle?: () => boolean;
  /** 구독 한도의 지금 값(두뇌 어댑터가 알려 준 것). 없으면 null */
  limits?: () => { maxUsed: number; reached: boolean } | null;
  now?: () => Date;
  config?: Partial<AutonomyConfig>;
}

export interface ChangeRunReport {
  /** 처리할 변경이 없어 아무것도 하지 않았다 */
  nothing: boolean;
  paused: boolean;
  files: number;
  triaged: number;
  triageFailed: number;
  skippedByRule: number;
  skippedByTriage: number;
  analyzed: number;
  deferredToIdle: number;
  aiCalls: number;
  posts: number[];
}

const ymd = localDate;
const hm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const SKIP_EXT = new Set(["log", "lock"]);
const MIN_TEXT = 80;
const itemSig = (i: WorkItem) => `${i.status}|${i.due ?? ""}|${i.text}`;

/** 자율 루프: 변경 → 규칙 → 저가 선별 → 일 모델 갱신 → 피드·알림. 사용자가 말을 걸지 않아도 돈다. */
export class Autonomy {
  readonly cfg: AutonomyConfig;
  constructor(private readonly d: AutonomyDeps) {
    this.cfg = { ...DEFAULT_CONFIG, ...d.config };
    ensureAutonomySchema(d.db);
  }

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  private dayStart(): string {
    const n = this.now();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate()).toISOString();
  }

  /** 오늘 쓴 양과 남은 예산 */
  status(): { spentTokens: number; spentCalls: number; budgetTokens: number; remainingTokens: number; paused: boolean; pausedBy: "budget" | "limit" | null; limitUsed: number | null; limitShare: number } {
    const s = autonomousSpend(this.d.db, this.dayStart());
    const remaining = this.cfg.dailyBudgetTokens - s.tokens;
    const lim = this.d.limits?.() ?? null;
    const byLimit = !!lim && (lim.reached || lim.maxUsed >= this.cfg.limitShare);
    const byBudget = remaining <= 0;
    return {
      spentTokens: s.tokens, spentCalls: s.calls, budgetTokens: this.cfg.dailyBudgetTokens,
      remainingTokens: byLimit ? 0 : Math.max(0, remaining), paused: byBudget || byLimit, pausedBy: byLimit ? "limit" : byBudget ? "budget" : null,
      limitUsed: lim ? lim.maxUsed : null, limitShare: this.cfg.limitShare,
    };
  }

  private ledger(kind: string, trigger: string, target: string, key: string, cause: string, detail: string | null, r: { model?: string; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number }; costUsd?: number } | null, ms: number, err?: string): void {
    this.d.db
      .prepare(`INSERT INTO ledger (at, trigger_kind, kind, root_id, target, cause, detail, key, model, effort, input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, cost_usd, duration_ms, ok, error)
        VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(this.now().toISOString(), trigger, kind, target, cause, detail, key, r?.model ?? null, r?.usage?.inputTokens ?? 0, r?.usage?.outputTokens ?? 0, r?.usage?.cacheReadTokens ?? 0, r?.usage?.cacheCreateTokens ?? 0, r?.costUsd ?? null, ms, err ? 0 : 1, err ?? null);
  }

  /**
   * 한 번에 하나만 돈다. 도는 중에 들어온 일은 버리지 않고 뒤에 줄을 세운다.
   * 같은 종류가 이미 줄에 서 있으면(아직 시작 전) 그 일에 합친다(틱이 밀려 쌓이지 않게).
   */
  private chain: Promise<unknown> = Promise.resolve();
  private queued = new Map<string, Promise<unknown>>();
  private single<T>(kind: string, fn: () => Promise<T>): Promise<T> {
    const waiting = this.queued.get(kind);
    if (waiting) return waiting as Promise<T>;
    const p = this.chain.then(() => { this.queued.delete(kind); return fn(); });
    this.queued.set(kind, p);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** 인덱서가 새 변경을 기록한 뒤 부른다. 변경이 없으면 AI 를 한 번도 부르지 않는다. */
  processChanges(trigger = "auto-change"): Promise<ChangeRunReport> {
    return this.single("changes", async () => {
      const rep = await this.runChanges(trigger);
      // 문서가 바뀌었으면 DB 와 어긋난다고 올린 것이 아직 맞는지 AI 없이 다시 본다
      if (!rep.nothing) await this.d.dbStep?.recheck?.().catch(() => undefined);
      return rep;
    });
  }

  private async runChanges(trigger: string): Promise<ChangeRunReport> {
    const db = this.d.db;
    const rep: ChangeRunReport = { nothing: false, paused: false, files: 0, triaged: 0, triageFailed: 0, skippedByRule: 0, skippedByTriage: 0, analyzed: 0, deferredToIdle: 0, aiCalls: 0, posts: [] };
    const last = Number(getState(db, "last_change_run") ?? 0);
    const maxRun = (db.prepare("SELECT max(run_id) m FROM changes").get() as { m: number | null }).m ?? 0;
    if (maxRun <= last) {
      rep.nothing = true;
      return rep;
    }
    if (this.status().paused) {
      rep.paused = true;
      return rep;
    }
    const pv = this.d.extractor.promptVersion;
    const rows = db
      .prepare(
        `SELECT DISTINCT f.root_id AS rootId, f.rel_path AS rel, f.ext, f.text_len AS len, f.content_hash AS hash, f.id AS fid
         FROM changes c JOIN files f ON f.root_id = c.root_id AND f.rel_path = c.rel_path
         WHERE c.run_id > ? AND c.kind IN ('added','modified') AND f.status = 'indexed' AND f.content_hash IS NOT NULL`,
      )
      .all(last) as { rootId: string; rel: string; ext: string; len: number; hash: string; fid: number }[];
    rep.files = rows.length;
    const hasEx = db.prepare("SELECT 1 FROM extractions WHERE content_hash = ? AND prompt_version = ?");
    const isSkip = db.prepare("SELECT 1 FROM triage_skips WHERE content_hash = ?");
    const isOk = db.prepare("SELECT 1 FROM triage_ok WHERE content_hash = ?");
    const approved = new Set<string>();
    const todo: typeof rows = [];
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.hash)) continue;
      seen.add(r.hash);
      if (SKIP_EXT.has(r.ext) || r.len < MIN_TEXT || isSkip.get(r.hash)) { rep.skippedByRule++; continue; }
      if (hasEx.get(r.hash, pv)) continue; // 이미 읽은 내용
      if (isOk.get(r.hash)) { approved.add(r.hash); continue; }
      todo.push(r);
    }
    if (todo.length > this.cfg.burst) {
      rep.deferredToIdle = todo.length;
      todo.length = 0; // 처음 색인처럼 한꺼번에 몰린 변경은 선별하지 않고 유휴 때 최근 것부터 천천히 읽는다
    }

    const chunkQ = db.prepare("SELECT text FROM chunks WHERE file_id = ? ORDER BY ord LIMIT 3");
    for (const f of todo) {
      if (this.status().paused) { rep.paused = true; break; }
      const snippet = (chunkQ.all(f.fid) as { text: string }[]).map((c) => c.text).join("\n").slice(0, 1500);
      const t0 = Date.now();
      try {
        const t = await this.d.triager.triage({ path: f.rel, change: "modified", snippet });
        rep.triaged++;
        rep.aiCalls++;
        this.ledger("triage", trigger, f.rel, f.hash, "file_changed", `${t.analyze ? "분석" : "제외"}: ${t.reason}`, t, Date.now() - t0);
        if (t.analyze) {
          approved.add(f.hash);
          db.prepare("INSERT OR REPLACE INTO triage_ok (content_hash, at) VALUES (?, ?)").run(f.hash, this.now().toISOString());
        } else {
          rep.skippedByTriage++;
          db.prepare("INSERT OR REPLACE INTO triage_skips (content_hash, reason, at) VALUES (?, ?, ?)").run(f.hash, t.reason, this.now().toISOString());
        }
      } catch (e) {
        // 선별이 실패하면 놓치지 않도록 분석 쪽으로 간다
        rep.triageFailed++;
        rep.aiCalls++;
        approved.add(f.hash);
        this.ledger("triage", trigger, f.rel, f.hash, "file_changed", null, null, Date.now() - t0, String((e as Error).message).slice(0, 200));
      }
    }

    // 일 모델 갱신(선별을 통과한 파일만 AI 로 뽑는다. 지워지거나 이름이 바뀐 것은 AI 없이 반영된다)
    const before = new Map(listItems(db).map((i) => [i.id, i]));
    const st = this.status();
    const maxCalls = Math.max(0, Math.floor(st.remainingTokens / avgTokensPerCall(db)));
    const today = ymd(this.now());
    const r = await refreshWorkModel(db, {
      extractor: this.d.extractor, verifier: this.d.verifier, today, trigger, maxCalls,
      shouldExtract: (f) => approved.has(f.hash),
    });
    rep.analyzed = r.extractCalls;
    rep.aiCalls += r.extractCalls + r.verifyCalls + r.extractFailed + r.verifyFailed;
    if (r.deferred === 0) setState(db, "last_change_run", String(maxRun));
    else rep.paused = true;

    const after = listItems(db);
    const diff: { item: WorkItem; reason: string }[] = [];
    for (const a of after) {
      const b = before.get(a.id);
      if (!b) diff.push({ item: a, reason: "새로 생김" });
      else if (itemSig(b) !== itemSig(a)) diff.push({ item: a, reason: `바뀜: ${b.status} → ${a.status}` });
    }
    for (const [id, b] of before) if (!after.some((a) => a.id === id)) diff.push({ item: b, reason: "없어짐" });
    if (diff.length > 0) {
      const urgent = diff.some((x) => x.item.status === "reopened" && x.reason !== "없어짐");
      const id = postIfNew(db, {
        kind: "change", forDate: today, title: `일감 ${diff.length}개가 바뀌었습니다`,
        body: { entries: diff.map((x) => ({ itemId: x.item.id, text: x.item.text, reason: x.reason, status: x.item.status, due: x.item.due, sources: x.item.sources.map((s) => ({ rootId: s.rootId, rel: s.rel, loc: s.loc, anchor: s.anchor })) })) },
        hash: sha(diff.map((x) => `${x.item.id}|${itemSig(x.item)}|${x.reason}`).sort().join("\n")), urgent, now: this.now(),
      });
      if (id !== null) {
        rep.posts.push(id);
        if (this.d.notifier) notifyIfUrgent(db, id, this.d.notifier, this.now(), this.cfg.notify);
      }
      // 저장된 브리핑도 새 일 모델에 맞춰 조용히 갱신한다(AI 없음)
      const b = prepareBriefing(db, { today, me: this.cfg.me, now: this.now(), lens: this.d.lens?.(), external: this.d.external?.() });
      if (b.posted !== null) {
        rep.posts.push(b.posted);
        if (this.d.notifier) notifyIfUrgent(db, b.posted, this.d.notifier, this.now(), this.cfg.notify);
      }
    }
    return rep;
  }

  /** 시간·유휴 트리거. 1분에 한 번쯤 부른다. */
  tick(): Promise<{ briefingPrepared: string[]; backfilled: number; dbAnalyzed: number }> {
    return this.single("tick", async () => {
      const db = this.d.db;
      const now = this.now();
      const out = { briefingPrepared: [] as string[], backfilled: 0, dbAnalyzed: 0 };
      const today = ymd(now);
      if (hm(now) >= this.cfg.morning && getState(db, "morning_done") !== today) {
        setState(db, "morning_done", today);
        const b = prepareBriefing(db, { today, me: this.cfg.me, now, lens: this.d.lens?.(), external: this.d.external?.() });
        out.briefingPrepared.push(today);
        if (b.posted !== null && this.d.notifier) notifyIfUrgent(db, b.posted, this.d.notifier, now, this.cfg.notify);
      }
      const tomorrow = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
      if (hm(now) >= this.cfg.evening && getState(db, "evening_done") !== tomorrow) {
        setState(db, "evening_done", tomorrow);
        const b = prepareBriefing(db, { today: tomorrow, me: this.cfg.me, now, lens: this.d.lens?.(), external: this.d.external?.() });
        out.briefingPrepared.push(tomorrow);
        if (b.posted !== null && this.d.notifier) notifyIfUrgent(db, b.posted, this.d.notifier, now, this.cfg.notify);
      }
      // 외부 도구: 변경분만 가져온다(AI 를 부르지 않으므로 유휴·예산과 무관). 동기화 간격은 단계가 정한다.
      if (this.d.connectorStep) await this.d.connectorStep.run({ trigger: "auto-connectors", remainingTokens: this.status().remainingTokens }).catch(() => null);
      // DB: 확인은 늘(파일 도장만 보므로 거의 공짜), 분석은 유휴이고 예산이 남았을 때만
      if (this.d.dbStep) {
        const st = this.status();
        const r = await this.d.dbStep.run({ trigger: "auto-db", remainingTokens: st.remainingTokens, analyze: !!this.d.isIdle?.() && !st.paused }).catch(() => null);
        if (r) {
          out.dbAnalyzed = r.analyzed;
          for (const id of r.posts) if (this.d.notifier) notifyIfUrgent(db, id, this.d.notifier, this.now(), this.cfg.notify);
        }
      }
      // 상시 위임: 정해진 시각이 지났고 유휴이며 예산이 남았을 때만. 결과는 승인함에 제안으로 쌓인다(스스로 실행하지 않는다).
      if (this.d.delegationStep) {
        const st = this.status();
        await this.d.delegationStep.run({ trigger: "auto-delegation", remainingTokens: st.remainingTokens, analyze: !!this.d.isIdle?.() && !st.paused }).catch(() => null);
      }
      if (this.d.isIdle?.() && !this.status().paused) out.backfilled = await this.backfill("auto-idle");
      return out;
    });
  }

  /** 아직 읽지 않은 파일을 최근 것부터 몇 개 읽는다(유휴 때). */
  private async backfill(trigger: string): Promise<number> {
    const db = this.d.db;
    const pv = this.d.extractor.promptVersion;
    const next = db
      .prepare(
        `SELECT DISTINCT f.content_hash AS hash FROM files f
         WHERE f.status = 'indexed' AND f.content_hash IS NOT NULL AND f.text_len >= ? AND f.ext NOT IN ('log','lock')
           AND NOT EXISTS (SELECT 1 FROM extractions e WHERE e.content_hash = f.content_hash AND e.prompt_version = ?)
           AND NOT EXISTS (SELECT 1 FROM triage_skips s WHERE s.content_hash = f.content_hash)
           AND (SELECT count(*) FROM ledger l WHERE l.kind = 'extract' AND l.key = f.content_hash AND l.ok = 0 AND l.at >= ?) < ${MAX_FAILURES_PER_DAY}
         ORDER BY f.mtime_ms DESC LIMIT ?`,
      )
      .all(MIN_TEXT, pv, new Date(Date.now() - 86_400_000).toISOString(), this.cfg.backfillPerTick) as { hash: string }[];
    // 읽을 파일이 없어도, 완료로 적혔지만 아직 검증하지 않은 항목이 있으면 몇 개 검증한다
    const unverified = (db.prepare("SELECT count(*) n FROM work_items w LEFT JOIN verifications v ON v.item_id = w.id WHERE w.status = 'claimed_unverified' AND v.item_id IS NULL").get() as { n: number }).n;
    if (next.length === 0 && (unverified === 0 || !this.d.verifier)) return 0;
    const allow = new Set(next.map((r) => r.hash));
    const slots = next.length + Math.min(unverified, this.cfg.backfillPerTick);
    const maxCalls = Math.min(slots, Math.max(0, Math.floor(this.status().remainingTokens / avgTokensPerCall(db))));
    if (maxCalls === 0) return 0;
    const before = new Map(listItems(db).map((i) => [i.id, i]));
    const r = await refreshWorkModel(db, { extractor: this.d.extractor, verifier: this.d.verifier, today: ymd(this.now()), trigger, maxCalls, shouldExtract: (f) => allow.has(f.hash) });
    const after = listItems(db);
    const diff = after.filter((a) => !before.has(a.id) || itemSig(before.get(a.id) as WorkItem) !== itemSig(a));
    if (diff.length > 0) {
      const b = prepareBriefing(db, { today: ymd(this.now()), me: this.cfg.me, now: this.now(), lens: this.d.lens?.(), external: this.d.external?.() });
      if (b.posted !== null && this.d.notifier) notifyIfUrgent(db, b.posted, this.d.notifier, this.now(), this.cfg.notify);
    }
    return r.extractCalls;
  }
}
