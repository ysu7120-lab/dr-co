import type { DatabaseSync } from "node:sqlite";
import { tokenize } from "@drco/map";
import type { Pack } from "./pack.js";

export interface Recommendation {
  packId: string;
  name: string;
  /** 0~100. 신호가 많이 보일수록 높다 */
  score: number;
  recommended: boolean;
  /** 왜 추천하는지(사람이 읽는 근거) */
  reasons: string[];
}

const W = { ext: 1, path: 1, text: 2, db: 1.5, kind: 3 };
const SAT = { ext: 5, path: 2, text: 3, db: 1, kind: 1 };

/** 단어가 적힌 문서(파일) 수. 전문 검색으로 센다. */
export function countDocsMentioning(db: DatabaseSync, word: string): number {
  const toks = [...new Set(tokenize(word))].slice(0, 6);
  if (toks.length === 0) return 0;
  try {
    const r = db
      .prepare("SELECT count(DISTINCT c.file_id) n FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid WHERE chunk_fts MATCH ?")
      .get(toks.map((t) => `"${t.replace(/"/g, "")}"`).join(" AND ")) as { n: number };
    return Number(r.n);
  } catch {
    return 0;
  }
}

/**
 * 탐색(색인) 결과만 보고 어떤 직무 팩이 어울리는지 점수를 낸다. AI 를 부르지 않는다.
 * 신호: 파일 확장자, 경로의 낱말, 문서 안의 낱말, DB 구조의 낱말, 프로젝트 종류. 팩 파일의 `signals` 가 정한다.
 */
export function recommend(db: DatabaseSync, packs: Pack[], opts: { threshold?: number; max?: number } = {}): Recommendation[] {
  const ext = new Map((db.prepare("SELECT lower(ext) e, count(*) n FROM files WHERE status = 'indexed' GROUP BY lower(ext)").all() as { e: string; n: number }[]).map((r) => [r.e, r.n]));
  const kinds = new Map((db.prepare("SELECT kind, count(*) n FROM projects GROUP BY kind").all() as { kind: string; n: number }[]).map((r) => [r.kind, r.n]));
  const pathCount = db.prepare("SELECT count(*) n FROM files WHERE status = 'indexed' AND lower(rel_path) LIKE ?");
  const dbText = (db.prepare("SELECT group_concat(c.text, ' ') t FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.kind = 'sqlite'").get() as { t: string | null }).t?.toLowerCase() ?? "";
  const textCache = new Map<string, number>();
  const docs = (w: string) => textCache.get(w) ?? (textCache.set(w, countDocsMentioning(db, w)), textCache.get(w) as number);

  const out: Recommendation[] = packs.map((p) => {
    const s = p.signals ?? {};
    const parts: { raw: number; label: string }[] = [];
    for (const e of s.extensions ?? []) {
      const n = ext.get(e.toLowerCase().replace(/^\./, "")) ?? 0;
      if (n) parts.push({ raw: W.ext * Math.min(1, n / SAT.ext), label: `.${e} 파일 ${n}개` });
    }
    for (const w of s.path_words ?? []) {
      const n = Number((pathCount.get(`%${w.toLowerCase()}%`) as { n: number }).n);
      if (n) parts.push({ raw: W.path * Math.min(1, n / SAT.path), label: `경로에 '${w}' ${n}개` });
    }
    for (const w of s.text_words ?? []) {
      const n = docs(w);
      if (n) parts.push({ raw: W.text * Math.min(1, n / SAT.text), label: `'${w}'가 적힌 문서 ${n}개` });
    }
    for (const w of s.db_words ?? []) {
      if (dbText.includes(w.toLowerCase())) parts.push({ raw: W.db * SAT.db, label: `DB 구조에 '${w}'` });
    }
    for (const k of s.project_kinds ?? []) {
      const n = kinds.get(k) ?? 0;
      if (n) parts.push({ raw: W.kind * Math.min(1, n / SAT.kind), label: `${k === "code" ? "코드 프로젝트" : "문서 묶음"} ${n}개` });
    }
    const raw = parts.reduce((a, x) => a + x.raw, 0);
    const empty = !(s.extensions?.length || s.path_words?.length || s.text_words?.length || s.db_words?.length || s.project_kinds?.length);
    const score = empty ? 5 : Math.round(100 * (1 - Math.exp(-raw / 8)));
    const reasons = empty ? ["신호가 없는 기본 팩이다. 어울리는 직무가 없을 때 쓴다"] : parts.sort((a, b) => b.raw - a.raw).slice(0, 4).map((x) => x.label);
    return { packId: p.id, name: p.name, score, recommended: false, reasons };
  });
  out.sort((a, b) => b.score - a.score || a.packId.localeCompare(b.packId));
  const thr = opts.threshold ?? 30;
  let n = 0;
  for (const r of out) {
    if (r.score >= thr && n < (opts.max ?? 3)) { r.recommended = true; n++; }
  }
  // 아무것도 어울리지 않으면 기본 팩을 추천한다
  if (n === 0) {
    const g = out.find((r) => r.packId === "general");
    if (g) g.recommended = true;
  }
  return out;
}
