import { localDate } from "@drco/workspace";
import type { DatabaseSync } from "node:sqlite";
import { dice, norm } from "./text.js";
import { buildCandidates, type Candidate, type ItemStatus } from "./build.js";
import type { ExtractedItem, Extractor } from "./extractor.js";
import { ensureWorkSchema } from "./schema.js";
import type { DoneVerifier } from "./verify-done.js";

export const MIN_TEXT_CHARS = 80;
export const MAX_EXTRACT_CHARS = 14_000;
const SKIP_EXT = new Set(["log", "lock"]);

export interface WorkRefreshOptions {
  extractor: Extractor;
  verifier?: DoneVerifier;
  /** YYYY-MM-DD. 기본은 오늘 */
  today?: string;
  trigger?: string;
  /** false 를 돌려주면 그 파일은 이번에 뽑지 않는다(앞단의 선별에서 볼 가치가 없다고 한 파일) */
  shouldExtract?: (f: { rootId: string; rel: string; hash: string }) => boolean;
  /** 이번 실행에서 AI 를 부를 수 있는 최대 횟수(추출과 검증 합계) */
  maxCalls?: number;
  /** 동시에 부르는 추출 수 */
  concurrency?: number;
  signal?: AbortSignal;
}

export interface WorkRefreshResult {
  extractCalls: number;
  extractHits: number;
  extractFailed: number;
  verifyCalls: number;
  verifyHits: number;
  verifyFailed: number;
  deferred: number;
  /** 선별(shouldExtract)에서 제외한 파일 수 */
  skipped: number;
  /** 원문에서 근거를 찾지 못해 버린 항목 */
  rejected: number;
  items: number;
}


/** 같은 내용·같은 주장에 대해 하루에 허용하는 실패 횟수 */
export const MAX_FAILURES_PER_DAY = 3;

