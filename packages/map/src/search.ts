import type { DatabaseSync } from "node:sqlite";
import { queryTerms } from "./tokenize.js";

export interface SearchHit {
  fileId: number;
  rootId: string;
  /** 루트 기준 상대 경로(슬래시) */
  path: string;
  kind: string;
  project: string | null;
  score: number;
  /** 가장 잘 맞은 조각의 위치와 미리보기 */
  loc: string;
  snippet: string;
}

export interface SearchOptions {
  limit?: number;
  rootId?: string;
  /** 후보 조각 수 */
  candidates?: number;
}

/**
 * 질문으로 파일을 찾는다. 질문에서 의문어·조사를 걷어 낸 검색어로 전문 검색(BM25)을 하고,
 * 조각 점수를 파일 단위로 모은다. 경로 이름에 맞은 것에는 가중치를 더 준다.
 */
export function search(db: DatabaseSync, question: string, opts: SearchOptions = {}): SearchHit[] {
  const terms = queryTerms(question).slice(0, 48);
  if (terms.length === 0) return [];
  const match = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
  const rows = db
    .prepare(
      `SELECT c.id AS cid, c.file_id AS fid, c.loc AS loc, c.text AS text, bm25(chunk_fts, 4.0, 1.0) AS s
       FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid
       WHERE chunk_fts MATCH ? ORDER BY s LIMIT ?`,
    )
    .all(match, opts.candidates ?? 400) as { cid: number; fid: number; loc: string; text: string; s: number }[];
  const byFile = new Map<number, { scores: number[]; best: (typeof rows)[number] }>();
  for (const r of rows) {
    const e = byFile.get(r.fid);
    const sc = -r.s;
    if (!e) byFile.set(r.fid, { scores: [sc], best: r });
    else {
      e.scores.push(sc);
      if (sc > -e.best.s) e.best = r;
    }
  }
  const meta = db.prepare(
    `SELECT f.id, f.root_id AS rootId, f.rel_path AS path, f.kind, p.name AS project FROM files f LEFT JOIN projects p ON p.id = f.project_id WHERE f.id = ?`,
  );
  const hits: SearchHit[] = [];
  for (const [fid, e] of byFile) {
    const m = meta.get(fid) as { id: number; rootId: string; path: string; kind: string; project: string | null } | undefined;
    if (!m || (opts.rootId && m.rootId !== opts.rootId)) continue;
    const s = [...e.scores].sort((a, b) => b - a);
    const score = (s[0] ?? 0) + 0.3 * (s[1] ?? 0) + 0.1 * (s[2] ?? 0);
    hits.push({ fileId: fid, rootId: m.rootId, path: m.path, kind: m.kind, project: m.project, score, loc: e.best.loc, snippet: snippetOf(e.best.text, terms) });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit ?? 5);
}

function snippetOf(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const from = Math.max(0, (at < 0 ? 0 : at) - 40);
  return text.slice(from, from + 200).replace(/\s+/g, " ").trim();
}
