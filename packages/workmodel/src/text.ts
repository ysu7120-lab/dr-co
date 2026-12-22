/** 비교용 정규화: 공백·마크다운 기호·괄호류를 없애고 소문자로 */
export function norm(s: string): string {
  return s.replace(/[\s*_`#>|\[\]()（）\u200b-]+/g, "").toLowerCase();
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 두 글의 글자 2개 단위 Dice 유사도(0~1) */
export function dice(a: string, b: string): number {
  const x = norm(a);
  const y = norm(b);
  if (x.length < 2 || y.length < 2) return x === y && x.length > 0 ? 1 : 0;
  const bx = bigrams(x);
  const by = bigrams(y);
  let inter = 0;
  for (const [g, n] of bx) inter += Math.min(n, by.get(g) ?? 0);
  return (2 * inter) / (x.length - 1 + (y.length - 1));
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 글 안에 적힌 날짜를 모두 찾아 YYYY-MM-DD 로 돌려준다. 연도가 없으면 defaultYear 로 본다. */
export function findDates(text: string, defaultYear: number): string[] {
  const out = new Set<string>();
  const add = (y: number, m: number, d: number) => {
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.add(`${y}-${pad(m)}-${pad(d)}`);
  };
  for (const m of text.matchAll(/(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/g)) add(+m[1]!, +m[2]!, +m[3]!);
  for (const m of text.matchAll(/(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) add(+m[1]!, +m[2]!, +m[3]!);
  const rest = text.replace(/\d{4}\s*[-./]\s*\d{1,2}\s*[-./]\s*\d{1,2}/g, " ").replace(/\d{4}\s*년\s*\d{1,2}\s*월\s*\d{1,2}\s*일/g, " ");
  for (const m of rest.matchAll(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) add(defaultYear, +m[1]!, +m[2]!);
  for (const m of rest.matchAll(/(?<![\d/])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d/])/g)) add(defaultYear, +m[1]!, +m[2]!);
  return [...out];
}
