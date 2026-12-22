import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConnConfig, ConnKind, Connection, ExternalItem } from "./types.js";

export function ensureConnSchema(db: DatabaseSync): void {
  db.exec(`
    -- 외부 도구 연결. 토큰은 여기 없다(Windows 자격 증명 관리자). 주소·설정만 둔다.
    CREATE TABLE IF NOT EXISTS ext_connections (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL, status TEXT NOT NULL,
      who TEXT, last_ok_at TEXT, last_error TEXT, token_expires_at TEXT, created_at TEXT NOT NULL
    );
    -- 외부 항목의 로컬 거울. AI 는 이 거울만 읽는다(외부 서버를 직접 부르지 않는다).
    CREATE TABLE IF NOT EXISTS ext_items (
      conn_id TEXT NOT NULL, ext_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT, title TEXT NOT NULL, text TEXT NOT NULL, url TEXT NOT NULL,
      status TEXT NOT NULL, open INTEGER NOT NULL, assignee TEXT, due TEXT, updated_at TEXT NOT NULL, project TEXT, labels TEXT NOT NULL,
      mine INTEGER NOT NULL, hash TEXT NOT NULL, first_seen_at TEXT NOT NULL, changed_at TEXT NOT NULL,
      PRIMARY KEY (conn_id, ext_id)
    );
    CREATE INDEX IF NOT EXISTS ext_items_open ON ext_items (open, mine);
    -- 동기화 위치(마지막으로 본 변경 시각). 다시 켜면 여기서부터 변경분만 받는다.
    CREATE TABLE IF NOT EXISTS ext_sync (
      conn_id TEXT PRIMARY KEY, cursor TEXT, last_sync_at TEXT, last_requests INTEGER NOT NULL DEFAULT 0,
      last_fetched INTEGER NOT NULL DEFAULT 0, last_changed INTEGER NOT NULL DEFAULT 0
    );
    -- 일 모델 항목과 외부 항목의 연결(번호·주소가 문서·일감에 적혀 있을 때)
    CREATE TABLE IF NOT EXISTS ext_links (conn_id TEXT NOT NULL, ext_id TEXT NOT NULL, work_item_id TEXT NOT NULL, via TEXT NOT NULL, PRIMARY KEY (conn_id, ext_id, work_item_id));
    -- 외부로 나가는 쓰기 요청(댓글·채팅 메시지). 사용자가 카드를 눌러야 실행된다.
    CREATE TABLE IF NOT EXISTS ext_actions (
      id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, origin TEXT NOT NULL, conv_id TEXT, conn_id TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
      text TEXT NOT NULL, preview TEXT NOT NULL, op_hash TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, decided_at TEXT, result_url TEXT
    );
  `);
}

export const sha = (s: string) => createHash("sha1").update(s).digest("hex");
const itemHash = (i: ExternalItem) => sha(JSON.stringify([i.title, i.text, i.status, i.open, i.assignee, i.due, i.labels, i.mine, i.updatedAt]));

export class ConnStore {
  constructor(readonly db: DatabaseSync, private readonly now: () => Date = () => new Date()) {
    ensureConnSchema(db);
  }

