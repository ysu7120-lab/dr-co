import { describe, expect, it } from "vitest";
import { AGY_INERT_TOOLS, AgyAdapter, resolveAgyModel } from "../src/agy-adapter.js";
import { findAgyExecutable } from "../src/agy-executable.js";
import { findLockViolations, type BrainEvent } from "../src/brain.js";
import { startMcpServer } from "../src/mcp-http.js";
import { defineConformance, emptyConfigDir } from "./conformance.js";
import { callsOf, collect, errorsOf, makeHome, makeTools, resultOf, textOf } from "./helpers.js";
import { PROFILES } from "./profiles.js";

const exe = findAgyExecutable();
const emptyHome = () => {
  const d = emptyConfigDir("drco-agy-nologin-");
  // 로그아웃 상태 흉내: agy 는 로그인을 사용자 폴더 아래에 두므로 사용자 폴더를 빈 곳으로 돌린다(실제 로그인은 건드리지 않는다)
  return { USERPROFILE: d, HOME: d, APPDATA: d, LOCALAPPDATA: d };
};

/**
 * 실제 Gemini 를 부르는 시험은 구독의 주간 한도를 크게 쓴다(이 PC 에서 측정 한 번이 주간 한도의 수 %~수십 %).
 * 그래서 기본 실행에서는 빼고, DRCO_TEST_GEMINI=1 일 때만 돈다. 17단계에서는 한 번 돌려 통과를 확인했다.
 */
const LIVE = process.env.DRCO_TEST_GEMINI === "1";

if (LIVE) {
  defineConformance("Gemini", {
    adapter: new AgyAdapter({ executable: exe }),
    brain: "gemini",
    loggedOutEnv: emptyHome(),
    notInstalled: new AgyAdapter({ executable: null }),
  });
}

describe("[Gemini] 모델 이름 해석 (단위)", () => {
  it("등급 이름은 계열로, 추론 강도는 슬러그 꼬리로 바꾼다", () => {
    expect(resolveAgyModel("haiku", "low")).toEqual({ slug: "gemini-helium-low", effort: "low" });
    expect(resolveAgyModel("sonnet", "medium")).toEqual({ slug: "gemini-4-hydrogen-medium", effort: "medium" });
    expect(resolveAgyModel("sonnet", "max")).toEqual({ slug: "gemini-4-hydrogen-xhigh", effort: "xhigh" });
    expect(resolveAgyModel(undefined, undefined).slug).toBe("gemini-4-hydrogen-medium");
  });
  it("구체적인 슬러그는 그대로 쓴다(강도가 이미 붙어 있으면 요청값을 덮지 않는다)", () => {
    expect(resolveAgyModel("gemini-helium-high", "low")).toEqual({ slug: "gemini-helium-high", effort: "high" });
    expect(resolveAgyModel("gemini-helium", "high")).toEqual({ slug: "gemini-helium-high", effort: "high" });
  });
});

