import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** 사용자 PC 에 설치된 `codex` 실행 파일을 찾는다. 순서: 환경 변수 → 기본 설치 위치 → PATH. */
export function findCodexExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DRCO_CODEX_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const candidates = [
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe")] : []),
    ...(env.APPDATA ? [join(env.APPDATA, "npm", "codex.cmd")] : []),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  try {
    const out = execFileSync("where.exe", ["codex"], { encoding: "utf8", windowsHide: true, env });
    for (const l of out.split(/\r?\n/)) {
      const t = l.trim();
      if (t && existsSync(t)) return t;
    }
  } catch {
    /* PATH 에도 없다 */
  }
  return null;
}

/** Dr.Co 가 관리하는 codex 홈 폴더(설정·로그인·세션). 사용자의 ~/.codex 와 분리한다. */
export function defaultCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.LOCALAPPDATA ?? join(env.USERPROFILE ?? ".", "AppData", "Local"), "Dr.Co", "codex-home");
}
