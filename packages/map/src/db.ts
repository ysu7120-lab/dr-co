import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 2;

/**
 * 지도 데이터베이스. 파일 메타데이터와 전문 검색 색인을 가진다.
 * 전문 검색 색인은 토큰만 저장하는 contentless 테이블이고, 원문 조각은 chunks 에 둔다.
 */
export function openMap(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS roots (id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, markers TEXT NOT NULL, file_count INTEGER NOT NULL DEFAULT 0,
      doc_count INTEGER NOT NULL DEFAULT 0, last_mtime_ms INTEGER, parent_id INTEGER,
      UNIQUE (root_id, rel_path)
    );
    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, name TEXT NOT NULL, ext TEXT NOT NULL,
      kind TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
      status TEXT NOT NULL, reason TEXT, note TEXT, text_len INTEGER NOT NULL DEFAULT 0, chunk_count INTEGER NOT NULL DEFAULT 0,
      project_id INTEGER, seen_run INTEGER NOT NULL, indexed_run INTEGER NOT NULL,
      UNIQUE (root_id, rel_path)
    );
    CREATE INDEX IF NOT EXISTS files_status ON files (status, reason);
    CREATE INDEX IF NOT EXISTS files_project ON files (project_id);
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      ord INTEGER NOT NULL, loc TEXT NOT NULL, text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chunks_file ON chunks (file_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
      path_tok, body_tok, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'
    );
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT, root_id TEXT, stats TEXT
    );
    -- 7단계: 실행마다 어떤 파일이 새로 생기고, 바뀌고, 지워지고, 이름이 바뀌었는지의 기록
    CREATE TABLE IF NOT EXISTS changes (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL,
      kind TEXT NOT NULL, old_rel TEXT, old_hash TEXT, new_hash TEXT, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS changes_run ON changes (run_id);
    CREATE INDEX IF NOT EXISTS changes_path ON changes (root_id, rel_path);
  `);
  // 1 -> 2: 내용 해시 칸. 이미 있으면 건너뛴다.
  const cols = db.prepare("PRAGMA table_info(files)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "content_hash")) db.exec("ALTER TABLE files ADD COLUMN content_hash TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS files_hash ON files (content_hash)");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  return db;
}
