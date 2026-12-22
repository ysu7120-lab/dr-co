import { existsSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS = fileURLToPath(new URL("..", import.meta.url));

/** fs.rmSync 는 이 환경에서 한글 이름 파일을 만나면 프로세스를 죽이므로 직접 지운다. */
export function removeTree(p: string): void {
  let st;
  try { st = lstatSync(p); } catch { return; }
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const n of readdirSync(p)) removeTree(join(p, n));
    try { rmdirSync(p); } catch { /* 잠겨 있으면 다음 실행에서 지운다 */ }
  } else {
    try { unlinkSync(p); } catch { try { rmdirSync(p); } catch { /* 위와 같다 */ } }
  }
}

/**
 * 시험이 만든 임시 폴더(tests/<name>)가 쌓이지 않게 치우는 vitest globalSetup 을 만든다.
 * `keepAfter` 면 끝난 뒤에는 남겨 둔다(스크린샷 같은 결과물을 보려고). 다음 실행의 시작 때 지워진다.
 */
export function cleanupSetup(name: string, opts: { keepAfter?: boolean } = {}): () => () => void {
  const dir = join(TESTS, name);
  return () => {
    if (existsSync(dir)) removeTree(dir);
    return () => { if (!opts.keepAfter) removeTree(dir); };
  };
}
