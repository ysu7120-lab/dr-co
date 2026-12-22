import { ClaudeAdapter } from "../src/claude-adapter.js";
import { CodexAdapter } from "../src/codex-adapter.js";
import { AgyAdapter } from "../src/agy-adapter.js";
import type { BrainAdapter } from "../src/brain.js";
import { PROFILES } from "./profiles.js";

/**
 * 측정 시험이 어느 두뇌로 도는지 정한다. 환경 변수 DRCO_TEST_BRAIN=gpt 이면 GPT, gemini 이면 Gemini, 아니면 Claude.
 * 같은 시험 코드·같은 합격선을 두 두뇌에 그대로 적용하려는 것이다(16단계). 합격선은 두뇌마다 따로 두지 않는다.
 */
export const BRAIN: "claude" | "gpt" | "gemini" = process.env.DRCO_TEST_BRAIN === "gpt" ? "gpt" : process.env.DRCO_TEST_BRAIN === "gemini" ? "gemini" : "claude";
export const P = PROFILES[BRAIN];
export const TEST_CODEX_HOME = process.env.DRCO_TEST_CODEX_HOME ?? "C:\\workspace\\.drco-test\\codex-home";
export const newAdapter = (): BrainAdapter => (BRAIN === "gpt" ? new CodexAdapter({ codexHome: TEST_CODEX_HOME }) : BRAIN === "gemini" ? new AgyAdapter() : new ClaudeAdapter());
