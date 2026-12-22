import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets, type Grant, type GrantStore } from "@drco/workspace";
import { classify, extractFile, type FileKind, type Segment } from "./extract/index.js";
import { detectProjects, projectOf, type DirInfo, type FileInfo } from "./projects.js";
import { tokenize } from "./tokenize.js";
import { walkRoot } from "./walk.js";

/** 추출기나 쪼개는 방식이 바뀌면 올린다. 올리면 모든 파일을 다시 읽는다. */
export const EXTRACTOR_VERSION = "3";
const MAX_CHUNKS_PER_FILE = 500;
const CHUNK_CHARS = 1200;

export interface RunSummary {
  runId: number;
  rootId: string;
  rootName: string;
  durationMs: number;
  files: number;
  indexed: number;
  unchanged: number;
  removed: number;
  skipped: Record<string, number>;
  metadataOnly: Record<string, number>;
  chunks: number;
  textChars: number;
  excludedEntries: { dirs: number; files: number };
  links: number;
  /** 이번 실행에서 확인한 변경. 이름만 바뀐 것은 renamed 로 센다(added·removed 에 넣지 않는다). */
  changes: { added: number; modified: number; removed: number; renamed: number };
  /** 크기·수정 시각은 달랐지만 내용(추출한 글)이 같아 조각을 다시 만들지 않은 파일 수 */
  contentSame: number;
  errors: { rel: string; code: string }[];
  projects: { rel: string; kind: string; fileCount: number }[];
  /** 이 실행에서 AI 를 부른 횟수. 이 패키지는 AI 어댑터를 가져오지 않으므로 항상 0 이다. */
  aiCalls: 0;
}

export interface IndexOptions {
  grants: GrantStore;
  db: DatabaseSync;
  /** 파일 하나를 처리할 때마다 쉬는 시간(ms). PC 사용에 지장을 주지 않으려는 조절용 */
  throttleMs?: number;
  /** 몇 파일마다 이벤트 루프를 양보할지 */
  yieldEvery?: number;
  onProgress?: (p: { rootName: string; files: number; indexed: number }) => void;
  signal?: AbortSignal;
  /**
   * 크기·수정 시각이 같아도 모든 파일을 다시 읽어 내용 해시를 비교한다.
   * 수정 시각을 되돌려 놓는 프로그램이 만든 변경까지 찾는 용도이며, 읽는 양은 폴더 크기에 비례한다.
   */
  deep?: boolean;
}

