import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrantStore } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";
import type { ExtractRequest, ExtractionResult, Extractor, ExtractedItem } from "@drco/workmodel";
import type { Notifier, TriageRequest, TriageResult, Triager } from "../src/index.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const ANSWER_KEY = join(REPO_ROOT, "tests", "fixtures", "answer_key.json");

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".autonomy-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "a-")));
}

export function copyWorkspace(): { dir: string; root: string } {
  const dir = tempDir();
  const root = join(dir, "ws");
  cpSync(WORKSPACE_DIR, root, { recursive: true });
  return { dir, root };
}

export async function indexedEnv() {
  const env = copyWorkspace();
  const grants = new GrantStore();
  grants.add(env.root);
  const db = openMap(":memory:");
  await indexAll({ grants, db });
  return { ...env, grants, db, reindex: () => indexAll({ grants, db }) };
}

const USAGE = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0 };

/** 체크박스 줄과 "마감: YYYY-MM-DD 내용" 줄을 뽑는 가짜 추출기 */
export class FakeExtractor implements Extractor {
  promptVersion = "fx1";
  requests: ExtractRequest[] = [];
  usage = USAGE;
  async extract(req: ExtractRequest): Promise<ExtractionResult> {
    this.requests.push(req);
    const items: ExtractedItem[] = [];
    for (const line of req.text.split("\n")) {
      const m = /^\s*[-*]\s*\[( |x)\]\s*(.+)$/.exec(line);
      if (m) {
        const text = (m[2] as string).replace(/\(.*?\)/g, "").trim();
        items.push({ kind: "todo", text, owner: null, due: null, status: m[1] === "x" ? "claimed_done" : "open", flow: "기타", anchor: line.trim(), dueAnchor: null });
      }
      const d = /^\s*마감:\s*(\d{4}-\d{2}-\d{2})\s+(.+)$/.exec(line);
      if (d) items.push({ kind: "todo", text: (d[2] as string).trim(), owner: "이서연", due: d[1] as string, status: "open", flow: "마감", anchor: line.trim(), dueAnchor: line.trim() });
    }
    return { items, model: "fake", usage: this.usage };
  }
}

export class FakeTriager implements Triager {
  promptVersion = "ft1";
  calls: TriageRequest[] = [];
  decide: (r: TriageRequest) => boolean = () => true;
  fail = false;
  async triage(req: TriageRequest): Promise<TriageResult> {
    this.calls.push(req);
    if (this.fail) throw new Error("선별 실패");
    return { analyze: this.decide(req), reason: "시험", model: "fake", usage: USAGE };
  }
}

export class FakeNotifier implements Notifier {
  sent: { title: string; body: string; postId: number }[] = [];
  notify(n: { title: string; body: string; postId: number }): void {
    this.sent.push(n);
  }
}

/** 오늘 날짜(실제 시계) 위에서 시·분만 정한 시각 */
export function at(h: number, m = 0, dayOffset = 0): Date {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, h, m, 0);
}
export const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
