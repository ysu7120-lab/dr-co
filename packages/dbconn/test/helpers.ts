import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrantStore } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const ANSWER_KEY = join(REPO_ROOT, "tests", "fixtures", "answer_key.json");

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".dbconn-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "d-")));
}

export function copyWorkspace(): { dir: string; root: string; dbPath: string } {
  const dir = tempDir();
  const root = join(dir, "ws");
  cpSync(WORKSPACE_DIR, root, { recursive: true });
  return { dir, root, dbPath: join(root, "재무자료", "orderhub.db") };
}

export async function indexedEnv() {
  const env = copyWorkspace();
  const grants = new GrantStore();
  grants.add(env.root);
  const map = openMap(":memory:");
  await indexAll({ grants, db: map });
  return { ...env, grants, map, reindex: () => indexAll({ grants, db: map }) };
}

import type { BrainAdapter, BrainEvent, BrainRunOptions, BrainTool } from "@drco/agent-core";

/** 정해 둔 대본대로 도구를 부르고 JSON 으로 답하는 가짜 두뇌 */
export class ScriptedBrain implements BrainAdapter {
  readonly id = "claude" as const;
  readonly inertTools: readonly string[] = [];
  runs = 0;
  prompts: string[] = [];
  systemPrompts: string[] = [];
  toolOutputs: string[] = [];
  constructor(public script: (tools: Map<string, BrainTool>, prompt: string) => Promise<unknown>) {}
  async checkLogin() {
    return { state: "ready" as const, method: "fake" };
  }
  async *run(prompt: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    this.runs++;
    this.prompts.push(prompt);
    this.systemPrompts.push(o.systemPrompt);
    yield { type: "init", sessionId: "s", model: "fake", effort: null, tools: o.tools.map((t) => `mcp__drco__${t.name}`), mcpServers: [{ name: "drco", status: "connected" }], skills: [], plugins: [], usesApiKey: false };
    const map = new Map(o.tools.map((t) => [t.name, { ...t, run: async (a: Record<string, unknown>) => { const r = await t.run(a); this.toolOutputs.push(r.text); return r; } }]));
    const answer = await this.script(map, prompt);
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    yield { type: "result", sessionId: "s", text, denials: [], models: ["fake"], usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0 } };
  }
}
