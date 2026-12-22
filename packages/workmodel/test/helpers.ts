import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrantStore } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";
import type { ExtractRequest, ExtractionResult, Extractor, ExtractedItem } from "../src/index.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const ANSWER_KEY = join(REPO_ROOT, "tests", "fixtures", "answer_key.json");

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".workmodel-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "w-")));
}

export function copyWorkspace(): { dir: string; root: string } {
  const dir = tempDir();
  const root = join(dir, "ws");
  cpSync(WORKSPACE_DIR, root, { recursive: true });
  return { dir, root };
}

export async function indexed(root: string, dbFile = ":memory:") {
  const grants = new GrantStore();
  grants.add(root);
  const db = openMap(dbFile);
  await indexAll({ grants, db });
  return { grants, db };
}

/** 줄 단위 규칙으로 뽑는 가짜 추출기: `- [ ] 글`은 할 일, `- [x] 글`은 완료 주장 */
export class FakeExtractor implements Extractor {
  promptVersion = "fx1";
  requests: ExtractRequest[] = [];
  extra: ((req: ExtractRequest) => ExtractedItem[]) | null = null;
  async extract(req: ExtractRequest): Promise<ExtractionResult> {
    this.requests.push(req);
    const items: ExtractedItem[] = [];
    for (const line of req.text.split("\n")) {
      const m = /^\s*[-*]\s*\[( |x)\]\s*(.+)$/.exec(line);
      if (!m) continue;
      const text = (m[2] as string).replace(/\(.*?\)/g, "").trim();
      items.push({ kind: "todo", text, owner: null, due: null, status: m[1] === "x" ? "claimed_done" : "open", flow: "기타", anchor: line.trim(), dueAnchor: null });
    }
    if (this.extra) items.push(...this.extra(req));
    return { items, model: "fake", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 } };
  }
  forPath(p: string): number {
    return this.requests.filter((r) => r.path === p).length;
  }
}