/** 내용 해시: 가린 뒤의 조각 글을 이어 붙인 것의 SHA-256. 이름·위치·서식이 아니라 AI 가 볼 글이 같은지를 본다. */
export function contentHash(texts: string[]): string {
  const h = createHash("sha256");
  for (const t of texts) {
    h.update(t);
    h.update("\u0001");
  }
  return h.digest("hex");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function splitLong(seg: Segment): Segment[] {
  if (seg.text.length <= CHUNK_CHARS * 1.5) return [seg];
  const out: Segment[] = [];
  const lines = seg.text.split("\n");
  let buf: string[] = [];
  let size = 0;
  let n = 1;
  const flush = () => {
    if (buf.length) out.push({ loc: `${seg.loc} #${n++}`, text: buf.join("\n") });
    buf = [];
    size = 0;
  };
  for (const line of lines) {
    // 한 줄이 아주 길면 잘라서 넣는다
    for (let i = 0; i < Math.max(1, Math.ceil(line.length / CHUNK_CHARS)); i++) {
      const piece = line.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      buf.push(piece);
      size += piece.length + 1;
      if (size >= CHUNK_CHARS) flush();
    }
  }
  flush();
  return out;
}

export async function indexAll(opts: IndexOptions): Promise<RunSummary[]> {
  const out: RunSummary[] = [];
  purgeRevokedRoots(opts);
  // 추출기 버전이 바뀌었으면 모든 폴더를 다시 읽는다. 버전은 전부 끝난 뒤에 적는다(첫 폴더만 다시 읽고 끝나지 않게).
  const prev = (opts.db.prepare("SELECT value FROM meta WHERE key = 'extractor_version'").get() as { value: string } | undefined)?.value;
  const forceAll = prev !== EXTRACTOR_VERSION;
  for (const g of opts.grants.list()) out.push(await indexRoot(opts, g, forceAll));
  if (!opts.signal?.aborted) opts.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('extractor_version', ?)").run(EXTRACTOR_VERSION);
  return out;
}

/**
 * 허락이 거두어진 폴더의 색인을 지운다(파일 내용 조각, 검색 색인, 프로젝트). 지운 파일은 "삭제됨" 변경으로 남겨
 * 일 모델·브리핑에서도 빠지게 한다. 허락을 거둔 뒤에는 그 폴더의 내용이 어디에도 남아 AI 에게 가지 않아야 한다.
 */
export function purgeRevokedRoots(opts: Pick<IndexOptions, "db" | "grants">): number {
  const { db } = opts;
  const live = new Set(opts.grants.list().map((g) => g.id));
  const gone = (db.prepare("SELECT DISTINCT root_id AS id FROM files").all() as { id: string }[]).map((r) => r.id).filter((id) => !live.has(id));
  for (const r of db.prepare("SELECT id FROM roots").all() as { id: string }[]) if (!live.has(r.id) && !gone.includes(r.id)) gone.push(r.id);
  if (gone.length === 0) return 0;
  let n = 0;
  db.exec("SAVEPOINT purge_roots");
  try {
    const at = new Date().toISOString();
    const delFts = db.prepare("DELETE FROM chunk_fts WHERE rowid = ?");
    const insChange = db.prepare("INSERT INTO changes (run_id, root_id, rel_path, kind, old_rel, old_hash, new_hash, at) VALUES (?, ?, ?, 'removed', NULL, ?, NULL, ?)");
    for (const rootId of gone) {
      const runId = Number(db.prepare("INSERT INTO runs (started_at, finished_at, root_id, stats) VALUES (?, ?, ?, ?)").run(at, at, rootId, JSON.stringify({ purged: true })).lastInsertRowid);
      for (const f of db.prepare("SELECT id, rel_path AS rel, content_hash AS h FROM files WHERE root_id = ?").all(rootId) as { id: number; rel: string; h: string | null }[]) {
        for (const c of db.prepare("SELECT id FROM chunks WHERE file_id = ?").all(f.id) as { id: number }[]) delFts.run(c.id);
        db.prepare("DELETE FROM chunks WHERE file_id = ?").run(f.id);
        insChange.run(runId, rootId, f.rel, f.h, at);
        n++;
      }
      db.prepare("DELETE FROM files WHERE root_id = ?").run(rootId);
      db.prepare("DELETE FROM projects WHERE root_id = ?").run(rootId);
      db.prepare("DELETE FROM roots WHERE id = ?").run(rootId);
    }
    db.exec("RELEASE purge_roots");
  } catch (e) {
    db.exec("ROLLBACK TO purge_roots; RELEASE purge_roots");
    throw e;
  }
  return n;
}

export async function indexRoot(opts: IndexOptions, root: Grant, forceAllIn?: boolean): Promise<RunSummary> {
  const { db } = opts;
  const started = Date.now();
  const rules = opts.grants.excludes();
  const runId = Number(db.prepare("INSERT INTO runs (started_at, root_id) VALUES (?, ?)").run(new Date().toISOString(), root.id).lastInsertRowid);
  db.prepare("INSERT OR REPLACE INTO roots (id, path, name) VALUES (?, ?, ?)").run(root.id, root.path, root.name);
  const prevVersion = (db.prepare("SELECT value FROM meta WHERE key = 'extractor_version'").get() as { value: string } | undefined)?.value;
  const forceAll = forceAllIn ?? prevVersion !== EXTRACTOR_VERSION;
  const deep = opts.deep === true;
  // 폴더 하나만 색인할 때(시험·도구)만 여기서 버전을 적는다. 전체 색인은 모든 폴더가 끝난 뒤 indexAll 이 적는다.
  if (forceAllIn === undefined) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('extractor_version', ?)").run(EXTRACTOR_VERSION);

  const sel = db.prepare("SELECT id, size, mtime_ms, status, reason, content_hash FROM files WHERE root_id = ? AND rel_path = ?");
  const touch = db.prepare("UPDATE files SET seen_run = ? WHERE id = ?");
  const upsert = db.prepare(`
    INSERT INTO files (root_id, rel_path, name, ext, kind, size, mtime_ms, status, reason, note, text_len, chunk_count, seen_run, indexed_run, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (root_id, rel_path) DO UPDATE SET name=excluded.name, ext=excluded.ext, kind=excluded.kind, size=excluded.size, mtime_ms=excluded.mtime_ms,
      status=excluded.status, reason=excluded.reason, note=excluded.note, text_len=excluded.text_len, chunk_count=excluded.chunk_count,
      seen_run=excluded.seen_run, indexed_run=excluded.indexed_run, content_hash=excluded.content_hash
    RETURNING id`);
  const sameContent = db.prepare("UPDATE files SET name = ?, ext = ?, kind = ?, size = ?, mtime_ms = ?, seen_run = ? WHERE id = ?");
  const setHash = db.prepare("UPDATE files SET content_hash = ? WHERE id = ?");
  const oldChunks = db.prepare("SELECT id FROM chunks WHERE file_id = ?");
  const delFts = db.prepare("DELETE FROM chunk_fts WHERE rowid = ?");
  const delChunks = db.prepare("DELETE FROM chunks WHERE file_id = ?");
  const insChunk = db.prepare("INSERT INTO chunks (file_id, ord, loc, text) VALUES (?, ?, ?, ?)");
  const insFts = db.prepare("INSERT INTO chunk_fts (rowid, path_tok, body_tok) VALUES (?, ?, ?)");

  const sum: RunSummary = {
    runId, rootId: root.id, rootName: root.name, durationMs: 0, files: 0, indexed: 0, unchanged: 0, removed: 0, skipped: {}, metadataOnly: {},
    chunks: 0, textChars: 0, excludedEntries: { dirs: 0, files: 0 }, links: 0, changes: { added: 0, modified: 0, removed: 0, renamed: 0 }, contentSame: 0, errors: [], projects: [], aiCalls: 0,
  };
  type Change = { rel: string; kind: "added" | "modified" | "removed" | "renamed"; oldRel?: string; oldHash: string | null; newHash: string | null };
  const changeList: Change[] = [];
  const dirs: DirInfo[] = [];
  const infos: FileInfo[] = [];
  let inTx = false;
  let sinceCommit = 0;
  const begin = () => { if (!inTx) { db.exec("BEGIN"); inTx = true; } };
  const commit = () => { if (inTx) { db.exec("COMMIT"); inTx = false; sinceCommit = 0; } };

  const dropChunks = (fileId: number) => {
    for (const c of oldChunks.all(fileId) as { id: number }[]) delFts.run(c.id);
    delChunks.run(fileId);
  };

  try {
    let n = 0;
    for (const ev of walkRoot(root, rules)) {
      if (opts.signal?.aborted) break;
      if (ev.type === "dir") { dirs.push({ rel: ev.rel, markers: ev.markers }); continue; }
      if (ev.type === "link") { sum.links++; continue; }
      if (ev.type === "excluded") { ev.kind === "dir" ? sum.excludedEntries.dirs++ : sum.excludedEntries.files++; continue; }
      if (ev.type === "error") { sum.errors.push({ rel: ev.rel, code: ev.code }); continue; }

      sum.files++;
      const { ext, kind } = classify(ev.name);
      infos.push({ rel: ev.rel, kind, ext, mtimeMs: ev.mtimeMs });
      begin();
      const prev = sel.get(root.id, ev.rel) as { id: number; size: number; mtime_ms: number; status: string; reason: string | null; content_hash: string | null } | undefined;
      const retryable = prev?.reason === "read_error" || prev?.reason === "changed_while_reading" || prev?.reason === "timeout";
      const unhashed = prev?.status === "indexed" && prev.content_hash === null; // 해시가 생기기 전(스키마 1)에 만든 행
      if (prev && !forceAll && !deep && !retryable && !unhashed && prev.size === ev.size && prev.mtime_ms === ev.mtimeMs) {
        touch.run(runId, prev.id);
        sum.unchanged++;
        if (prev.status === "skipped") sum.skipped[prev.reason ?? "?"] = (sum.skipped[prev.reason ?? "?"] ?? 0) + 1;
        else if (prev.status === "metadata") sum.metadataOnly[prev.reason ?? "?"] = (sum.metadataOnly[prev.reason ?? "?"] ?? 0) + 1;
        if (++sinceCommit >= 500) commit();
        continue;
      }

      commit(); // 파일을 읽는 동안(기다리는 동안)에는 트랜잭션을 열어 두지 않는다. 같은 DB 연결을 일 모델·커넥터가 함께 쓴다.
      const r = await extractFile(ev.abs, kind, ev.size, ev.ino);
      begin();
      if (!r.ok) {
        const id = (upsert.get(root.id, ev.rel, ev.name, ext, kind, ev.size, ev.mtimeMs, r.status, r.reason, null, 0, 0, runId, runId, null) as { id: number }).id;
        dropChunks(id);
        if (!prev) changeList.push({ rel: ev.rel, kind: "added", oldHash: null, newHash: null });
        else if (prev.content_hash !== null) changeList.push({ rel: ev.rel, kind: "modified", oldHash: prev.content_hash, newHash: null });
        else if (prev.size !== ev.size || prev.mtime_ms !== ev.mtimeMs) changeList.push({ rel: ev.rel, kind: "modified", oldHash: null, newHash: null });
        const bucket = r.status === "skipped" ? sum.skipped : sum.metadataOnly;
        bucket[r.reason] = (bucket[r.reason] ?? 0) + 1;
      } else {
        // 조각으로 나누기 전에 가린다(여러 줄짜리 키가 조각 경계에 걸려 뒷부분이 남지 않게)
        let redactions = r.redactions ?? 0;
        const redacted: Segment[] = r.segments.map((seg) => {
          const red = redactSecrets(seg.text);
          redactions += red.count;
          return { ...seg, text: red.text };
        });
        const chunks: Segment[] = redacted.flatMap(splitLong).slice(0, MAX_CHUNKS_PER_FILE);
        let chars = 0;
        const prepared = chunks.map((c) => {
          chars += c.text.length;
          return { loc: c.loc, text: c.text };
        });
        const hash = contentHash(prepared.map((c) => c.text));
        const sameFile = prev !== undefined && prev.size === ev.size && prev.mtime_ms === ev.mtimeMs;
        if (prev && !forceAll && prev.status === "indexed" && (prev.content_hash === hash || (prev.content_hash === null && sameFile))) {
          if (prev.content_hash === null) setHash.run(hash, prev.id); // 해시만 채운다. 바뀐 것이 아니므로 변경 기록은 없다
          // 읽었더니 글이 그대로다(저장만 다시 했거나 서식만 바뀜). 조각과 검색 색인은 건드리지 않는다.
          sameContent.run(ev.name, ext, kind, ev.size, ev.mtimeMs, runId, prev.id);
          sum.contentSame++;
          if (++sinceCommit >= 200) commit();
          n++;
          if (opts.throttleMs) { commit(); await sleep(opts.throttleMs); }
          else if (n % (opts.yieldEvery ?? 25) === 0) { commit(); await new Promise<void>((r) => setImmediate(r)); }
          continue;
        }
        if (!prev) changeList.push({ rel: ev.rel, kind: "added", oldHash: null, newHash: hash });
        else if (prev.content_hash !== hash) changeList.push({ rel: ev.rel, kind: "modified", oldHash: prev.content_hash, newHash: hash });
        const notes = [r.truncated ? "앞부분만 색인" : "", r.note ?? "", redactions ? `비밀 ${redactions}건 가림` : "", r.segments.length > MAX_CHUNKS_PER_FILE ? "조각 수 상한" : ""].filter(Boolean).join("; ");
        const id = (upsert.get(root.id, ev.rel, ev.name, ext, kind, ev.size, ev.mtimeMs, "indexed", null, notes || null, chars, prepared.length, runId, runId, hash) as { id: number }).id;
        dropChunks(id);
        const pathTok = tokenize(`${root.name} ${ev.rel.replace(/\.[^./]+$/, "")}`).join(" ");
        prepared.forEach((c, i) => {
          const cid = Number(insChunk.run(id, i, c.loc, c.text).lastInsertRowid);
          insFts.run(cid, pathTok, tokenize(c.text).join(" "));
        });
        sum.indexed++;
        sum.chunks += prepared.length;
        sum.textChars += chars;
      }
      if (++sinceCommit >= 200) commit();
      opts.onProgress?.({ rootName: root.name, files: sum.files, indexed: sum.indexed });
      n++;
      if (opts.throttleMs) { commit(); await sleep(opts.throttleMs); }
      else if (n % (opts.yieldEvery ?? 25) === 0) { commit(); await new Promise<void>((r) => setImmediate(r)); }
    }
    commit();

    // 이번에 보이지 않은 파일(지워졌거나 제외 대상이 된 것)을 지운다
    if (!opts.signal?.aborted) {
      begin();
      for (const f of db.prepare("SELECT id, rel_path, content_hash FROM files WHERE root_id = ? AND seen_run < ?").all(root.id, runId) as { id: number; rel_path: string; content_hash: string | null }[]) {
        changeList.push({ rel: f.rel_path, kind: "removed", oldHash: f.content_hash, newHash: null });
        dropChunks(f.id);
        db.prepare("DELETE FROM files WHERE id = ?").run(f.id);
        sum.removed++;
      }
      commit();
    }

    // 지워진 파일과 새 파일의 내용이 같으면 이름이 바뀌거나 옮겨진 것으로 본다
    if (!opts.signal?.aborted) {
      const addedByHash = new Map<string, Change[]>();
      for (const c of changeList) if (c.kind === "added" && c.newHash) (addedByHash.get(c.newHash) ?? addedByHash.set(c.newHash, []).get(c.newHash) as Change[]).push(c);
      const gone = new Set<Change>();
      for (const rm of changeList) {
        if (rm.kind !== "removed" || !rm.oldHash) continue;
        const cand = addedByHash.get(rm.oldHash)?.shift();
        if (!cand) continue;
        cand.kind = "renamed";
        cand.oldRel = rm.rel;
        cand.oldHash = rm.oldHash;
        gone.add(rm);
      }
      for (let i = changeList.length - 1; i >= 0; i--) if (gone.has(changeList[i] as Change)) changeList.splice(i, 1);
    }
    for (const c of changeList) sum.changes[c.kind]++;
    begin();
    const insChange = db.prepare("INSERT INTO changes (run_id, root_id, rel_path, kind, old_rel, old_hash, new_hash, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const at = new Date().toISOString();
    for (const c of changeList) insChange.run(runId, root.id, c.rel, c.kind, c.oldRel ?? null, c.oldHash, c.newHash, at);
    commit();

    // 프로젝트를 다시 계산하고 파일에 연결한다
    const projects = detectProjects(dirs, infos, root.name);
    begin();
    db.prepare("DELETE FROM projects WHERE root_id = ?").run(root.id);
    const insProj = db.prepare("INSERT INTO projects (root_id, rel_path, name, kind, markers, file_count, doc_count, last_mtime_ms, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id");
    const ids = new Map<string, number>();
    for (const p of projects) {
      const id = (insProj.get(root.id, p.rel, p.name, p.kind, JSON.stringify(p.markers), p.fileCount, p.docCount, p.lastMtimeMs, p.parent === null ? null : (ids.get(p.parent) ?? null)) as { id: number }).id;
      ids.set(p.rel, id);
    }
    const setProj = db.prepare("UPDATE files SET project_id = ? WHERE root_id = ? AND rel_path = ?");
    for (const f of infos) setProj.run(projectOf(f.rel, projects) ? (ids.get((projectOf(f.rel, projects) as { rel: string }).rel) ?? null) : null, root.id, f.rel);
    commit();
    sum.projects = projects.map((p) => ({ rel: p.rel === "" ? "(루트)" : p.rel, kind: p.kind, fileCount: p.fileCount }));
  } finally {
    commit();
  }
  sum.durationMs = Date.now() - started;
  db.prepare("UPDATE runs SET finished_at = ?, stats = ? WHERE id = ?").run(new Date().toISOString(), JSON.stringify(sum), runId);
  return sum;
}

/** DB 파일 크기(바이트). WAL 파일 포함 */
export function dbBytes(path: string): number {
  let t = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      t += statSync(path + suffix).size;
    } catch {
      /* 없으면 0 */
    }
  }
  return t;
}

export type { FileKind };
