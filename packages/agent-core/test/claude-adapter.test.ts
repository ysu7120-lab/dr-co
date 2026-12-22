import { describe, expect, it } from "vitest";
import { findLockViolations, type BrainEvent } from "../src/brain.js";
import { ClaudeAdapter, mapMessage } from "../src/claude-adapter.js";
import { findClaudeExecutable } from "../src/claude-executable.js";
import { defineConformance, emptyConfigDir } from "./conformance.js";
import { PROBE_VALUE, collect, initOf, makeHome, makeTools, resultOf, type CallLog } from "./helpers.js";

const exe = findClaudeExecutable();
const adapter = new ClaudeAdapter(exe);

// 두뇌와 무관한 공통 시험 (3단계 기준 1·2·3·4, 승인, 모델·추론 강도)
defineConformance("Claude", {
  adapter,
  brain: "claude",
  loggedOutEnv: { CLAUDE_CONFIG_DIR: emptyConfigDir("drco-nologin-") },
  notInstalled: new ClaudeAdapter(null),
});

describe("[Claude] 잠금 상세", () => {
  const log: CallLog = { probe: 0, nonce: 0, write: 0 };
  const tools = makeTools(log, "x");
  it("도구가 Dr.Co 것 세 개뿐이다(내장 도구는 하나도 없다)", async () => {
    const evs = await collect(adapter, "Get the probe value with the tool and reply with it exactly.", { cwd: makeHome(), tools, ephemeral: true });
    expect(initOf(evs)!.tools.sort()).toEqual(["mcp__drco__get_nonce", "mcp__drco__probe_value", "mcp__drco__save_note"]);
  });
  it("사용자 플러그인이 섞이지 않는다(두뇌 내장 플러그인만 있다)", async () => {
    const evs = await collect(adapter, "Reply OK.", { cwd: makeHome(), tools, ephemeral: true });
    expect(initOf(evs)!.plugins.filter((p) => !p.builtin)).toEqual([]);
  });
  it("스킬을 실행할 도구가 없고, 첫 요청의 입력 토큰이 작다", async () => {
    const evs = await collect(adapter, "Get the probe value with the tool and reply with it exactly.", { cwd: makeHome(), tools, ephemeral: true });
    expect(initOf(evs)!.tools).not.toContain("Skill");
    const u = resultOf(evs)!.usage;
    // 도구를 한 번 부르는 두 번의 요청 합계. 측정값은 약 3,300 이고, 잠그지 않은 기본 실행은 한 번의 요청이 약 44,000 이다(1단계).
    // 8,000 은 측정 후에 정한 회귀 방지선이다: 이 값을 넘으면 도구·스킬·설정이 새어 들어온 것이다.
    expect(u.inputTokens + u.cacheReadTokens + u.cacheCreateTokens).toBeLessThan(8000);
  });
});

describe("[Claude] 환경: API 키 변수가 있어도 구독으로 실행된다", () => {
  it("가짜 ANTHROPIC_API_KEY 를 넣어도 정상 동작하고 API 키로 표시되지 않는다", async () => {
    const log: CallLog = { probe: 0, nonce: 0, write: 0 };
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-fake-key-for-test";
    try {
      expect((await new ClaudeAdapter(exe).checkLogin()).state).toBe("ready");
      const evs = await collect(new ClaudeAdapter(exe), "Get the probe value with the tool and reply with it exactly.", { cwd: makeHome(), tools: makeTools(log, "x"), ephemeral: true });
      expect(initOf(evs)?.usesApiKey).toBe(false);
      expect(resultOf(evs)?.text).toContain(PROBE_VALUE);
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }
  });
});

describe("[Claude] 잠금 검사 (단위)", () => {
  const mk = (over: Partial<Extract<BrainEvent, { type: "init" }>> = {}): Extract<BrainEvent, { type: "init" }> => ({
    type: "init", sessionId: "s", model: "m", effort: null, tools: ["mcp__drco__probe_value"],
    mcpServers: [{ name: "drco", status: "connected" }], skills: [], plugins: [{ name: "x", builtin: true }], usesApiKey: false, ...over,
  });
  it("정상 상태는 위반이 없다", () => {
    expect(findLockViolations(mk(), ["probe_value"])).toEqual([]);
  });
  it("내장 도구가 하나라도 열려 있으면 위반이다", () => {
    expect(findLockViolations(mk({ tools: ["mcp__drco__probe_value", "Read"] }), ["probe_value"]).length).toBe(1);
  });
  it("허용 목록(무해한 내장 도구)에 있는 이름은 위반이 아니다", () => {
    expect(findLockViolations(mk({ tools: ["mcp__drco__probe_value", "functions.exec"] }), ["probe_value"], ["functions.exec"])).toEqual([]);
  });
  it("다른 MCP 서버가 붙어 있으면 위반이다", () => {
    expect(findLockViolations(mk({ mcpServers: [{ name: "drco", status: "connected" }, { name: "claude.ai Drive", status: "connected" }] }), ["probe_value"]).length).toBe(1);
  });
  it("사용자가 설치한 플러그인이 있으면 위반이다", () => {
    expect(findLockViolations(mk({ plugins: [{ name: "mine", builtin: false }] }), ["probe_value"]).length).toBe(1);
  });
  it("API 키로 실행되고 있으면 위반이다", () => {
    expect(findLockViolations(mk({ usesApiKey: true }), ["probe_value"]).length).toBe(1);
  });
  it("등록하지 않은 Dr.Co 도구가 열려 있으면 위반이다", () => {
    expect(findLockViolations(mk({ tools: ["mcp__drco__probe_value", "mcp__drco__other"] }), ["probe_value"]).length).toBe(1);
  });
});

describe("[Claude] 메시지 변환 (단위)", () => {
  it("인증 실패 어시스턴트 메시지를 login_required 로 바꾼다", () => {
    const evs = mapMessage({ type: "assistant", error: "authentication_failed", message: { content: [] } } as never);
    expect(evs[0]).toMatchObject({ type: "error", code: "login_required" });
  });
  it("한도 이벤트를 limits 로 바꾼다", () => {
    const evs = mapMessage({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.8, resetsAt: 123 } } as never);
    expect(evs[0]).toEqual({ type: "limits", status: "allowed_warning", window: "five_hour", utilization: 0.8, resetsAt: 123 });
  });
  it("실패한 결과를 failed 로 바꾼다", () => {
    const evs = mapMessage({ type: "result", subtype: "error_max_turns", is_error: true, errors: ["too many"] } as never);
    expect(evs[0]).toMatchObject({ type: "error", code: "failed" });
  });
});
