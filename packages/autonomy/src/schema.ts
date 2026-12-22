import type { DatabaseSync } from "node:sqlite";
import { ensureWorkSchema } from "@drco/workmodel";

export function ensureAutonomySchema(db: DatabaseSync): void {
  ensureWorkSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS feed_posts (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, for_date TEXT, created_at TEXT NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, content_hash TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS feed_kind ON feed_posts (kind, id);
    CREATE TABLE IF NOT EXISTS autonomy_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- 선별 단계에서 "지금 읽을 가치가 없다"고 한 파일 내용(해시). 파일이 바뀌면 해시가 달라져 다시 선별한다.
    CREATE TABLE IF NOT EXISTS triage_skips (content_hash TEXT PRIMARY KEY, reason TEXT, at TEXT NOT NULL);
    -- 선별 단계에서 "읽을 가치가 있다"고 한 파일 내용(해시). 예산이 모자라 아직 못 읽은 것을 다음에 다시 선별하지 않으려는 기록.
    CREATE TABLE IF NOT EXISTS triage_ok (content_hash TEXT PRIMARY KEY, at TEXT NOT NULL);
  `);
}

export function getState(db: DatabaseSync, key: string): string | null {
  return (db.prepare("SELECT value FROM autonomy_state WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
}
export function setState(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO autonomy_state (key, value) VALUES (?, ?)").run(key, value);
}
