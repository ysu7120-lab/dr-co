import { dice, findDates, norm } from "./text.js";
import type { ExtractedItem } from "./extractor.js";

export interface Chunk {
  loc: string;
  text: string;
}

export type SourceState = "verified" | "estimate" | "rejected";

export interface SourceCheck {
  state: SourceState;
  /** 사용자에게 보여 줄 위치(줄 번호·쪽·시트 등) */
  loc: string | null;
  /** 실제 글에 있는 근거 문장 */
  anchor: string;
  /** 검증을 통과한 담당자(글에서 확인 못 하면 null) */
  owner: string | null;
  /** 검증을 통과한 기한(주변 글에서 확인 못 하면 null) */
  due: string | null;
  flags: string[];
}

/** "줄 3-40" 같은 조각 위치에서 시작 줄 번호를 꺼낸다 */
function startLine(loc: string): number | null {
  const m = /^줄\s+(\d+)/.exec(loc);
  return m ? Number(m[1]) : null;
}

/**
 * 항목이 가리키는 근거를 원문(지도에 저장된 글)에서 다시 확인한다.
 *  - 근거 문장이 글에 그대로 있으면 verified, 비슷한 문장만 있으면 estimate(추정), 없으면 rejected(버린다)
 *  - 기한은 근거 문장과 그 앞뒤 줄에 적힌 날짜일 때만, 담당자는 글에 이름이 있을 때만 남긴다
 */
export function checkSource(item: ExtractedItem, chunks: Chunk[], defaultYear: number): SourceCheck {
  const na = norm(item.anchor);
  const flags: string[] = [];
  let found: { chunk: Chunk; lineIdx: number; exact: boolean } | null = null;

  if (na.length >= 2) {
    for (const c of chunks) {
      if (!norm(c.text).includes(na)) continue;
      const lines = c.text.split("\n");
      const probe = na.slice(0, Math.min(na.length, 12));
      let idx = lines.findIndex((l) => norm(l).includes(na));
      if (idx < 0) idx = lines.findIndex((l) => norm(l).includes(probe));
      found = { chunk: c, lineIdx: Math.max(0, idx), exact: true };
      break;
    }
  }
  if (!found) {
    let best = { score: 0, chunk: chunks[0] as Chunk, lineIdx: 0 };
    for (const c of chunks) {
      const lines = c.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const s = Math.max(dice(item.anchor, lines[i] as string), i + 1 < lines.length ? dice(item.anchor, `${lines[i]} ${lines[i + 1]}`) : 0);
        if (s > best.score) best = { score: s, chunk: c, lineIdx: i };
      }
    }
    if (best.score >= 0.85) found = { chunk: best.chunk, lineIdx: best.lineIdx, exact: false };
  }
  if (!found) return { state: "rejected", loc: null, anchor: item.anchor, owner: null, due: null, flags: ["근거를 원문에서 찾지 못함"] };

  const lines = found.chunk.text.split("\n");
  const near = lines.slice(Math.max(0, found.lineIdx - 1), found.lineIdx + 2).join("\n");
  const sl = startLine(found.chunk.loc);
  const loc = sl !== null ? `줄 ${sl + found.lineIdx}` : found.chunk.loc;

  let due: string | null = null;
  if (item.due) {
    // 연도 없이 적힌 날짜("12/24까지")는 뽑을 때의 해로 정해졌다. 해가 바뀐 뒤 다시 확인할 때 올해로 읽으면
    // 저장된 기한과 어긋나 기한이 통째로 빠지므로, 저장된 기한의 해로도 읽어 본다.
    const years = [...new Set([defaultYear, Number(item.due.slice(0, 4))])].filter((y) => Number.isFinite(y));
    const dates = new Set(years.flatMap((y) => findDates(`${item.anchor}\n${near}`, y)));
    const da = item.dueAnchor ? norm(item.dueAnchor) : "";
    const dueQuoteOk = da.length >= 2 && chunks.some((c) => norm(c.text).includes(da)) && years.some((y) => findDates(item.dueAnchor as string, y).includes(item.due as string));
    if (dates.has(item.due) || dueQuoteOk) due = item.due;
    else flags.push("기한을 원문에서 확인하지 못해 뺐다");
  }
  let owner: string | null = null;
  if (item.owner) {
    const o = norm(item.owner);
    if (o.length >= 2 && chunks.some((c) => norm(c.text).includes(o))) owner = item.owner;
    else flags.push("담당자를 원문에서 확인하지 못해 뺐다");
  }
  if (!found.exact) flags.push("근거 문장이 원문과 정확히 같지 않음(추정)");
  const anchor = found.exact ? item.anchor : (lines[found.lineIdx] ?? item.anchor).trim();
  return { state: found.exact ? "verified" : "estimate", loc, anchor, owner, due, flags };
}
