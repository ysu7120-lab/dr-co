/**
 * 허락된 파일 안에 섞여 있는 비밀을 AI 에게 보내기 전에 가린다. 제외 규칙이 놓친 것을 잡는 두 번째 방어선이다.
 * 완벽하지 않다: 알려진 형태만 잡는다.
 */
const PATTERNS: [string, RegExp][] = [
  ["개인 키 블록", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g],
  // 이름=값, 이름: 값. 이름에 따옴표가 있어도(JSON 의 "api_key": "…"), 값이 따옴표 안에 있고 공백이 있어도 잡는다.
  ["이름=값 형태의 비밀", /((["']?)\b[A-Za-z0-9_.-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_.-]*\2)(\s*[:=]\s*)(?!\[가려짐\]|["']\[가려짐\])(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"',}\]]{4,})/gi],
  ["접속 문자열의 비밀번호", /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+(@)/gi],
  ["AWS 키", /\bAKIA[0-9A-Z]{16}\b/g],
  ["API 키 형태", /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
];

export function redactSecrets(text: string): { text: string; count: number } {
  const r = redactSecretsDetailed(text);
  return { text: r.text, count: r.count };
}

/** 어떤 종류가 몇 건 가려졌는지까지 돌려준다(점검용). */
export function redactSecretsDetailed(text: string): { text: string; count: number; byKind: Record<string, number> } {
  let count = 0;
  const byKind: Record<string, number> = {};
  let out = text;
  for (const [label, re] of PATTERNS) {
    out = out.replace(re, (...m: unknown[]) => {
      count++;
      byKind[label] = (byKind[label] ?? 0) + 1;
      const g1 = typeof m[1] === "string" ? (m[1] as string) : "";
      const g2 = typeof m[2] === "string" ? (m[2] as string) : "";
      if (label === "이름=값 형태의 비밀") return `${g1}${typeof m[3] === "string" ? (m[3] as string) : ""}[가려짐]`;
      if (re.source.startsWith("\\b([a-z][a-z0-9+.-]*:")) return `${g1}[가려짐]${g2}`;
      return "[가려짐]";
    });
  }
  return { text: out, count, byKind };
}
