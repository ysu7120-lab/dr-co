import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ensureUpkeepSchema } from "./schema.js";
import type { Summarizer, SummaryResult } from "./summarizer.js";

export type Trigger = "startup" | "watch" | "manual";

export const MIN_TEXT_CHARS = 80;
export const MAX_FILE_INPUT_CHARS = 12_000;
export const MAX_PROJECT_INPUT_CHARS = 12_000;
const NO_SUMMARY_NAMES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock)$|\.lock$/i;

export interface RefreshOptions {
  summarizer: Summarizer;
  trigger?: Trigger;
  /** 이번 실행에서 AI 를 부를 수 있는 최대 횟수. 넘으면 나머지는 다음 실행으로 미룬다. */
  maxCalls?: number;
  /** 부르지 않고 무엇을 부르게 될지만 센다 */
  dryRun?: boolean;
  signal?: AbortSignal;
}

export interface RefreshResult {
  fileHits: number;
  fileCalls: number;
  projectHits: number;
  projectCalls: number;
  /** 호출 한도 때문에 미룬 요약 수 */
  deferred: number;
  failed: number;
  /** 파일 요약이 아직 없어 만들지 못한 프로젝트 수 */
  projectsWaiting: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** dryRun 일 때: 부르게 될 요약과 보낼 글자 수 */
  pending: { files: number; projects: number; inputChars: number };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const short = (h: string | null | undefined) => (h ? h.slice(0, 8) : "-");

interface FileRow {
  id: number;
  root_id: string;
  rel_path: string;
  content_hash: string;
  project_id: number | null;
}
interface ProjectRow {
  id: number;
  root_id: string;
  rel_path: string;
  name: string;
  parent_id: number | null;
}
interface StateRow {
  key: string;
  members: string | null;
}
type Members = { files: Record<string, string>; children: Record<string, string> };

/**
 * 지도에 있는 파일·프로젝트 중 요약이 없거나 낡은 것만 AI 로 요약한다.
 * 파일 키는 내용 해시, 프로젝트 키는 구성 파일의 해시와 하위 프로젝트 키다. 이름과 위치는 키에 없으므로
 * 이름만 바뀌거나 옮겨진 것은 캐시에 걸려 AI 를 부르지 않는다.
 */
export async function refreshSummaries(db: DatabaseSync, opts: RefreshOptions): Promise<RefreshResult> {
  ensureUpkeepSchema(db);
  const pv = opts.summarizer.promptVersion;
  const trigger = opts.trigger ?? "manual";
  const res: RefreshResult = {
    fileHits: 0, fileCalls: 0, projectHits: 0, projectCalls: 0, deferred: 0, failed: 0, projectsWaiting: 0, calls: 0,
    inputTokens: 0, outputTokens: 0, pending: { files: 0, projects: 0, inputChars: 0 },
  };
  const maxCalls = opts.maxCalls ?? Infinity;

  const getCached = db.prepare("SELECT text FROM summaries WHERE kind = ? AND key = ? AND prompt_version = ?");
  const putCached = db.prepare("INSERT OR REPLACE INTO summaries (kind, key, prompt_version, text, model, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  const getState = db.prepare("SELECT key, members FROM summary_state WHERE kind = ? AND root_id = ? AND rel_path = ?");
  const putState = db.prepare("INSERT OR REPLACE INTO summary_state (kind, root_id, rel_path, key, members, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  const putLedger = db.prepare(`INSERT INTO ledger (at, trigger_kind, kind, root_id, target, cause, detail, key, model, effort,
    input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, cost_usd, duration_ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const chunkText = db.prepare("SELECT text FROM chunks WHERE file_id = ? ORDER BY ord");

  /** 요약 하나를 만든다. 한도·중단·dryRun 이면 null */
  async function call(
    kind: "file" | "project", root: string, target: string, key: string, cause: string, detail: string, text: string,
  ): Promise<string | null> {
    if (opts.dryRun) {
      if (kind === "file") res.pending.files++;
      else res.pending.projects++;
      res.pending.inputChars += text.length;
      return null;
    }
    if (opts.signal?.aborted || res.calls >= maxCalls) {
      res.deferred++;
      return null;
    }
    const t0 = Date.now();
    const at = new Date().toISOString();
    let r: SummaryResult;
    try {
      r = await opts.summarizer.summarize({ kind, name: target || "(루트)", text }, opts.signal);
    } catch (e) {
      res.calls++;
      res.failed++;
      putLedger.run(at, trigger, kind, root, target, cause, detail, key, null, null, 0, 0, 0, 0, null, Date.now() - t0, 0, String((e as Error).message ?? e).slice(0, 300));
      return null;
    }
    res.calls++;
    res.inputTokens += r.usage.inputTokens;
    res.outputTokens += r.usage.outputTokens;
    putCached.run(kind, key, pv, r.text, r.model, at);
    putLedger.run(at, trigger, kind, root, target, cause, detail, key, r.model, r.effort, r.usage.inputTokens, r.usage.outputTokens,
      r.usage.cacheReadTokens, r.usage.cacheCreateTokens, r.costUsd ?? null, Date.now() - t0, 1, null);
    return r.text;
  }

  // ── 파일 ────────────────────────────────────────────────
  const files = (db.prepare(
    `SELECT id, root_id, rel_path, content_hash, project_id FROM files
     WHERE status = 'indexed' AND content_hash IS NOT NULL AND text_len >= ? ORDER BY mtime_ms DESC, root_id, rel_path`,
  ).all(MIN_TEXT_CHARS) as unknown as FileRow[]).filter((f) => !NO_SUMMARY_NAMES.test(f.rel_path));

  const fileSummary = new Map<number, string>(); // file id -> 요약 글
  for (const f of files) {
    const cached = getCached.get("file", f.content_hash, pv) as { text: string } | undefined;
    const state = getState.get("file", f.root_id, f.rel_path) as StateRow | undefined;
    if (cached) {
      res.fileHits++;
      fileSummary.set(f.id, cached.text);
      if (state?.key !== f.content_hash && !opts.dryRun) putState.run("file", f.root_id, f.rel_path, f.content_hash, null, new Date().toISOString());
      continue;
    }
    const body = (chunkText.all(f.id) as { text: string }[]).map((c) => c.text).join("\n").slice(0, MAX_FILE_INPUT_CHARS);
    const cause = state ? "content_changed" : "new_file";
    const detail = state ? `${short(state.key)} → ${short(f.content_hash)}` : `내용 ${short(f.content_hash)}`;
    const text = await call("file", f.root_id, f.rel_path, f.content_hash, cause, detail, body);
    if (text === null) continue;
    res.fileCalls++;
    fileSummary.set(f.id, text);
    putState.run("file", f.root_id, f.rel_path, f.content_hash, null, new Date().toISOString());
  }

  // ── 프로젝트(아래에서 위로) ──────────────────────────────
  const projects = db.prepare("SELECT id, root_id, rel_path, name, parent_id FROM projects").all() as unknown as ProjectRow[];
  const depth = (p: ProjectRow) => (p.rel_path === "" ? 0 : p.rel_path.split("/").length);
  projects.sort((a, b) => depth(b) - depth(a) || a.rel_path.localeCompare(b.rel_path));
  const projKey = new Map<number, { key: string; text: string }>();
  const childrenOf = new Map<number, ProjectRow[]>();
  for (const p of projects) if (p.parent_id !== null) (childrenOf.get(p.parent_id) ?? childrenOf.set(p.parent_id, []).get(p.parent_id) as ProjectRow[]).push(p);
  const filesOf = new Map<number, FileRow[]>();
  for (const f of files) if (f.project_id !== null) (filesOf.get(f.project_id) ?? filesOf.set(f.project_id, []).get(f.project_id) as FileRow[]).push(f);

  const relIn = (p: ProjectRow, rel: string) => (p.rel_path === "" ? rel : rel.slice(p.rel_path.length + 1));

  for (const p of projects) {
    const mine = filesOf.get(p.id) ?? [];
    const kids = (childrenOf.get(p.id) ?? []).filter((k) => projKey.has(k.id));
    const missing = mine.filter((f) => !fileSummary.has(f.id)).length + (childrenOf.get(p.id) ?? []).filter((k) => !projKey.has(k.id) && (filesOf.get(k.id)?.length ?? 0) > 0).length;
    if (mine.length === 0 && kids.length === 0) continue;
    if (missing > 0) {
      res.projectsWaiting++;
      continue;
    }
    const members: Members = { files: {}, children: {} };
    for (const f of mine) members.files[relIn(p, f.rel_path)] = f.content_hash;
    for (const k of kids) members.children[relIn(p, k.rel_path)] = (projKey.get(k.id) as { key: string }).key;
    const key = sha(
      [pv, "files", ...Object.values(members.files).sort(), "children", ...Object.values(members.children).sort()].join("\n"),
    );
    const parts: string[] = [];
    const perItem = Math.max(200, Math.floor(MAX_PROJECT_INPUT_CHARS / Math.max(1, mine.length + kids.length)));
    for (const f of mine) parts.push(`### ${relIn(p, f.rel_path)}\n${(fileSummary.get(f.id) as string).slice(0, perItem)}`);
    for (const k of kids) parts.push(`## 하위 프로젝트 ${relIn(p, k.rel_path)}\n${(projKey.get(k.id) as { text: string }).text.slice(0, perItem)}`);
    const input = parts.join("\n\n").slice(0, MAX_PROJECT_INPUT_CHARS);

    const cached = getCached.get("project", key, pv) as { text: string } | undefined;
    const state = getState.get("project", p.root_id, p.rel_path) as StateRow | undefined;
    if (cached) {
      res.projectHits++;
      projKey.set(p.id, { key, text: cached.text });
      if (state?.key !== key && !opts.dryRun) putState.run("project", p.root_id, p.rel_path, key, JSON.stringify(members), new Date().toISOString());
      continue;
    }
    let cause = "new_project";
    let detail = `파일 ${mine.length}개, 하위 프로젝트 ${kids.length}개`;
    if (state) {
      cause = "members_changed";
      detail = describeMembers(state.members ? (JSON.parse(state.members) as Members) : null, members);
    }
    const text = await call("project", p.root_id, p.rel_path, key, cause, detail, input);
    if (text === null) continue;
    res.projectCalls++;
    projKey.set(p.id, { key, text });
    putState.run("project", p.root_id, p.rel_path, key, JSON.stringify(members), new Date().toISOString());
  }

  if (!opts.dryRun && !opts.signal?.aborted) {
    // 더는 없는 경로의 기록을 정리한다(요약 캐시 자체는 남겨서 되돌아온 내용에 다시 쓸 수 있다)
    db.exec(`DELETE FROM summary_state WHERE kind = 'file' AND NOT EXISTS (SELECT 1 FROM files f WHERE f.root_id = summary_state.root_id AND f.rel_path = summary_state.rel_path)`);
    db.exec(`DELETE FROM summary_state WHERE kind = 'project' AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.root_id = summary_state.root_id AND p.rel_path = summary_state.rel_path)`);
  }
  return res;
}

/** 이전 구성과 지금 구성을 비교해 무엇이 바뀌었는지 한 줄로 쓴다 */
function describeMembers(prev: Members | null, now: Members): string {
  if (!prev) return "이전 구성 기록 없음";
  const parts: string[] = [];
  const diff = (a: Record<string, string>, b: Record<string, string>, label: string) => {
    const mod = Object.keys(b).filter((k) => k in a && a[k] !== b[k]);
    const add = Object.keys(b).filter((k) => !(k in a));
    const del = Object.keys(a).filter((k) => !(k in b));
    if (mod.length) parts.push(`${label} 수정: ${mod.join(", ")}`);
    if (add.length) parts.push(`${label} 추가: ${add.join(", ")}`);
    if (del.length) parts.push(`${label} 삭제: ${del.join(", ")}`);
  };
  diff(prev.files, now.files, "파일");
  diff(prev.children, now.children, "하위 프로젝트");
  return parts.length ? parts.join("; ") : "위치·이름만 바뀐 구성(내용은 같음)";
}

export interface LedgerRow {
  id: number;
  at: string;
  trigger: string;
  kind: string;
  target: string;
  cause: string;
  detail: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  ok: boolean;
  error: string | null;
}

export function readLedger(db: DatabaseSync, sinceId = 0): LedgerRow[] {
  ensureUpkeepSchema(db);
  const rows = db.prepare("SELECT * FROM ledger WHERE id > ? ORDER BY id").all(sinceId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id), at: String(r.at), trigger: String(r.trigger_kind), kind: String(r.kind), target: String(r.target), cause: String(r.cause),
    detail: (r.detail as string | null) ?? null, model: (r.model as string | null) ?? null, inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens),
    cacheReadTokens: Number(r.cache_read_tokens), cacheCreateTokens: Number(r.cache_create_tokens), ok: Number(r.ok) === 1, error: (r.error as string | null) ?? null,
  }));
}

export function ledgerTotals(db: DatabaseSync): {
  calls: number; failed: number; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number;
  /** 입력 + 캐시 읽기 + 캐시 쓰기. Claude 는 시스템 프롬프트를 캐시 쓰기로 세므로 inputTokens 만 보면 실제보다 훨씬 작다. */
  allInputTokens: number; outputTokens: number; byCause: Record<string, number>;
} {
  const rows = readLedger(db);
  const byCause: Record<string, number> = {};
  for (const r of rows) byCause[r.cause] = (byCause[r.cause] ?? 0) + 1;
  const sum = (f: (r: LedgerRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  return {
    calls: rows.length, failed: rows.filter((r) => !r.ok).length,
    inputTokens: sum((r) => r.inputTokens), cacheReadTokens: sum((r) => r.cacheReadTokens), cacheCreateTokens: sum((r) => r.cacheCreateTokens),
    allInputTokens: sum((r) => r.inputTokens + r.cacheReadTokens + r.cacheCreateTokens), outputTokens: sum((r) => r.outputTokens), byCause,
  };
}
