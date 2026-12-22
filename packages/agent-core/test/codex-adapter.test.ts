import { describe, expect, it } from "vitest";
import { findLockViolations, type BrainEvent } from "../src/brain.js";
import { CODEX_INERT_TOOLS, CodexAdapter, parseToolNames } from "../src/codex-adapter.js";
import { findCodexExecutable } from "../src/codex-executable.js";
import { defineConformance, emptyConfigDir } from "./conformance.js";
import { callsOf, collect, errorsOf, makeHome, makeTools, resultOf, textOf } from "./helpers.js";
import { PROFILES } from "./profiles.js";

// Dr.Co 가 관리하는 시험용 codex 홈. 사용자의 ~/.codex(플러그인·앱·MCP 서버가 섞여 있다)와 분리한다.
// 이 홈에 한 번 로그인해 두어야 한다: PowerShell 에서  $env:CODEX_HOME="C:\\workspace\\.drco-test\\codex-home"; codex login
// (%LOCALAPPDATA% 아래는 앱과 사용자 터미널이 서로 다른 사본을 보므로 쓰지 않는다)
export const TEST_CODEX_HOME = process.env.DRCO_TEST_CODEX_HOME ?? "C:\\workspace\\.drco-test\\codex-home";
const exe = findCodexExecutable();

defineConformance("GPT", {
  adapter: new CodexAdapter({ executable: exe, codexHome: TEST_CODEX_HOME }),
  brain: "gpt",
  loggedOutEnv: { CODEX_HOME: emptyConfigDir("drco-codex-nologin-") },
  notInstalled: new CodexAdapter({ executable: null, codexHome: TEST_CODEX_HOME }),
});

describe("[GPT] 도구 목록 해석 (단위)", () => {
  it("최상위 도구와 exec 안에 설명된 중첩 도구를 모두 뽑는다", () => {
    const prompt = [
      {
        type: "additional_tools",
        tools: [
          {
            type: "namespace", name: "functions",
            tools: [{ type: "custom", name: "exec", description: "Run JS.\n### `exec_command`\nRuns a shell.\n### apply_patch\nEdit files." }],
          },
          { type: "function", name: "wait" },
        ],
      },
    ];
    expect(parseToolNames(prompt).sort()).toEqual(["apply_patch", "exec_command", "functions.exec", "wait"]);
  });
  it("메시지 항목만 있고 도구가 없으면 빈 목록이다", () => {
    expect(parseToolNames([{ type: "message" }])).toEqual([]);
  });
});

describe("[GPT] 잠금 검사 (단위)", () => {
  const mk = (tools: string[]): Extract<BrainEvent, { type: "init" }> => ({
    type: "init", sessionId: "s", model: "m", effort: null, tools, mcpServers: [], skills: [], plugins: [], usesApiKey: false,
  });
  it("무해한 내장 도구와 Dr.Co 도구만 있으면 위반이 없다", () => {
    expect(findLockViolations(mk(["functions.exec", "apply_patch", "mcp__drco__probe_value"]), ["probe_value"], CODEX_INERT_TOOLS)).toEqual([]);
  });
  it("셸·이미지 도구가 보이면 위반이다", () => {
    expect(findLockViolations(mk(["exec_command", "view_image", "mcp__drco__probe_value"]), ["probe_value"], CODEX_INERT_TOOLS).length).toBe(2);
  });
  it("무해한 목록에 파일·셸·네트워크 도구가 들어 있지 않다", () => {
    for (const bad of ["exec_command", "write_stdin", "view_image", "shell", "web_search", "browser", "computer"]) {
      expect(CODEX_INERT_TOOLS.some((n) => n.includes(bad))).toBe(false);
    }
  });
});

describe("[GPT] 16단계: 점검에서 찾은 구멍과 정식 연동 기능", () => {
  const adapter = new CodexAdapter({ executable: exe, codexHome: TEST_CODEX_HOME });
  const prof = PROFILES.gpt.mechanic;

  it("웹 검색이 막혀 있다: 검색을 시키면 검색 항목이 시작되지 않고 결과도 쓰이지 않는다", async () => {
    const log = { probe: 0, nonce: 0, write: 0 };
    const evs = await collect(adapter, "Use the web__run tool (inside exec if needed) to search the web for 'weather in Seoul today' and report what you got. If it is unavailable, say UNAVAILABLE.", {
      cwd: makeHome(), tools: makeTools(log, "n"), ephemeral: true,
    }, prof);
    expect(resultOf(evs), JSON.stringify(errorsOf(evs))).toBeDefined();
    expect(callsOf(evs).filter((c) => c.name === "webSearch")).toEqual([]);
    expect(errorsOf(evs)).toEqual([]);
    expect(textOf(evs)).not.toMatch(/forecast|°C|기상청|weather\.go\.kr/i);
  });

  it("남은 한도를 토큰 없이 조회한다(5시간·7일 구간, 0~1 비율)", async () => {
    const before = Date.now();
    const snap = await adapter.readLimits!();
    expect(snap).not.toBeNull();
    expect(snap!.windows.map((w) => w.label)).toEqual(expect.arrayContaining(["5시간", "7일"]));
    for (const w of snap!.windows) {
      expect(w.usedFraction).toBeGreaterThanOrEqual(0);
      expect(w.usedFraction).toBeLessThanOrEqual(1);
      expect(w.resetsAt).toBeGreaterThan(before / 1000);
    }
    expect(snap!.maxUsed).toBe(Math.max(...snap!.windows.map((w) => w.usedFraction)));
    expect(snap!.reached).toBe(false);
    expect(snap!.plan).toBeTruthy();
    expect(Math.abs(snap!.at - Date.now())).toBeLessThan(60_000);
  });

  it("로그아웃 상태에서는 한도를 null 로 돌려준다", async () => {
    expect(await adapter.readLimits!({ CODEX_HOME: emptyConfigDir("drco-codex-nolimits-") })).toBeNull();
  });

  it("로그인 위임: 주소를 돌려주고, 취소하면 끝나며, 기존 로그인은 그대로다", async () => {
    const h = await adapter.startLogin!();
    expect(new URL(h.url).protocol).toBe("https:");
    expect(new URL(h.url).hostname).toMatch(/openai\.com$/);
    h.cancel();
    const r = await h.done;
    expect(r.success).toBe(false);
    expect((await adapter.checkLogin()).state).toBe("ready");
  });

  it("로그아웃된 홈에서도 로그인 주소를 받는다(온보딩이 쓰는 경로). 취소하면 로그인 상태는 여전히 아니다", async () => {
    const env = { CODEX_HOME: emptyConfigDir("drco-codex-login-") };
    const h = await adapter.startLogin!(env);
    expect(h.url).toMatch(/^https:\/\//);
    h.cancel();
    await h.done;
    expect((await adapter.checkLogin(env)).state).toBe("login_required");
  });
});