  create(kind: ConnKind, name: string, config: ConnConfig): Connection {
    const id = `c-${kind}-${randomUUID().slice(0, 8)}`;
    this.db.prepare("INSERT INTO ext_connections (id, kind, name, config, status, created_at) VALUES (?, ?, ?, ?, 'new', ?)").run(id, kind, name, JSON.stringify(config), this.now().toISOString());
    return this.get(id) as Connection;
  }
  private row(r: Record<string, unknown>): Connection {
    return { id: String(r.id), kind: r.kind as ConnKind, name: String(r.name), config: JSON.parse(String(r.config)) as ConnConfig, status: r.status as Connection["status"], who: (r.who as string | null) ?? null, lastOkAt: (r.last_ok_at as string | null) ?? null, lastError: (r.last_error as string | null) ?? null, createdAt: String(r.created_at) };
  }
  get(id: string): Connection | null {
    const r = this.db.prepare("SELECT * FROM ext_connections WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.row(r) : null;
  }
  list(): Connection[] {
    return (this.db.prepare("SELECT * FROM ext_connections ORDER BY created_at, id").all() as Record<string, unknown>[]).map((r) => this.row(r));
  }
  setStatus(id: string, status: Connection["status"], o: { who?: string; error?: string | null } = {}): void {
    const ok = status === "connected";
    this.db.prepare("UPDATE ext_connections SET status = ?, who = COALESCE(?, who), last_error = ?, last_ok_at = CASE WHEN ? THEN ? ELSE last_ok_at END WHERE id = ?").run(status, o.who ?? null, o.error ?? null, ok ? 1 : 0, this.now().toISOString(), id);
  }
  tokenExpiry(id: string): number | null {
    const r = this.db.prepare("SELECT token_expires_at t FROM ext_connections WHERE id = ?").get(id) as { t: string | null } | undefined;
    return r?.t ? Date.parse(r.t) : null;
  }
  setTokenExpiry(id: string, at: number | null): void {
    this.db.prepare("UPDATE ext_connections SET token_expires_at = ? WHERE id = ?").run(at === null ? null : new Date(at).toISOString(), id);
  }
  remove(id: string): void {
    for (const t of ["ext_items", "ext_sync", "ext_links", "ext_actions"]) this.db.prepare(`DELETE FROM ${t} WHERE conn_id = ?`).run(id);
    this.db.prepare("DELETE FROM ext_connections WHERE id = ?").run(id);
  }

  cursor(id: string): string | null {
    return (this.db.prepare("SELECT cursor c FROM ext_sync WHERE conn_id = ?").get(id) as { c: string | null } | undefined)?.c ?? null;
  }
  syncInfo(id: string): { lastSyncAt: string | null; fetched: number; changed: number; requests: number } {
    const r = this.db.prepare("SELECT * FROM ext_sync WHERE conn_id = ?").get(id) as Record<string, unknown> | undefined;
    return { lastSyncAt: (r?.last_sync_at as string | null) ?? null, fetched: Number(r?.last_fetched ?? 0), changed: Number(r?.last_changed ?? 0), requests: Number(r?.last_requests ?? 0) };
  }

  /** 가져온 항목을 거울에 반영한다. 내용이 달라진 것만 바뀐 것으로 센다. 커서는 반영이 끝난 뒤에만 옮긴다. */
  apply(connId: string, items: ExternalItem[], cursor: string, requests: number): { added: number; changed: number } {
    const nowIso = this.now().toISOString();
    const get = this.db.prepare("SELECT hash FROM ext_items WHERE conn_id = ? AND ext_id = ?");
    const put = this.db.prepare(
      `INSERT INTO ext_items (conn_id, ext_id, kind, key, title, text, url, status, open, assignee, due, updated_at, project, labels, mine, hash, first_seen_at, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conn_id, ext_id) DO UPDATE SET kind=excluded.kind, key=excluded.key, title=excluded.title, text=excluded.text, url=excluded.url, status=excluded.status, open=excluded.open,
         assignee=excluded.assignee, due=excluded.due, updated_at=excluded.updated_at, project=excluded.project, labels=excluded.labels, mine=excluded.mine, hash=excluded.hash, changed_at=excluded.changed_at`,
    );
    let added = 0;
    let changed = 0;
    // 같은 DB 연결을 색인기와 함께 쓰므로 BEGIN 대신 SAVEPOINT(이미 열린 트랜잭션 안에서도 된다)
    this.db.exec("SAVEPOINT ext_apply");
    try {
      for (const i of items) {
        const h = itemHash(i);
        const prev = get.get(connId, i.extId) as { hash: string } | undefined;
        if (prev?.hash === h) continue;
        if (prev) changed++; else added++;
        put.run(connId, i.extId, i.kind, i.key, i.title.slice(0, 300), i.text.slice(0, 6000), i.url, i.status, i.open ? 1 : 0, i.assignee, i.due, i.updatedAt, i.project, JSON.stringify(i.labels), i.mine ? 1 : 0, h, nowIso, nowIso);
      }
      this.db.prepare("INSERT INTO ext_sync (conn_id, cursor, last_sync_at, last_requests, last_fetched, last_changed) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(conn_id) DO UPDATE SET cursor = excluded.cursor, last_sync_at = excluded.last_sync_at, last_requests = excluded.last_requests, last_fetched = excluded.last_fetched, last_changed = excluded.last_changed").run(connId, cursor, nowIso, requests, items.length, added + changed);
      this.db.exec("RELEASE ext_apply");
    } catch (e) {
      this.db.exec("ROLLBACK TO ext_apply; RELEASE ext_apply");
      throw e;
    }
    return { added, changed };
  }

  items(o: { connId?: string; query?: string; openOnly?: boolean; limit?: number } = {}): (ExternalItem & { connId: string })[] {
    const q = o.query ? `%${o.query.toLowerCase().replace(/[%_]/g, "")}%` : null;
    const rows = this.db
      .prepare(`SELECT * FROM ext_items WHERE (? IS NULL OR conn_id = ?) AND (? = 0 OR open = 1) AND (? IS NULL OR lower(title || ' ' || text || ' ' || coalesce(key,'')) LIKE ?) ORDER BY updated_at DESC LIMIT ?`)
      .all(o.connId ?? null, o.connId ?? null, o.openOnly ? 1 : 0, q, q, o.limit ?? 30) as Record<string, unknown>[];
    return rows.map((r) => ({
      connId: String(r.conn_id), extId: String(r.ext_id), kind: r.kind as ExternalItem["kind"], key: (r.key as string | null) ?? null, title: String(r.title), text: String(r.text), url: String(r.url),
      status: String(r.status), open: Number(r.open) === 1, assignee: (r.assignee as string | null) ?? null, due: (r.due as string | null) ?? null, updatedAt: String(r.updated_at),
      project: (r.project as string | null) ?? null, labels: JSON.parse(String(r.labels)) as string[], mine: Number(r.mine) === 1,
    }));
  }
  item(connId: string, extId: string) {
    return this.items({ connId, limit: 100000 }).find((i) => i.extId === extId) ?? null;
  }
}
