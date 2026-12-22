import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT_DIR = fileURLToPath(new URL("../../../", import.meta.url));
export function tempDir(): string {
  const parent = join(REPO_ROOT_DIR, "tests", ".connectors-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "c-")));
}
