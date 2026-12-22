import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { GrantStore } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";
import { refreshSummaries, type RefreshResult, type Summarizer, type SummaryRequest, type SummaryResult, type Trigger } from "../src/index.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".upkeep-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "u-")));
}

/** 시험용 워크스페이스를 임시 폴더로 복사해 바꿔 볼 수 있게 한다. */
export function copyWorkspace(): { dir: string; root: string; dbFile: string } {
  const dir = tempDir();
  const root = join(dir, "ws");
  cpSync(WORKSPACE_DIR, root, { recursive: true });
  return { dir, root, dbFile: join(dir, "map.db") };
}

export class FakeSummarizer implements Summarizer {
  promptVersion = "fake1";
  requests: SummaryRequest[] = [];
  failWhen: ((r: SummaryRequest) => boolean) | null = null;
  get calls(): number {
    return this.requests.length;
  }
  async summarize(req: SummaryRequest): Promise<SummaryResult> {
    this.requests.push(req);
    if (this.failWhen?.(req)) throw new Error("가짜 실패");
    const inputTokens = Math.ceil(req.text.length / 4) + 50;
    return {
      text: `요약(${req.kind}:${req.name}) ${req.text.slice(0, 20).replace(/\s+/g, " ")}`,
      model: "fake-model", effort: "low",
      usage: { inputTokens, outputTokens: 40, cacheReadTokens: 0, cacheCreateTokens: 0 },
    };
  }
  forTarget(name: string): SummaryRequest[] {
    return this.requests.filter((r) => r.name === name);
  }
  reset(): void {
    this.requests = [];
  }
}

export async function cycle(db: DatabaseSync, grants: GrantStore, s: Summarizer, trigger: Trigger = "manual", deep = false): Promise<RefreshResult> {
  await indexAll({ grants, db, deep });
  return refreshSummaries(db, { summarizer: s, trigger });
}

export function openAt(dbFile: string, root: string): { db: DatabaseSync; grants: GrantStore } {
  const grants = new GrantStore();
  grants.add(root);
  return { db: openMap(dbFile), grants };
}
