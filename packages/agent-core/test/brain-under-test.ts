import { ClaudeAdapter } from "../src/claude-adapter.js";
import type { BrainAdapter } from "../src/brain.js";
import { PROFILES } from "./profiles.js";

/** 측정 시험이 쓰는 두뇌와 모델 배정 */
export const P = PROFILES.claude;
export const newAdapter = (): BrainAdapter => new ClaudeAdapter();
