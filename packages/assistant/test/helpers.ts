import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrantStore, AuditLog } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const ANSWER_KEY = join(REPO_ROOT, "tests", "fixtures", "answer_key.json");

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".assistant-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "a-")));
}

/** 시험용 워크스페이스를 허락하고 색인한 환경 */
export async function workspaceEnv(root = WORKSPACE_DIR) {
  const grants = new GrantStore();
  grants.add(root);
  const map = openMap(":memory:");
  await indexAll({ grants, db: map });
  return { grants, db: map, audit: new AuditLog() };
}
