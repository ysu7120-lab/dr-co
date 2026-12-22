export interface ParsedAnswer {
  /** 근거 줄과 [모름] 표시를 뺀 본문 */
  text: string;
  unknown: boolean;
  /** 파일이 아니라 대화 자체에 대한 말(앞선 질문 되짚기 등). 근거 줄이 필요 없다. */
  chat: boolean;
  /** 답변이 적은 근거 경로(검증 전) */
  cited: string[];
}

const CITE_LINE = /^\s*[*_>#\-•]*\s*\**근거\**\s*[:：]\s*(.*)$/;

/**
 * 답변 끝의 `근거: 경로 | 경로` 줄과 `[모름]` 표시를 분리한다.
 * 근거 줄은 한 줄이거나, 줄머리 기호(-, •)로 이어지는 여러 줄일 수 있다.
 */
export function parseAnswer(raw: string): ParsedAnswer {
  const lines = raw.replace(/\r/g, "").split("\n");
  const cited: string[] = [];
  const keep: string[] = [];
  let inCite = false;
  for (const line of lines) {
    const m = CITE_LINE.exec(line);
    if (m) {
      inCite = true;
      cited.push(...splitPaths(m[1] ?? ""));
      continue;
    }
    if (inCite) {
      const b = /^\s*[-•*]\s+(.*)$/.exec(line);
      if (b) {
        cited.push(...splitPaths(b[1] ?? ""));
        continue;
      }
      if (line.trim() === "") continue;
      inCite = false;
    }
    keep.push(line);
  }
  let text = keep.join("\n").trim();
  // 답의 맨 앞에 있을 때만 "모른다"로 본다(본문 중간의 [모름] 은 문장의 일부일 수 있다)
  const unknown = /^\s*\[\s*모름\s*\]/.test(text);
  const chat = !unknown && /^\s*\[\s*대화\s*\]/.test(text);
  text = text.replace(/^\s*\[\s*(모름|대화)\s*\]\s*/, "").trim();
  return { text, unknown, chat, cited: [...new Set(cited)] };
}

function splitPaths(s: string): string[] {
  return s
    .split(/\s+\|\s+|\s*;\s+|\s*\|\s*/)
    .map((p) => p.trim().replace(/^[`'"“”*_]+|[`'"“”*_.,]+$/g, "").replace(/\s*\(.*\)$/, "").trim())
    .filter((p) => p.length > 0);
}
