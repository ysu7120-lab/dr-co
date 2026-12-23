import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LAUNCH } from "./launch.js";

/**
 * 30분 회의를 실제 속도로 돌린다(약 32분, 실제 Claude 1회). DRCO_TEST_LONG=1 일 때만.
 * 음성 만들기: tests/meeting/make-long-script.py → make-voice.ps1 → tests/.whisper/long.wav
 * DRCO_LONG_SECONDS 를 주면 앞부분만 돌려 시험 장치를 확인한다(채점하지 않는다).
 */
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const W = join(REPO, "tests", ".whisper");
const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function cer(ref: string, got: string): number {
  const a = flat(ref), b = flat(got);
  let prev = Uint32Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Uint32Array(b.length + 1);
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]! / a.length;
}

it.skipIf(!process.env.DRCO_TEST_LONG || !existsSync(join(W, "long.wav")))("30분 회의: 받아쓰기가 밀리지 않고, 메모리가 계속 늘지 않으며, 요약에 결정과 할 일이 남는다", { timeout: 45 * 60_000 }, async () => {
  const cut = Number(process.env.DRCO_LONG_SECONDS) || 0;
  const sec = cut || Math.ceil(statSync(join(W, "long.wav")).size / 32000 / 10) * 10 + 10;
  const parent = join(REPO, "tests", ".desktop-tmp");
  mkdirSync(parent, { recursive: true });
  const dir = realpathSync.native(mkdtempSync(join(parent, "long-")));
  const out = join(dir, "out.json");
  await new Promise<void>((resolve) => {
    const p = spawn(LAUNCH[0], LAUNCH[1], { stdio: "ignore", env: { ...process.env, ...(process.env.DRCO_APP_EXE ? {} : { DRCO_WHISPER_DIR: W }), DRCO_USER_DATA: join(dir, "userData"), DRCO_SELFTEST: "longmeeting", DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: join(dir, "shots"), DRCO_SELFTEST_VOICE: join(W, "long.wav"), DRCO_SELFTEST_SECONDS: String(sec) } });
    const timer = setTimeout(() => p.kill(), (sec + 700) * 1000);
    p.on("exit", () => { clearTimeout(timer); resolve(); });
  });
  const r = JSON.parse(readFileSync(out, "utf8"));
  expect(r.error).toBeUndefined();
  const { samples: s, meeting: m } = r;
  const max = (k: string) => Math.max(...s.map((x: any) => x[k]));
  const said = m.segments.map((x: any) => x.text).join(" ");
  const key = JSON.parse(readFileSync(join(W, "long.json"), "utf8")) as { topic: string; decision: string; owner: string; task: string; due: string; open: boolean }[];
  const has = (t: string, k: string) => flat(t).includes(flat(k));
  const score = {
    cer: cut ? null : +(cer(readFileSync(join(W, "long.txt"), "utf8"), said) * 100).toFixed(2),
    decisions: key.filter((k) => m.minutes?.decisions.some((d: any) => has(d.text, k.decision))).length,
    todos: key.filter((k) => m.minutes?.todos.some((t: any) => t.owner === k.owner && t.due === k.due)).length,
    topics: key.filter((k) => has(m.md ?? "", k.topic)).length,
    unsure: [...(m.minutes?.decisions ?? []), ...(m.minutes?.todos ?? [])].filter((x: any) => x.at === null).length,
    missing: key.filter((k) => !m.minutes?.todos.some((t: any) => t.owner === k.owner && t.due === k.due)).map((k) => k.owner),
  };
  const sum = { seconds: sec, behindMax: max("behind"), lostMax: max("lost"), uiMsMax: max("uiMs"), finishMs: r.finishMs, segments: m.segments.length, mem: s.filter((_: any, i: number) => i % Math.ceil(s.length / 8) === 0 || i === s.length - 1).map((x: any) => `${x.s}s ${x.mainMB}/${x.uiMB}MB`), score, console: r.console.slice(0, 5), dir };
  writeFileSync(join(dir, "summary.json"), JSON.stringify(sum, null, 1));
  // .desktop-tmp 는 다음 시험이 시작할 때 비워진다. 오래 걸린 결과는 따로 남긴다
  const keep = join(W, cut ? "long-last-cut" : "long-last");
  mkdirSync(keep, { recursive: true });
  for (const f of ["out.json", "summary.json"]) copyFileSync(join(dir, f), join(keep, f));
  process.stdout.write(`[긴 회의] ${JSON.stringify(sum, null, 1)}\n`);
  expect([m.state, m.error]).toEqual(["done", null]);
  expect(Math.abs(m.durationMs - m.wall)).toBeLessThan(4000);
  if (cut) return;
  expect(max("behind")).toBeLessThan(25); // 쉬지 않고 말할 때 한 번에 확정하는 12초의 두 배
  expect(score.cer).toBeLessThan(5);
  expect(score.decisions).toBeGreaterThanOrEqual(11);
  expect(score.todos).toBeGreaterThanOrEqual(11);
});
