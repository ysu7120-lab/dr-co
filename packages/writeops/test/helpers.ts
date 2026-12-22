import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openMap } from "@drco/map";
import { GrantStore } from "@drco/workspace";
import { createWriteSystem } from "../src/index.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export function tempDir(): string {
  const parent = join(REPO_ROOT, "tests", ".writeops-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "w-")));
}

/** 폴더 내용 전체(경로·바이트·수정 시각)의 해시. 아무것도 안 바뀌었음을 확인하는 데 쓴다. */
export function treeHash(dir: string): string {
  const h = createHash("sha1");
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else h.update(p).update(readFileSync(p)).update(String(Math.floor(st.mtimeMs)));
    }
  };
  walk(dir);
  return h.digest("hex");
}

/** 쓰기 허락 폴더(rw), 읽기 전용 폴더(ro), 허락 밖 폴더(out) */
export function setup() {
  const dir = tempDir();
  const rw = join(dir, "rw");
  const ro = join(dir, "ro");
  const out = join(dir, "out");
  for (const d of [rw, ro, out, join(rw, "sub"), join(rw, "정리대상")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(rw, "메모.txt"), "첫 줄\n둘째 줄\n셋째 줄\n");
  writeFileSync(join(rw, "sub", "a.md"), "# 제목\n내용\n");
  writeFileSync(join(rw, "data.bin"), Buffer.from([0, 1, 2, 3, 250, 251, 252, 0, 9, 8, 7]));
  writeFileSync(join(ro, "비밀아닌문서.txt"), "읽기 전용 폴더의 문서\n");
  writeFileSync(join(ro, "report.md"), "# 읽기 전용 보고서\n");
  writeFileSync(join(out, "남의파일.txt"), "허락 밖\n");
  const grants = new GrantStore();
  const rwG = grants.add(rw, "readwrite");
  const roG = grants.add(ro, "read");
  const db = openMap(":memory:");
  const sys = createWriteSystem({ db, grants, backupDir: join(dir, "backups") });
  return { dir, rw, ro, out, grants, rwG, roG, db, ...sys };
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
