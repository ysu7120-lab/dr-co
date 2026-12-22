import type { DatabaseSync } from "node:sqlite";
import { tokenize } from "@drco/map";
import type { GrantStore } from "@drco/workspace";
import { queryDb, readSchema } from "./connector.js";

export interface DocHint {
  rootId: string;
  rel: string;
  /** 이 문서에 그대로 적힌 DB 값(몇 개 예시) */
  values: string[];
  /** 서로 다른 DB 값이 몇 개 적혀 있는가 */
  count: number;
}

const MAX_VALUES = 300;
const keep = (v: string): boolean => v.length >= 3 && v.length <= 40 && /[\p{L}\p{N}]/u.test(v) && !/^[\d\s,.\-:/]+$/.test(v);

/**
 * AI 없이, DB 에 들어 있는 값(제품 코드·거래처 이름·작업 이름 등)이 그대로 적힌 문서를 찾는다.
 * "이 DB 와 관련된 문서"를 AI 가 검색어를 떠올려 찾는 대신, DB 쪽에서 문서로 가는 길을 한 번 더 열어 준다.
 * 종류가 몇 개 안 되는 열(상태 같은 것)과 날짜·숫자는 건너뛴다. 비밀번호·토큰 열은 쓰지 않는다.
 */
export async function documentHints(map: DatabaseSync, grants: GrantStore, real: string, limit = 8): Promise<DocHint[]> {
  const schema = await readSchema(real);
  const values: string[] = [];
  for (const t of schema) {
    for (const c of t.columns) {
      if (c.sensitive || !/char|text|clob|^$/i.test(c.type)) continue;
      const q = await queryDb(real, `SELECT DISTINCT "${c.name.replace(/"/g, '""')}" AS v FROM "${t.name.replace(/"/g, '""')}" WHERE "${c.name.replace(/"/g, '""')}" IS NOT NULL LIMIT 120`, { maxRows: 120 });
      if (!q.ok) continue;
      const vs = q.rows.map((r) => String(r.v ?? "").trim()).filter(keep);
      if (q.rows.length < 9) continue; // 종류가 적은 열(상태·구분)은 어느 문서에나 나온다
      for (const v of vs) if (values.length < MAX_VALUES && !values.includes(v)) values.push(v);
    }
  }
  const fts = map.prepare("SELECT c.file_id AS fid, c.text AS text FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid WHERE chunk_fts MATCH ? LIMIT 40");
  const perFile = new Map<number, Set<string>>();
  for (const v of values) {
    const toks = [...new Set(tokenize(v))].slice(0, 6);
    if (toks.length === 0) continue;
    const match = toks.map((x) => `"${x.replace(/"/g, "")}"`).join(" AND ");
    let rows: { fid: number; text: string }[];
    try {
      rows = fts.all(match) as { fid: number; text: string }[];
    } catch {
      continue;
    }
    const low = v.toLowerCase();
    for (const r of rows) if (r.text.toLowerCase().includes(low)) (perFile.get(r.fid) ?? perFile.set(r.fid, new Set()).get(r.fid)!).add(v);
  }
  const fileQ = map.prepare("SELECT root_id AS rootId, rel_path AS rel, kind FROM files WHERE id = ? AND status = 'indexed'");
  const out: DocHint[] = [];
  const roots = new Set(grants.list().map((g) => g.id));
  for (const [fid, vs] of perFile) {
    const f = fileQ.get(fid) as { rootId: string; rel: string; kind: string } | undefined;
    if (!f || f.kind === "sqlite" || !roots.has(f.rootId) || grants.excludes().isExcludedPath(f.rel.split("/"))) continue;
    out.push({ rootId: f.rootId, rel: f.rel, values: [...vs].slice(0, 3), count: vs.size });
  }
  out.sort((a, b) => b.count - a.count || a.rel.localeCompare(b.rel));
  return out.slice(0, limit);
}
