import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { resolveDisplayPath } from "@drco/assistant";
import { guardPath, type GrantStore } from "@drco/workspace";
import type { TableState } from "./connector.js";

export function ensureDbSchema(db: DatabaseSync): void {
  db.exec(`
    -- 사용자가 연결을 허락한 DB. 접속 비밀번호는 여기에 두지 않는다(지금은 파일 DB 만 지원).
    CREATE TABLE IF NOT EXISTS db_connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, engine TEXT NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- 마지막으로 본 DB 의 상태. quick 이 같으면 DB 를 열지도 않는다.
    CREATE TABLE IF NOT EXISTS db_state (
      conn_id TEXT PRIMARY KEY, quick TEXT NOT NULL, state_hash TEXT NOT NULL, schema_hash TEXT NOT NULL, tables TEXT NOT NULL,
      checked_at TEXT NOT NULL, analyzed_hash TEXT, analyzed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS db_findings (
      id INTEGER PRIMARY KEY, conn_id TEXT NOT NULL, key TEXT NOT NULL, status TEXT NOT NULL, what TEXT NOT NULL,
      doc_root_id TEXT NOT NULL, doc_rel TEXT NOT NULL, doc_anchor TEXT NOT NULL, doc_value TEXT NOT NULL,
      sql TEXT NOT NULL, db_value TEXT NOT NULL, note TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, post_id INTEGER,
      UNIQUE (conn_id, key)
    );
    -- 분석이 실패한 기록. 같은 상태의 DB 를 틱마다 다시 분석하지 않도록 간격을 벌린다(성공하면 지운다).
    CREATE TABLE IF NOT EXISTS db_analysis_failures (conn_id TEXT PRIMARY KEY, state_hash TEXT NOT NULL, n INTEGER NOT NULL, at TEXT NOT NULL);
  `);
}

export interface Connection {
  id: string;
  name: string;
  engine: "sqlite";
  rootId: string;
  rel: string;
  createdAt: string;
}

export type ResolvedConnection =
  | { ok: true; conn: Connection; real: string; shown: string }
  | { ok: false; conn: Connection; reason: string };

const SQLITE_MAGIC = "SQLite format 3\0";

/** 파일 앞 100바이트 헤더: 형식 확인과 "파일 변경 횟수"(쓰기 때마다 늘어난다) */
export function sqliteHeader(path: string): { isSqlite: boolean; changeCounter: number } {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(100);
    const n = readSync(fd, b, 0, 100, 0);
    if (n < 100 || b.toString("latin1", 0, 16) !== SQLITE_MAGIC) return { isSqlite: false, changeCounter: 0 };
    return { isSqlite: true, changeCounter: b.readUInt32BE(24) };
  } finally {
    closeSync(fd);
  }
}

/** 파일의 크기·수정 시각·변경 횟수(저널 방식이 WAL 이면 -wal 파일도). 읽는 비용이 거의 없다. */
export function quickStamp(path: string): string {
  const st = statSync(path);
  let s = `${st.size}:${Math.floor(st.mtimeMs)}:${sqliteHeader(path).changeCounter}`;
  try {
    const w = statSync(path + "-wal");
    s += `|wal:${w.size}:${Math.floor(w.mtimeMs)}`;
  } catch {
    /* WAL 파일이 없다 */
  }
  return s;
}

export interface StoredState {
  quick: string;
  stateHash: string;
  schemaHash: string;
  tables: TableState[];
  checkedAt: string;
  analyzedHash: string | null;
  analyzedAt: string | null;
}

export const stateHashOf = (schemaHash: string, tables: TableState[]): string =>
  createHash("sha256").update(JSON.stringify([schemaHash, tables.map((t) => [t.name, t.rows, t.marks, t.hash])])).digest("hex");

/** DB 연결 목록. 연결은 사용자의 명시적 허락이고, 쓸 때마다 허락된 폴더 안인지 다시 확인한다. */
export class DbRegistry {
  constructor(
    readonly map: DatabaseSync,
    readonly grants: GrantStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    ensureDbSchema(map);
  }

