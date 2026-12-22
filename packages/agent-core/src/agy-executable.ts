import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** 사용자 PC 에 설치된 `agy`(Antigravity CLI) 실행 파일을 찾는다. 순서: 환경 변수 → 기본 설치 위치 → PATH. */
export function findAgyExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DRCO_AGY_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  if (env.LOCALAPPDATA) {
    const p = join(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (existsSync(p)) return p;
  }
  try {
    const out = execFileSync("where.exe", ["agy"], { encoding: "utf8", windowsHide: true, env });
    for (const l of out.split(/\r?\n/)) {
      const t = l.trim();
      if (t && existsSync(t)) return t;
    }
  } catch {
    /* PATH 에도 없다 */
  }
  return null;
}