/** 파일 → 항목 추출(캐시) → 근거 재확인·중복 합치기 → 완료 주장 검증(캐시) → 일 모델 저장 */
export async function refreshWorkModel(db: DatabaseSync, opts: WorkRefreshOptions): Promise<WorkRefreshResult> {
  ensureWorkSchema(db);
  const today = opts.today ?? localDate();
  const trigger = opts.trigger ?? "manual";
  const pv = opts.extractor.promptVersion;
  const maxCalls = opts.maxCalls ?? Infinity;
  const res: WorkRefreshResult = { extractCalls: 0, extractHits: 0, extractFailed: 0, verifyCalls: 0, verifyHits: 0, verifyFailed: 0, deferred: 0, skipped: 0, rejected: 0, items: 0 };
  let calls = 0;

  const putLedger = db.prepare(`INSERT INTO ledger (at, trigger_kind, kind, root_id, target, cause, detail, key, model, effort,
    input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, cost_usd, duration_ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  // ── 1. 파일마다 항목 추출 ──
  const files = (db
    .prepare(
      `SELECT f.id, f.root_id AS rootId, f.rel_path AS rel, f.ext, f.content_hash AS hash FROM files f
       WHERE f.status = 'indexed' AND f.content_hash IS NOT NULL AND f.text_len >= ? ORDER BY f.mtime_ms DESC, f.rel_path`,
    )
    .all(MIN_TEXT_CHARS) as { id: number; rootId: string; rel: string; ext: string; hash: string }[]).filter((f) => !SKIP_EXT.has(f.ext));
  const hasEx = db.prepare("SELECT 1 FROM extractions WHERE content_hash = ? AND prompt_version = ?");
  const putEx = db.prepare("INSERT OR REPLACE INTO extractions (content_hash, prompt_version, json, model, created_at) VALUES (?, ?, ?, ?, ?)");
  const prevState = db.prepare("SELECT 1 FROM ledger WHERE kind = 'extract' AND root_id = ? AND target = ? AND ok = 1 LIMIT 1");
  const getPath = db.prepare("SELECT content_hash AS h FROM extraction_paths WHERE root_id = ? AND rel_path = ?");
  const putPath = db.prepare("INSERT OR REPLACE INTO extraction_paths (root_id, rel_path, content_hash) VALUES (?, ?, ?)");
  const getEx = db.prepare("SELECT json FROM extractions WHERE content_hash = ? AND prompt_version = ?");
  const chunkText = db.prepare("SELECT text FROM chunks WHERE file_id = ? ORDER BY ord");

  // 같은 내용(추출)·같은 주장(검증)이 하루 안에 세 번 실패했으면 그날은 다시 부르지 않는다.
  // 실패가 되풀이되며 토큰을 쓰고, 뒤에 있는 다른 파일을 영영 못 읽게 막는 것을 피한다. 파일이 바뀌면 키가 달라져 다시 한다.
  const failQ = db.prepare("SELECT count(*) n FROM ledger WHERE kind = ? AND key = ? AND ok = 0 AND at >= ?");
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const failing = (kind: string, key: string) => Number((failQ.get(kind, key, dayAgo) as { n: number }).n) >= MAX_FAILURES_PER_DAY;

  const todo: typeof files = [];
  const seenHash = new Set<string>();
  for (const f of files) {
    if (hasEx.get(f.hash, pv) || seenHash.has(f.hash)) {
      if (!seenHash.has(f.hash)) res.extractHits++;
      continue;
    }
    if (failing("extract", f.hash)) {
      res.skipped++;
      continue;
    }
    if (opts.shouldExtract && !opts.shouldExtract(f)) {
      res.skipped++;
      continue;
    }
    seenHash.add(f.hash);
    todo.push(f);
  }
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const f = todo[next++] as (typeof todo)[number];
      if (opts.signal?.aborted || calls >= maxCalls) {
        res.deferred++;
        continue;
      }
      calls++;
      const text = (chunkText.all(f.id) as { text: string }[]).map((c) => c.text).join("\n").slice(0, MAX_EXTRACT_CHARS);
      const t0 = Date.now();
      const at = new Date().toISOString();
      const cause = prevState.get(f.rootId, f.rel) ? "content_changed" : "new_file";
      try {
        const r = await opts.extractor.extract({ path: f.rel, text, today }, opts.signal);
        const prevHash = (getPath.get(f.rootId, f.rel) as { h: string } | undefined)?.h;
        const prevJson = prevHash ? (getEx.get(prevHash, pv) as { json: string } | undefined)?.json : undefined;
        const items = prevJson ? stabilize(r.items, (JSON.parse(prevJson) as { items: ExtractedItem[] }).items) : r.items;
        putEx.run(f.hash, pv, JSON.stringify({ items }), r.model, at);
        res.extractCalls++;
        putLedger.run(at, trigger, "extract", f.rootId, f.rel, cause, `항목 ${r.items.length}개`, f.hash, r.model, null, r.usage.inputTokens, r.usage.outputTokens, r.usage.cacheReadTokens, r.usage.cacheCreateTokens, r.costUsd ?? null, Date.now() - t0, 1, null);
      } catch (e) {
        res.extractFailed++;
        putLedger.run(at, trigger, "extract", f.rootId, f.rel, cause, null, f.hash, null, null, 0, 0, 0, 0, null, Date.now() - t0, 0, String((e as Error).message ?? e).slice(0, 300));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 3) }, worker));

  for (const f of files) if (hasEx.get(f.hash, pv)) putPath.run(f.rootId, f.rel, f.hash);

  // ── 2. 근거 재확인과 중복 합치기 ──
  const built = buildCandidates(db, pv, today);
  res.rejected = built.rejected;

  // ── 3. 완료 주장 검증 ──
  const getV = db.prepare("SELECT claim_key, verdict, evidence, evidence_hashes, reason FROM verifications WHERE item_id = ?");
  const putV = db.prepare("INSERT OR REPLACE INTO verifications (item_id, claim_key, verdict, evidence, evidence_hashes, reason, model, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const hashOf = db.prepare("SELECT content_hash AS h FROM files WHERE root_id = ? AND rel_path = ?");
  const verdicts = new Map<string, { verdict: string; evidence: { label: string }[]; reason: string }>();
  for (const c of built.candidates) {
    if (!c.needsVerification) continue;
    const row = getV.get(c.id) as { claim_key: string; verdict: string; evidence: string; evidence_hashes: string; reason: string } | undefined;
    if (row && row.claim_key === c.claimKey) {
      const ev = JSON.parse(row.evidence) as { rootId: string; rel: string; label: string }[];
      const hs = JSON.parse(row.evidence_hashes) as string[];
      const same = ev.every((e, i) => ((hashOf.get(e.rootId, e.rel) as { h: string } | undefined)?.h ?? "") === hs[i]);
      if (same) {
        res.verifyHits++;
        verdicts.set(c.id, { verdict: row.verdict, evidence: ev, reason: row.reason });
        continue;
      }
    }
    if (!opts.verifier) continue;
    if (failing("verify", c.claimKey)) continue;
    if (opts.signal?.aborted || calls >= maxCalls) {
      res.deferred++;
      continue;
    }
    calls++;
    const t0 = Date.now();
    const at = new Date().toISOString();
    try {
      const v = await opts.verifier.verify(c, opts.signal);
      const hs = v.evidence.map((e) => (hashOf.get(e.rootId, e.rel) as { h: string } | undefined)?.h ?? "");
      putV.run(c.id, c.claimKey, v.verdict, JSON.stringify(v.evidence), JSON.stringify(hs), v.reason, v.model, at);
      res.verifyCalls++;
      verdicts.set(c.id, { verdict: v.verdict, evidence: v.evidence, reason: v.reason });
      putLedger.run(at, trigger, "verify", c.rootId, c.text.slice(0, 80), row ? "claim_or_evidence_changed" : "new_claim", `판정 ${v.verdict}`, c.claimKey, v.model, null, v.usage.inputTokens, v.usage.outputTokens, v.usage.cacheReadTokens, v.usage.cacheCreateTokens, v.costUsd ?? null, Date.now() - t0, 1, null);
    } catch (e) {
      res.verifyFailed++;
      putLedger.run(at, trigger, "verify", c.rootId, c.text.slice(0, 80), "new_claim", null, c.claimKey, null, null, 0, 0, 0, 0, null, Date.now() - t0, 0, String((e as Error).message ?? e).slice(0, 300));
    }
  }

  // ── 4. 저장 ──
  storeItems(db, built.candidates, verdicts);
  res.items = built.candidates.length;
  return res;
}

function finalStatus(c: Candidate, v: { verdict: string } | undefined): ItemStatus {
  if (!c.needsVerification) return "open";
  if (!v) return "claimed_unverified";
  if (v.verdict === "done") return c.conflict ? "claimed_unverified" : "done_verified";
  if (v.verdict === "not_done") return "reopened";
  return "claimed_unverified";
}

function storeItems(db: DatabaseSync, cands: Candidate[], verdicts: Map<string, { verdict: string; evidence: { label: string }[]; reason: string }>): void {
  const now = new Date().toISOString();
  const first = new Map((db.prepare("SELECT id, first_seen_at AS at FROM work_items").all() as { id: string; at: string }[]).map((r) => [r.id, r.at]));
  // 색인기와 같은 DB 연결을 쓴다. 색인기가 트랜잭션을 연 채일 수 있으므로 BEGIN 대신 SAVEPOINT 를 쓴다.
  db.exec("SAVEPOINT work_store");
  try {
    db.exec("DELETE FROM work_item_sources; DELETE FROM work_items;");
    const insI = db.prepare("INSERT INTO work_items (id, root_id, kind, text, owner, due, status, flow, project, flags, note, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const insS = db.prepare("INSERT INTO work_item_sources (item_id, root_id, rel_path, loc, anchor, content_hash, state, mention_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const c of cands) {
      const v = verdicts.get(c.id);
      const status = finalStatus(c, v);
      const flags = [...c.flags];
      if (status === "claimed_unverified") flags.push(c.conflict && v?.verdict === "done" ? "문서마다 상태가 달라 확인 못 함" : "완료로 적혀 있으나 확인하지 못함(추정)");
      const note = v ? `${v.reason}${v.evidence.length ? ` [${v.evidence.map((e) => e.label).join(", ")}]` : ""}` : null;
      insI.run(c.id, c.rootId, c.kind, c.text, c.owner, c.due, status, c.flow, c.project, JSON.stringify(flags), note, first.get(c.id) ?? now, now);
      for (const m of c.mentions) insS.run(c.id, m.rootId, m.rel, m.loc, m.anchor, m.contentHash, m.sourceState, m.status);
    }
    db.exec("RELEASE work_store");
  } catch (e) {
    db.exec("ROLLBACK TO work_store; RELEASE work_store");
    throw e;
  }
}

/**
 * 파일이 바뀌어 다시 뽑을 때, 같은 근거를 가리키는 항목은 이전 표현(글·흐름 이름)을 그대로 쓴다.
 * 모델이 같은 항목을 다르게 풀어 써서 항목 번호가 바뀌고 "바뀐 항목"이 늘어나는 것을 막는다.
 */
export function stabilize(next: ExtractedItem[], prev: ExtractedItem[]): ExtractedItem[] {
  const used = new Set<number>();
  return next.map((n) => {
    let best = -1;
    let bestScore = 0;
    prev.forEach((p, i) => {
      if (used.has(i) || p.kind !== n.kind) return;
      const s = Math.max(norm(p.anchor) === norm(n.anchor) ? 1 : 0, dice(p.anchor, n.anchor) >= 0.8 ? dice(p.anchor, n.anchor) : 0, dice(p.text, n.text) >= 0.8 ? dice(p.text, n.text) : 0);
      if (s > bestScore) { bestScore = s; best = i; }
    });
    if (best < 0) return n;
    used.add(best);
    const p = prev[best] as ExtractedItem;
    return { ...n, text: p.text, flow: p.flow ?? n.flow, owner: n.owner ?? p.owner };
  });
}
