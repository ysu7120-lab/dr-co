import { createHash } from "node:crypto";

export type OpKind = "create" | "overwrite" | "edit" | "delete" | "move";

/** 사용자 확인 카드에 나오는 내용 = 실행되는 내용. 경로는 요청 때 확인한 실제 경로다. */
export interface ResolvedOp {
  kind: OpKind;
  rootId: string;
  rootName: string;
  /** 허락 폴더 기준 상대 경로(슬래시) */
  rel: string;
  real: string;
  /** create·overwrite: 새 내용 */
  content?: string;
  /** edit */
  find?: string;
  replace?: string;
  /** move */
  toRel?: string;
  toReal?: string;
}

export interface Preview {
  title: string;
  /** 사람이 읽는 변경 요약 줄들(+/-) */
  lines: string[];
  bytesBefore: number | null;
  bytesAfter: number | null;
}

export const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

export const opHashOf = (op: ResolvedOp, baseHash: string | null): string => sha256(JSON.stringify([op, baseHash]));

const clip = (s: string, n = 160) => (s.length > n ? s.slice(0, n) + "…" : s);

/** 바뀐 부분만 보여 주는 줄 비교(앞뒤 공통 줄을 걷어 낸 가운데) */
export function diffLines(before: string, after: string, max = 40): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const out: string[] = [];
  for (let i = Math.max(0, s - 2); i < s; i++) out.push(`  ${clip(a[i] as string)}`);
  for (const l of a.slice(s, ea)) out.push(`- ${clip(l)}`);
  for (const l of b.slice(s, eb)) out.push(`+ ${clip(l)}`);
  for (let i = ea; i < Math.min(a.length, ea + 2); i++) out.push(`  ${clip(a[i] as string)}`);
  return out.length > max ? [...out.slice(0, max), `… (${out.length - max}줄 더)`] : out;
}
