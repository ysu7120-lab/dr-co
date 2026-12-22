import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";

/**
 * 사용자 PC 에 설치된 `claude` 실행 파일을 찾는다.
 * PATH 에 없는 경우가 흔하다(1단계 확인). 순서: 환경 변수 → 기본 설치 위치 → PATH.
 */
export function findClaudeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DRCO_CLAUDE_PATH;
  if (explicit && existsSync(explicit)) return explicit;

  const home = env.USERPROFILE ?? homedir();
  const candidates = [
    join(home, ".local", "bin", "claude.exe"),
    ...(env.APPDATA ? [join(env.APPDATA, "npm", "claude.cmd")] : []),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Programs", "claude", "claude.exe")] : []),
  ];
  for (const c of candidates) if (existsSync(c)) return c;

  try {
    const out = execFileSync("where.exe", ["claude"], { encoding: "utf8", windowsHide: true, env });
    const first = out.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (first && existsSync(first.trim())) return first.trim();
  } catch {
    /* PATH 에도 없다 */
  }
  return null;
}
