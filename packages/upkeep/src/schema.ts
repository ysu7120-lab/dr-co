import type { DatabaseSync } from "node:sqlite";

/** 요약 캐시·토큰 장부 테이블. 지도 DB 와 같은 파일에 둔다. */
export function ensureUpkeepSchema(db: DatabaseSync): void {
  db.exec(`
    -- 요약 캐시: 키는 내용 해시(파일) 또는 구성 해시(프로젝트). 이름·위치는 키에 들어가지 않는다.
    CREATE TABLE IF NOT EXISTS summaries (
      kind TEXT NOT NULL, key TEXT NOT NULL, prompt_version TEXT NOT NULL,
      text TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY (kind, key, prompt_version)
    );
    -- 대상(경로)마다 마지막으로 요약한 키. 무엇이 바뀌어 다시 요약했는지 설명하는 데 쓴다.
    CREATE TABLE IF NOT EXISTS summary_state (
      kind TEXT NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, key TEXT NOT NULL,
      members TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, root_id, rel_path)
    );
    -- 토큰 장부: AI 를 부를 때마다 한 줄. 캐시로 끝난 것은 적지 않는다(건수는 실행 결과에 있다).
    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, trigger_kind TEXT NOT NULL, kind TEXT NOT NULL, root_id TEXT NOT NULL,
      target TEXT NOT NULL, cause TEXT NOT NULL, detail TEXT, key TEXT NOT NULL,
      model TEXT, effort TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_create_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL, duration_ms INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS ledger_at ON ledger (at);
  `);
}
