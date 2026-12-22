import { redactSecrets } from "@drco/workspace";
import type { ExtractOutcome, Segment } from "./types.js";
import { fail } from "./types.js";

export const TEXT_INDEX_BYTES = 1_000_000;

/** 글자 파일을 읽는다. UTF-8 이 아니면 EUC-KR(옛 한글 인코딩)을 시도한다. */
export function decodeText(buf: Buffer): { text: string; encoding: string } | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.subarray(2).toString("utf16le"), encoding: "utf-16le" };
  const head = buf.subarray(0, 8000);
  if (head.includes(0)) return null; // 글자 파일이 아니다
  const start = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  // 앞부분만 읽은 큰 파일은 글자 중간에서 잘렸을 수 있다. 끝의 불완전한 글자(최대 3바이트)는 떼고 읽는다.
  for (let cut = 0; cut <= 3 && buf.length - cut > start; cut++) {
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(start, buf.length - cut)), encoding: "utf-8" };
    } catch {
      /* 한 바이트 더 떼고 다시 */
    }
  }
  {
    const t = new TextDecoder("euc-kr").decode(buf);
    const bad = (t.match(/\uFFFD/g)?.length ?? 0) / Math.max(1, t.length);
    return bad < 0.02 ? { text: t, encoding: "euc-kr" } : null;
  }
}

/** 줄 단위로 약 1200자씩 묶어 위치("줄 a-b")를 붙인다. */
export function chunkLines(text: string, maxChars = 1200): Segment[] {
  const lines = text.split(/\r?\n/);
  const out: Segment[] = [];
  let buf: string[] = [];
  let size = 0;
  let start = 1;
  const flush = (end: number) => {
    const t = buf.join("\n").trim();
    if (t) out.push({ loc: `줄 ${start}-${end}`, text: t });
    buf = [];
    size = 0;
  };
  lines.forEach((line, i) => {
    const n = i + 1;
    if (buf.length === 0) start = n;
    buf.push(line);
    size += line.length + 1;
    if (size >= maxChars) flush(n);
  });
  if (buf.length) flush(lines.length);
  return out;
}

export function extractText(buf: Buffer, totalSize: number): ExtractOutcome {
  const d = decodeText(buf);
  if (!d) return fail("metadata", "binary");
  if (d.text.trim().length === 0) return fail("skipped", "empty");
  const truncated = totalSize > buf.length;
  const note = d.encoding === "utf-8" ? undefined : d.encoding;
  // 조각으로 쪼개기 전에 가린다. 개인 키처럼 여러 줄에 걸친 비밀이 조각 경계에서 잘려 남는 것을 막는다.
  const red = redactSecrets(d.text);
  return { ok: true, segments: chunkLines(red.text), truncated, ...(note ? { note } : {}), ...(red.count ? { redactions: red.count } : {}) };
}
