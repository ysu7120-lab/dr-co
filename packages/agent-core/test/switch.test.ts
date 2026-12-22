import { describe, expect, it } from "vitest";
import { SwitchableAdapter } from "../src/switch.js";
import { BRAIN_NOTICES, LIMITED_MODE, isLimited } from "../src/limited.js";
import type { BrainAdapter, BrainEvent, BrainId, BrainRunOptions } from "../src/brain.js";

function fake(id: BrainId, seen: { resume: (string | undefined)[] }): BrainAdapter {
  return {
    id, inertTools: id === "gpt" ? ["functions.exec"] : [],
    checkLogin: async () => ({ state: "ready", method: id }),
    readLimits: id === "gpt" ? async () => ({ windows: [], maxUsed: 0.3, reached: false, plan: "plus", at: 1 }) : undefined,
    async *run(_p: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
      seen.resume.push(o.resume);
      yield { type: "init", sessionId: `${id}-s1`, model: "m", effort: null, tools: [], mcpServers: [], skills: [], plugins: [], usesApiKey: false };
      yield { type: "result", sessionId: `${id}-s1`, text: "ok", denials: [], models: [], usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 } };
    },
  };
}
const opts = (resume?: string): BrainRunOptions => ({ cwd: ".", tools: [], systemPrompt: "", ...(resume ? { resume } : {}) });
const drain = async (a: BrainAdapter, o: BrainRunOptions) => { const out: BrainEvent[] = []; for await (const e of a.run("q", o)) out.push(e); return out; };

describe("두뇌 전환 어댑터", () => {
  it("세션 번호에 두뇌 이름을 붙이고, 같은 두뇌의 세션은 이름을 떼어 이어 간다", async () => {
    const c = { resume: [] as (string | undefined)[] }, g = { resume: [] as (string | undefined)[] };
    const sw = new SwitchableAdapter({ claude: fake("claude", c), gpt: fake("gpt", g) }, "claude");
    const r = await drain(sw, opts());
    expect(r.find((e) => e.type === "result")).toMatchObject({ sessionId: "claude:claude-s1" });
    await drain(sw, opts("claude:claude-s1"));
    expect(c.resume).toEqual([undefined, "claude-s1"]);
  });
  it("다른 두뇌의 세션은 이어 가지 않고 새로 시작한다. 이름 없는 옛 세션은 Claude 의 것이다", async () => {
    const c = { resume: [] as (string | undefined)[] }, g = { resume: [] as (string | undefined)[] };
    const sw = new SwitchableAdapter({ claude: fake("claude", c), gpt: fake("gpt", g) }, "gpt");
    await drain(sw, opts("claude:abc"));
    await drain(sw, opts("legacy-uuid"));
    expect(g.resume).toEqual([undefined, undefined]);
    sw.use("claude");
    await drain(sw, opts("legacy-uuid"));
    expect(c.resume).toEqual(["legacy-uuid"]);
  });
  it("id·잠금 목록·한도 조회는 지금 두뇌 것을 따른다. 없는 두뇌로는 바꿀 수 없다", async () => {
    const x = { resume: [] as (string | undefined)[] };
    const sw = new SwitchableAdapter({ claude: fake("claude", x), gpt: fake("gpt", x) }, "claude");
    expect(sw.id).toBe("claude");
    expect(sw.inertTools).toEqual([]);
    expect(await sw.readLimits()).toBeNull();
    sw.use("gpt");
    expect(sw.inertTools).toEqual(["functions.exec"]);
    expect((await sw.readLimits())?.maxUsed).toBe(0.3);
    expect(() => sw.use("gemini")).toThrow();
    await expect(sw.startLogin()).rejects.toThrow();
  });
});

describe("제한 모드 표", () => {
  it("제한 항목마다 사용자에게 보일 이름과 이유가 있고, Claude 는 제한이 없다", () => {
    expect(LIMITED_MODE.claude).toEqual([]);
    for (const l of Object.values(LIMITED_MODE).flat()) {
      expect(l.label.length).toBeGreaterThan(3);
      expect(l.reason.length).toBeGreaterThan(10);
    }
    expect(isLimited("gpt", "db-analysis")).toBe(true);
    expect(isLimited("claude", "db-analysis")).toBe(false);
    expect(isLimited("gemini", "db-analysis")).toBe(true);
    expect(BRAIN_NOTICES.gemini.join(" ")).toContain("Google");
    expect(BRAIN_NOTICES.claude).toEqual([]);
  });
});