  /** `폴더이름/상대경로` 로 가리킨 SQLite 파일을 연결 목록에 올린다. */
  connect(shown: string, name?: string): { ok: true; conn: Connection } | { ok: false; reason: string } {
    const r = resolveDisplayPath(this.grants, shown);
    if (!r.ok) return { ok: false, reason: r.message };
    let h;
    try {
      h = sqliteHeader(r.real);
    } catch {
      return { ok: false, reason: "파일을 열 수 없다" };
    }
    if (!h.isSqlite) return { ok: false, reason: "SQLite 파일이 아니다(지금은 SQLite 만 연결한다)" };
    const base = (name ?? r.rel.split("/").pop() ?? "db").replace(/\.[^.]+$/, "").replace(/[^\p{L}\p{N}_-]+/gu, "_") || "db";
    const existing = this.map.prepare("SELECT * FROM db_connections WHERE root_id = ? AND rel_path = ?").get(r.grantId, r.rel) as Record<string, unknown> | undefined;
    if (existing) return { ok: true, conn: this.row(existing) };
    let nm = base;
    for (let i = 2; this.map.prepare("SELECT 1 FROM db_connections WHERE name = ?").get(nm); i++) nm = `${base}_${i}`;
    const id = "db-" + createHash("sha1").update(`${r.grantId}|${r.rel}`).digest("hex").slice(0, 8);
    this.map.prepare("INSERT INTO db_connections (id, name, engine, root_id, rel_path, created_at) VALUES (?, ?, 'sqlite', ?, ?, ?)").run(id, nm, r.grantId, r.rel, this.now().toISOString());
    return { ok: true, conn: { id, name: nm, engine: "sqlite", rootId: r.grantId, rel: r.rel, createdAt: this.now().toISOString() } };
  }

  disconnect(idOrName: string): boolean {
    const c = this.find(idOrName);
    if (!c) return false;
    for (const t of ["db_connections", "db_state", "db_findings", "db_analysis_failures"]) this.map.prepare(`DELETE FROM ${t} WHERE ${t === "db_connections" ? "id" : "conn_id"} = ?`).run(c.id);
    return true;
  }

  private row(r: Record<string, unknown>): Connection {
    return { id: String(r.id), name: String(r.name), engine: "sqlite", rootId: String(r.root_id), rel: String(r.rel_path), createdAt: String(r.created_at) };
  }

  list(): Connection[] {
    return (this.map.prepare("SELECT * FROM db_connections ORDER BY created_at, id").all() as Record<string, unknown>[]).map((r) => this.row(r));
  }

  find(idOrName: string): Connection | null {
    const r = this.map.prepare("SELECT * FROM db_connections WHERE id = ? OR lower(name) = lower(?)").get(idOrName, idOrName) as Record<string, unknown> | undefined;
    return r ? this.row(r) : null;
  }

  /** 지금 이 연결의 실제 파일. 허락이 거두어졌거나 제외 대상이 됐거나 링크로 바뀌었으면 쓸 수 없다. */
  resolve(c: Connection): ResolvedConnection {
    const g = this.grants.list().find((x) => x.id === c.rootId);
    if (!g) return { ok: false, conn: c, reason: "허락이 거두어진 폴더다" };
    const res = guardPath({ path: c.rel, root: c.rootId }, this.grants);
    if (!res.ok) return { ok: false, conn: c, reason: res.reason === "excluded" ? "제외 대상이 됐다" : "열 수 없는 경로다" };
    if (res.stat.isDirectory()) return { ok: false, conn: c, reason: "폴더다" };
    return { ok: true, conn: c, real: res.real, shown: `${g.name}/${c.rel}` };
  }

  resolveName(idOrName: string): ResolvedConnection | null {
    const c = this.find(idOrName);
    return c ? this.resolve(c) : null;
  }

  getState(connId: string): StoredState | null {
    const r = this.map.prepare("SELECT * FROM db_state WHERE conn_id = ?").get(connId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      quick: String(r.quick), stateHash: String(r.state_hash), schemaHash: String(r.schema_hash), tables: JSON.parse(String(r.tables)) as TableState[],
      checkedAt: String(r.checked_at), analyzedHash: (r.analyzed_hash as string | null) ?? null, analyzedAt: (r.analyzed_at as string | null) ?? null,
    };
  }

  saveState(connId: string, s: { quick: string; schemaHash: string; tables: TableState[] }, keepAnalyzed = true): StoredState {
    const prev = this.getState(connId);
    const stateHash = stateHashOf(s.schemaHash, s.tables);
    this.map
      .prepare(
        `INSERT INTO db_state (conn_id, quick, state_hash, schema_hash, tables, checked_at, analyzed_hash, analyzed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conn_id) DO UPDATE SET quick = excluded.quick, state_hash = excluded.state_hash, schema_hash = excluded.schema_hash, tables = excluded.tables, checked_at = excluded.checked_at`,
      )
      .run(connId, s.quick, stateHash, s.schemaHash, JSON.stringify(s.tables), this.now().toISOString(), keepAnalyzed ? prev?.analyzedHash ?? null : null, keepAnalyzed ? prev?.analyzedAt ?? null : null);
    return this.getState(connId) as StoredState;
  }

  markAnalyzed(connId: string, stateHash: string): void {
    this.map.prepare("UPDATE db_state SET analyzed_hash = ?, analyzed_at = ? WHERE conn_id = ?").run(stateHash, this.now().toISOString(), connId);
  }
}
