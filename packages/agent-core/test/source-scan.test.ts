import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 기준 5: 인증 파일을 Dr.Co 가 직접 읽는 코드가 없다. 모든 두뇌 어댑터의 소스에 적용한다.
const srcDir = fileURLToPath(new URL("../src", import.meta.url));
const files: string[] = [];
(function walk(d: string) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    statSync(p).isDirectory() ? walk(p) : files.push(p);
  }
})(srcDir);

const forbidden: [string, RegExp][] = [
  ["자격증명 파일", /\.credentials|credentials\.json|auth\.json|\.claude\.json/i],
  ["토큰 이름", /access_?token|refresh_?token|oauth_?token\b/i],
  ["보안 저장소 직접 접근", /keychain|safeStorage|CredRead|vault/i],
  ["Claude 설정 폴더 직접 접근", /["'`/\\]\.claude["'`/\\]/],
  ["사용자 codex 홈 직접 접근", /["'`/\\]\.codex["'`/\\]/],
];

describe("기준 5: 인증 파일을 Dr.Co 가 직접 읽는 코드가 없다", () => {
  it("검사 대상에 두 어댑터가 모두 들어 있다", () => {
    const names = files.map((f) => relative(srcDir, f));
    expect(names).toContain("claude-adapter.ts");
    expect(names).toContain("codex-adapter.ts");
  });
  for (const [label, re] of forbidden) {
    it(`소스에 ${label} 접근이 없다`, () => {
      const hits = files.flatMap((f) =>
        readFileSync(f, "utf8").split("\n").map((l, i) => ({ f: relative(srcDir, f), i: i + 1, l }))
          .filter(({ l }) => re.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l) && !/CLAUDE_CODE_OAUTH_TOKEN: undefined/.test(l)),
      );
      expect(hits).toEqual([]);
    });
  }
  it("CLAUDE_CODE_OAUTH_TOKEN 은 지우는 용도로만 나온다", () => {
    const src = readFileSync(join(srcDir, "claude-adapter.ts"), "utf8");
    const uses = src.split("\n").filter((l) => l.includes("CLAUDE_CODE_OAUTH_TOKEN"));
    expect(uses.every((l) => /undefined/.test(l))).toBe(true);
  });
  it("codex 의 API 키 변수는 지우는 용도로만 나온다", () => {
    const src = readFileSync(join(srcDir, "codex-adapter.ts"), "utf8");
    const uses = src.split("\n").filter((l) => /OPENAI_API_KEY|CODEX_API_KEY/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    expect(uses.every((l) => /delete env\./.test(l))).toBe(true);
  });
});
