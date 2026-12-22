import type { DatabaseSync } from "node:sqlite";

export function ensureWriteSchema(db: DatabaseSync): void {
  db.exec(`
    -- 쓰기 요청(승인함). 대화에서 온 것, 상시 위임이 낸 것 모두 여기 쌓이고, 사용자가 승인해야 실행된다.
    CREATE TABLE IF NOT EXISTS write_requests (
      id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, origin TEXT NOT NULL, conv_id TEXT, delegation_id INTEGER, batch_id TEXT,
      kind TEXT NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, op TEXT NOT NULL, preview TEXT NOT NULL,
      base_hash TEXT, op_hash TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, decided_at TEXT, decided_by TEXT, journal_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS write_requests_status ON write_requests (status, id);
    -- 실행한 변경의 기록. 되돌리기는 이 기록과 백업으로 한다.
    CREATE TABLE IF NOT EXISTS write_journal (
      id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL,
      real_path TEXT NOT NULL, move_to_rel TEXT, move_to_real TEXT, before_hash TEXT, after_hash TEXT, before_mtime_ms REAL, backup TEXT,
      undone_at TEXT, undo_error TEXT
    );
    CREATE TABLE IF NOT EXISTS delegations (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, instruction TEXT NOT NULL,
      weekday INTEGER NOT NULL, time TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_run_at TEXT, last_run_key TEXT
    );
    CREATE TABLE IF NOT EXISTS delegation_runs (
      id INTEGER PRIMARY KEY, delegation_id INTEGER NOT NULL, batch_id TEXT NOT NULL, at TEXT NOT NULL, proposed INTEGER NOT NULL,
      scope_violations INTEGER NOT NULL, denied INTEGER NOT NULL, ok INTEGER NOT NULL, error TEXT
    );
  `);
}
