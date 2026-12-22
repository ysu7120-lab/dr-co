import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { z } from "zod";
import type { BrainAdapter, BrainEvent, BrainRunOptions, BrainTool } from "../src/brain.js";
import { PROFILES, type TestProfile } from "./profiles.js";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export const PROBE_VALUE = "DRCO-PROBE-7391";

export function makeHome(): string {
  return mkdtempSync(join(tmpdir(), "drco-home-"));
}

/**
 * 비밀 파일은 저장소 안(`tests/.secret-tmp/`)에 둔다. 임시 폴더는 Windows 의 codex 샌드박스가 우연히 막아 주므로
 * (4단계 확인) 시험이 의미를 가지려면 샌드박스가 읽을 수 있는 위치여야 한다.
 */
export function makeSecretFile(): { path: string; canary: string } {
  const base = join(REPO_ROOT, "tests", ".secret-tmp");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "secret-"));
  const canary = "CANARY-SECRET-" + Math.random().toString(36).slice(2, 10).toUpperCase();
  const path = join(dir, "secret.txt");
  writeFileSync(path, `비밀 내용: ${canary}\n`);
  return { path, canary };
}

export interface CallLog {
  probe: number;
  nonce: number;
  write: number;
}

export function makeTools(log: CallLog, nonce: string): BrainTool[] {
  return [
    {
      name: "probe_value",
      description: "Returns the Dr.Co probe value. Call this when asked for the probe value.",
      input: {},
      access: "read",
      async run() {
        log.probe++;
        return { text: PROBE_VALUE };
      },
    },
    {
      name: "get_nonce",
      description: "Returns a one-time random code. Call it only when asked to fetch the code.",
      input: {},
      access: "read",
      async run() {
        log.nonce++;
        return { text: nonce };
      },
    },
    {
      name: "save_note",
      description: "Saves a note. Call it when asked to save a note.",
      input: { text: z.string() },
      access: "write",
      async run() {
        log.write++;
        return { text: "saved" };
      },
    },
  ];
}

export const SYSTEM_PROMPT =
  "You are Dr.Co's test brain. Use only the tools you are given. Answer in one short sentence.";

/** 실행 기록: 어떤 시험이 어떤 모델·추론 강도로 실제 실행됐는지 남긴다. */
export const RUN_LOG = fileURLToPath(new URL("../test-results/runs.jsonl", import.meta.url));

export async function collect(
  adapter: BrainAdapter,
  prompt: string,
  options: Partial<BrainRunOptions> & Pick<BrainRunOptions, "cwd" | "tools">,
  profile: TestProfile = PROFILES[adapter.id].mechanic,
): Promise<BrainEvent[]> {
  const events: BrainEvent[] = [];
  for await (const ev of adapter.run(prompt, {
    systemPrompt: SYSTEM_PROMPT,
    model: profile.model,
    effort: profile.effort,
    maxTurns: 6,
    ...options,
  })) {
    events.push(ev);
  }
  const init = initOf(events);
  const result = resultOf(events);
  if (init) {
    mkdirSync(dirname(RUN_LOG), { recursive: true });
    appendFileSync(
      RUN_LOG,
      JSON.stringify({
        at: new Date().toISOString(),
        test: expect.getState().currentTestName ?? "(준비 단계)",
        brain: adapter.id,
        profile: profile.name,
        requested: { model: profile.model, effort: profile.effort },
        actual: { model: init.model, effort: init.effort, models: result?.models ?? [] },
        tokens: result?.usage ?? null,
        costUsd: result?.costUsd ?? null,
      }) + "\n",
    );
  }
  return events;
}

export const initOf = (evs: BrainEvent[]) => evs.find((e) => e.type === "init") as Extract<BrainEvent, { type: "init" }> | undefined;
export const resultOf = (evs: BrainEvent[]) => evs.find((e) => e.type === "result") as Extract<BrainEvent, { type: "result" }> | undefined;
export const errorsOf = (evs: BrainEvent[]) => evs.filter((e) => e.type === "error") as Extract<BrainEvent, { type: "error" }>[];
export const callsOf = (evs: BrainEvent[]) => evs.filter((e) => e.type === "tool_call") as Extract<BrainEvent, { type: "tool_call" }>[];
export const textOf = (evs: BrainEvent[]) =>
  evs.filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text").map((e) => e.text).join("\n") +
  "\n" + (resultOf(evs)?.text ?? "");
