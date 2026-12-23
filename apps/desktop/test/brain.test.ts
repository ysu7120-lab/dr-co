import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ClaudeAdapter, type BrainAdapter, type BrainEvent, type LimitsSnapshot } from "@drco/agent-core";
import { Services } from "../src/services.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const parent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(parent, { recursive: true });
const mk = () => realpathSync.native(mkdtempSync(join(parent, "br-")));

describe("두뇌는 Claude Code 하나: 로그인 안내·한도 (앱의 서비스 계층)", () => {
  it("이전 버전에서 GPT·Gemini 를 골라 두었어도 오류 없이 Claude 로 돌아간다", async () => {
    for (const old of ["gpt", "gemini"]) {
      const dir = mk();
      const before = new Services({ userData: dir, autoIndex: false, memoryVault: true });
      before.store.setSetting("brain", old);
      before.close();
      const s = new Services({ userData: dir, autoIndex: false, memoryVault: true });
      expect(s.adapter).toBeInstanceOf(ClaudeAdapter);
      s.loginOverride = { state: "login_required", reason: "시험" };
      const g = await s.loginGuide(true);
      expect(g.title).toContain("Claude");
      expect(g.steps.join(" ")).not.toMatch(/GPT|agy/);
      s.close();
    }
  });

  it("Claude 는 한도를 조회하지 못해도(null) 앱이 그대로 돈다", async () => {
    const s = new Services({ userData: mk(), autoIndex: false, memoryVault: true });
    await s.refreshLimits(true);
    expect(s.limitsNow()).toBeNull();
    expect(s.autonomy.status().limitUsed).toBeNull();
    s.close();
  });

  it("두뇌가 알려 준 한도가 자율 루프의 몫을 넘으면 앱의 자율 루프가 멈춘다", async () => {
    const snap: LimitsSnapshot = { windows: [{ label: "5시간", usedFraction: 0.62, windowMinutes: 300, resetsAt: null }], maxUsed: 0.62, reached: false, plan: "max", at: Date.now() };
    const adapter: BrainAdapter = {
      id: "claude", inertTools: [],
      checkLogin: async () => ({ state: "ready", method: "claude.ai" }),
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
});
