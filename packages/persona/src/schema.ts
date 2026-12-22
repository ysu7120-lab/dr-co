import type { DatabaseSync } from "node:sqlite";

export function ensurePersonaSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS persona_selection (id INTEGER PRIMARY KEY CHECK (id = 1), pack_ids TEXT NOT NULL, applied_at TEXT NOT NULL);
    -- 팩의 에이전트가 맡은 영역. 팩을 바꾸면 이 표가 다시 만들어진다.
    CREATE TABLE IF NOT EXISTS agent_placements (
      id INTEGER PRIMARY KEY, pack_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, role TEXT NOT NULL,
      unit_type TEXT NOT NULL, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, unit_name TEXT NOT NULL, reason TEXT NOT NULL
    );
  `);
}
