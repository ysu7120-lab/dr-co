import type { DatabaseSync } from "node:sqlite";
import { ensureUpkeepSchema } from "@drco/upkeep";

/** 일 모델 테이블. 지도 DB 와 같은 파일에 둔다. */
export function ensureWorkSchema(db: DatabaseSync): void {
  ensureUpkeepSchema(db); // 토큰 장부(ledger)를 함께 쓴다
  db.exec(`
    -- 파일 하나(내용 해시)에서 AI 가 뽑은 항목. 파일이 안 바뀌면 다시 뽑지 않는다.
    CREATE TABLE IF NOT EXISTS extractions (
      content_hash TEXT NOT NULL, prompt_version TEXT NOT NULL, json TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY (content_hash, prompt_version)
    );
    -- 경로마다 마지막으로 뽑은 파일 내용(해시). 파일이 바뀌어 다시 뽑을 때 이전 표현을 이어 쓰는 데 쓴다.
    CREATE TABLE IF NOT EXISTS extraction_paths (
      root_id TEXT NOT NULL, rel_path TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY (root_id, rel_path)
    );
    CREATE TABLE IF NOT EXISTS work_items (
      id TEXT PRIMARY KEY, root_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, owner TEXT, due TEXT,
      status TEXT NOT NULL, flow TEXT, project TEXT, flags TEXT NOT NULL DEFAULT '[]', note TEXT,
      first_seen_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_item_sources (
      item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
      root_id TEXT NOT NULL, rel_path TEXT NOT NULL, loc TEXT, anchor TEXT NOT NULL, content_hash TEXT NOT NULL,
      state TEXT NOT NULL, mention_status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS wis_item ON work_item_sources (item_id);
    CREATE TABLE IF NOT EXISTS verifications (
      item_id TEXT PRIMARY KEY, claim_key TEXT NOT NULL, verdict TEXT NOT NULL, evidence TEXT NOT NULL,
      evidence_hashes TEXT NOT NULL, reason TEXT, model TEXT, at TEXT NOT NULL
    );
  `);
}