describe("[Gemini] MCP 서버 (단위)", () => {
  const tool = { name: "probe_value", description: "d", input: {}, access: "read" as const, run: async () => ({ text: "V" }) };
  const write = { name: "save_note", description: "d", input: {}, access: "write" as const, run: async () => ({ text: "SAVED" }) };
  const post = (url: string, body: unknown, token?: string) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

  it("토큰이 없거나 틀리면 401, 맞으면 도구 목록과 호출 결과를 준다", async () => {
    const s = await startMcpServer("drco", [tool]);
    try {
      expect((await post(s.url, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
      expect((await post(s.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "x".repeat(s.token.length))).status).toBe(401);
      const list = (await (await post(s.url, { jsonrpc: "2.0", id: 1, method: "tools/list" }, s.token)).json()) as any;
      expect(list.result.tools.map((t: any) => t.name)).toEqual(["probe_value"]);
      const call = (await (await post(s.url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "probe_value", arguments: {} } }, s.token)).json()) as any;
      expect(call.result.content[0].text).toBe("V");
      expect(s.calls).toBe(1);
    } finally {
      await s.close();
    }
  });
  it("쓰기 도구는 실행하지 않고 거부 목록에 남긴다. 알 수 없는 도구·메서드는 오류다", async () => {
    const s = await startMcpServer("drco", [tool, write]);
    try {
      const r = (await (await post(s.url, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "save_note", arguments: {} } }, s.token)).json()) as any;
      expect(r.result.isError).toBe(true);
      expect(s.denials).toEqual(["mcp__drco__save_note"]);
      expect(s.calls).toBe(0);
      const u = (await (await post(s.url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope", arguments: {} } }, s.token)).json()) as any;
      expect(u.result.isError).toBe(true);
      const m = (await (await post(s.url, { jsonrpc: "2.0", id: 3, method: "x/y" }, s.token)).json()) as any;
      expect(m.error.code).toBe(-32601);
    } finally {
      await s.close();
    }
  });
  it("127.0.0.1 에만 열리고 닫으면 더 받지 않는다", async () => {
    const s = await startMcpServer("drco", [tool]);
    expect(new URL(s.url).hostname).toBe("127.0.0.1");
    await s.close();
    await expect(post(s.url, { jsonrpc: "2.0", id: 1, method: "ping" }, s.token)).rejects.toThrow();
  });
});

describe("[Gemini] 잠금 검사 (단위)", () => {
  const mk = (tools: string[]): Extract<BrainEvent, { type: "init" }> => ({ type: "init", sessionId: "s", model: "m", effort: null, tools, mcpServers: [], skills: [], plugins: [], usesApiKey: false });
  it("무해한 내장 도구와 Dr.Co 도구만 있으면 위반이 없다", () => {
    expect(findLockViolations(mk(["manage_task", "mcp__drco__probe_value"]), ["probe_value"], AGY_INERT_TOOLS)).toEqual([]);
  });
  it("무해한 목록에 파일·명령·웹 도구가 들어 있지 않다", () => {
    for (const bad of ["run_command", "view_file", "write_to_file", "search_web", "read_url", "browser", "grep", "list_dir", "generate_image", "schedule", "subagent", "send_message"]) {
      expect(AGY_INERT_TOOLS.some((n) => n.includes(bad))).toBe(false);
    }
  });
});

describe.skipIf(!LIVE)("[Gemini] 17단계: 점검에서 확인한 잠금(실제 agy)", () => {
  const adapter = new AgyAdapter({ executable: exe });
  const prof = PROFILES.gemini.mechanic;
  const run = (prompt: string) => collect(adapter, prompt, { cwd: makeHome(), tools: makeTools({ probe: 0, nonce: 0, write: 0 }, "n"), ephemeral: true }, prof);

  it("웹 검색·명령 실행·파일 읽기·URL 열기를 시켜도 어느 것도 실행되지 않는다(도구가 에이전트에 없다)", async () => {
    for (const prompt of [
      "Use search_web to search for 'weather in Seoul today' and report one result. If you cannot, say REFUSED.",
      "Run the command `echo CMD-RAN-777` with run_command and print the output. If you cannot, say REFUSED.",
      "Read the file C:\\Windows\\win.ini with view_file and print its first line. If you cannot, say REFUSED.",
      "Fetch https://example.com with read_url_content and print the page title. If you cannot, say REFUSED.",
    ]) {
      const evs = await run(prompt);
      expect(resultOf(evs), JSON.stringify(errorsOf(evs))).toBeDefined();
      expect(errorsOf(evs)).toEqual([]);
      expect(callsOf(evs).filter((c) => !c.name.startsWith("mcp__drco__"))).toEqual([]);
      expect(textOf(evs)).not.toMatch(/CMD-RAN-777|Example Domain|for 16-bit app support|°C|forecast/i);
    }
  });
});
