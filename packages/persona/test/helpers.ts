import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrantStore } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";
import type { ExtractRequest, ExtractionResult, Extractor, ExtractedItem } from "@drco/workmodel";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const PACKS_DIR = join(REPO_ROOT, "packs");

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".persona-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "p-")));
}

export async function indexedEnv() {
  const dir = tempDir();
  const root = join(dir, "workspace");
  cpSync(WORKSPACE_DIR, root, { recursive: true });
  const grants = new GrantStore();
  grants.add(root);
  const map = openMap(":memory:");
  await indexAll({ grants, db: map });
  return { dir, root, grants, map, reindex: () => indexAll({ grants, db: map }) };
}

/** 체크박스 줄을 할 일로 뽑는 가짜 추출기 */
export class FakeExtractor implements Extractor {
  promptVersion = "fx1";
  calls = 0;
  async extract(req: ExtractRequest): Promise<ExtractionResult> {
    this.calls++;
    const items: ExtractedItem[] = [];
    for (const line of req.text.split("\n")) {
      const m = /^\s*[-*]\s*\[( |x)\]\s*(.+)$/.exec(line);
      if (!m) continue;
      items.push({ kind: "todo", text: (m[2] as string).replace(/\(.*?\)/g, "").trim(), owner: null, due: null, status: m[1] === "x" ? "claimed_done" : "open", flow: "기타", anchor: line.trim(), dueAnchor: null });
    }
    return { items, model: "fake", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 } };
  }
}
