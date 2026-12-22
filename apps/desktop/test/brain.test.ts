import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { BrainAdapter, BrainEvent, LimitsSnapshot } from "@drco/agent-core";
import { Services } from "../src/services.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const parent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(parent, { recursive: true });
const mk = () => realpathSync.native(mkdtempSync(join(parent, "br-")));

describe("16단계: 두뇌 선택·로그인 안내·한도 (앱의 서비스 계층)", () => {
  it("기본은 Claude 이고, GPT 로 바꾸면 저장되어 다음에 켜도 GPT 다. 두뇌를 바꾸면 로그인 안내도 GPT 용이 된다", async () => {
    const dir = mk();
    const s = new Services({ userData: dir, autoIndex: false, memoryVault: true });
    expect(s.brainId()).toBe("claude");
    expect(s.brains().sort()).toEqual(["claude", "gemini", "gpt"]);
    s.setBrain("gpt");
    expect(s.brainId()).toBe("gpt");
    s.loginOverride = { state: "login_required", reason: "시험" };
    const g = await s.loginGuide(true);
    expect(g.title).toContain("GPT");
    expect(g.steps.join(" ")).toContain("GPT 로그인");
    s.close();
    const again = new Services({ userData: dir, autoIndex: false, memoryVault: true });
    expect(again.brainId()).toBe("gpt");
    again.setBrain("claude");
    again.loginOverride = { state: "login_required", reason: "시험" };
    expect((await again.loginGuide(true)).title).toContain("Claude");
    again.close();
  });

  it("GPT 로그인 위임: OpenAI 의 https 주소를 받고, 취소해도 앱은 멀쩡하다(실제 codex, 로그인 승인은 하지 않는다)", async () => {
    const s = new Services({ userData: mk(), autoIndex: false, memoryVault: true });
    s.setBrain("gpt");
    const r = await s.startBrainLogin();
    expect(new URL(r.url).protocol).toBe("https:");
    expect(new URL(r.url).hostname).toMatch(/openai\.com$|chatgpt\.com$/);
    s.close(); // 진행 중인 로그인을 취소한다
  });

  it("Claude 는 한도를 조회하지 못해도(null) 앱이 그대로 돈다", async () => {
    const s = new Services({ userData: mk(), autoIndex: false, memoryVault: true });
    await s.refreshLimits(true);
    expect(s.limitsNow()).toBeNull();
    expect(s.autonomy.status().limitUsed).toBeNull();
    s.close();
  });

  it("두뇌가 알려 준 한도가 자율 루프의 몫을 넘으면 앱의 자율 루프가 멈춘다", async () => {
    const snap: LimitsSnapshot = { windows: [{ label: "5시간", usedFraction: 0.62, windowMinutes: 300, resetsAt: null }], maxUsed: 0.62, reached: false, plan: "plus", at: Date.now() };
    const adapter: BrainAdapter = {
      id: "gpt", inertTools: [],
      checkLogin: async () => ({ state: "ready", method: "chatgpt" }),
      readLimits: async () => snap,
      // eslint-disable-next-line require-yield
      async *run(): AsyncGenerator<BrainEvent, void> { throw new Error("부르면 안 된다"); },
    };
    const s = new Services({ userData: mk(), autoIndex: false, memoryVault: true, adapter });
    expect(s.autonomy.status().paused).toBe(false);
    await s.refreshLimits(true);
    expect(s.limitsNow()?.maxUsed).toBe(0.62);
    const st = s.autonomy.status();
    expect(st.paused).toBe(true);
    expect(st.pausedBy).toBe("limit");
    s.close();
  });

  it("제한 모드: GPT 에서는 자율 루프의 문서-DB 대조가 AI 분석 없이 확인만 한다. Claude 는 그대로 분석한다", async () => {
    const s = new Services({ userData: mk(), autoIndex: false, memoryVault: true });
    const run = vi.fn(async (_o: unknown) => ({ analyzed: 0, aiCalls: 0, posts: [] as number[] }));
    (s.dbAnalyzer as unknown as { run: typeof run }).run = run;
    const step = (s as unknown as { dbStep(): { run(o: { trigger: string; remainingTokens: number; analyze?: boolean }): Promise<unknown> } }).dbStep();
    await step.run({ trigger: "auto-db", remainingTokens: 1e6, analyze: true });
    expect(run.mock.calls[0]?.[0]).toMatchObject({ analyze: true });
    s.setBrain("gpt");
    await step.run({ trigger: "auto-db", remainingTokens: 1e6, analyze: true });
    expect(run.mock.calls[1]?.[0]).toMatchObject({ analyze: false });
    s.setBrain("gemini");
    await step.run({ trigger: "auto-db", remainingTokens: 1e6, analyze: true });
    expect(run.mock.calls[2]?.[0]).toMatchObject({ analyze: false });
    s.close();
  });

  it("Gemini: 선택하면 저장되고, 로그인 안내가 agy 용이며, 한도는 실제 agy 에서 읽는다(토큰을 쓰지 않는다)", async () => {
    const dir = mk();
    const s = new Services({ userData: dir, autoIndex: false, memoryVault: true });
    s.setBrain("gemini");
    s.loginOverride = { state: "login_required", reason: "시험" };
    const g = await s.loginGuide(true);
    expect(g.title).toContain("Gemini");
    expect(g.steps.join(" ")).toContain("agy login");
    s.loginOverride = null;
    await s.refreshLimits(true);
    const l = s.limitsNow();
    expect(l).not.toBeNull();
    expect(l!.windows[0]!.label).toBe("7일");
    s.close();
    const again = new Services({ userData: dir, autoIndex: false, memoryVault: true });
    expect(again.brainId()).toBe("gemini");
    again.close();
  });
});
