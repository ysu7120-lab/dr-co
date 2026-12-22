/**
 * 검색용 토큰 만들기. 형태소 분석기 없이 한국어 조사·어미에 견디도록 한다.
 *  - 한글: 두 글자씩 겹치는 조각(바이그램). "출시일은" → 출시, 시일, 일은. 한 글자 낱말은 그대로.
 *  - 영문·숫자: 소문자 낱말. `a-100`, `2026-12-29`, `unit_price` 처럼 기호로 이어진 것은 붙인 형태(`a100`)도 함께 낸다.
 * 문서와 질문에 같은 규칙을 쓴다. 질문에서는 의문어·조사를 먼저 걷어 낸다.
 */
const HANGUL = /[가-힣]+/g;
const LATIN = /[a-z0-9]+(?:[-_./:][a-z0-9]+)*/g;

export function tokenize(text: string): string[] {
  const t = text.normalize("NFKC").toLowerCase();
  const out: string[] = [];
  for (const m of t.matchAll(HANGUL)) {
    const w = m[0];
    if (w.length === 1) out.push(w);
    else for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
  }
  for (const m of t.matchAll(LATIN)) {
    const w = m[0];
    const parts = w.split(/[-_./:]/).filter(Boolean);
    out.push(...parts);
    if (parts.length > 1) out.push(parts.join(""));
  }
  return out;
}

// 질문에서 걷어 낼 의문어·잡말(낱말 전체가 이것이면 버린다)
const STOP_WORDS = new Set([
  "뭐", "뭐야", "뭔가", "무엇", "무슨", "어떤", "어떻게", "어떠", "왜", "언제", "언제야", "언제지", "어디", "어디야", "어디서",
  "누구", "누가", "누구야", "얼마", "얼마야", "얼마지", "몇", "몇시", "며칠", "있어", "있나", "있지", "있는지", "없어", "했어", "했지",
  "했나", "됐어", "됐지", "돼", "돼있어", "알려줘", "알려", "알려줄래", "해줘", "해", "줘", "좀", "그", "이", "저", "것", "거", "게",
  "지금", "현재", "올해", "이번", "다음", "아직", "이미", "혹시", "그리고", "그런데", "에서", "으로", "하고", "해서", "는데", "인데",
]);

// 낱말 끝에서 떼어 낼 조사·어미(긴 것부터)
const SUFFIXES = [
  "이었는지", "인지", "이야", "이지", "인가", "입니까", "입니다", "했어", "했지", "했나", "하는", "한다", "해야", "에서는", "에서", "에게", "으로", "이고", "이며",
  "까지", "부터", "보다", "처럼", "이란", "라고", "이다", "에는", "에도", "으로는", "로는", "은", "는", "이", "가", "을", "를", "에", "의", "도", "로",
  "와", "과", "야", "지", "요", "죠", "나", "까", "네", "어", "아", "해",
].sort((a, b) => b.length - a.length);

function stem(word: string): string {
  let w = word;
  for (let round = 0; round < 2; round++) {
    const hit = SUFFIXES.find((s) => w.length > s.length + 1 && w.endsWith(s));
    if (!hit) break;
    w = w.slice(0, -hit.length);
  }
  return w;
}

/** 질문을 검색어 목록으로 바꾼다. 의문어와 조사를 걷어 낸 뒤 문서와 같은 규칙으로 쪼갠다. */
export function queryTerms(question: string): string[] {
  const words = question.normalize("NFKC").toLowerCase().split(/[\s,?!()[\]{}"'“”‘’·…]+/).filter(Boolean);
  const kept: string[] = [];
  for (const w of words) {
    const bare = w.replace(/[.]+$/g, "");
    if (STOP_WORDS.has(bare)) continue;
    kept.push(/[가-힣]/.test(bare) ? bare.replace(/[가-힣]+/g, (h) => stem(h)) : bare);
  }
  return [...new Set(tokenize(kept.join(" ")))];
}
