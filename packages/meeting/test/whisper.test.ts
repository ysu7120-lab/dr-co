import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BYTES_PER_SEC, rms, hintText, MeetingService, WHISPER_FILES, GpuTranscriber, WhisperCli, checkMinutes, whisperPaths, whisperReady } from "../src/index.js";

/** 받아쓰기 도구(약 583MB)는 저장소에 없다: tests/.whisper 에 받아 둔 경우에만 돈다 */
const SRC = fileURLToPath(new URL("../../../tests/.whisper/", import.meta.url));
const WORKER = fileURLToPath(new URL("../src/worker.mjs", import.meta.url));
const ready = [WHISPER_FILES.tool.name, WHISPER_FILES.model.name, WHISPER_FILES.vad.name, "voice.wav"].every((n) => existsSync(join(SRC, n)));

describe.skipIf(!ready)("실제 받아쓰기 도구", () => {
  it.each(["CPU", "GPU"])("사용자 이름이 한글인 경로에서도 받아쓴다(%s)", async (kind) => {
    const dir = join(mkdtempSync(join(tmpdir(), "drco-w-")), "홍길동 PC");
    mkdirSync(dir, { recursive: true });
    for (const f of [WHISPER_FILES.model, WHISPER_FILES.vad]) linkSync(join(SRC, f.name), join(dir, f.name)); // 큰 모델은 복사하지 않는다
    mkdirSync(join(dir, "bin")); // cpSync(recursive) 는 한글 경로에서 Node 를 죽인다
    for (const n of readdirSync(join(SRC, "bin"))) copyFileSync(join(SRC, "bin", n), join(dir, "bin", n));
    const p = whisperPaths(dir);
    expect(whisperReady(p)).toBe(true);
    const cpu = new WhisperCli({ exe: () => p.exe, model: () => p.model, vad: () => p.vad });
    const gpu = new GpuTranscriber({ worker: WORKER, dir: () => dir, model: WHISPER_FILES.model.name, vad: WHISPER_FILES.vad.name, fallback: cpu });
    if (kind === "GPU" && !(await gpu.prepare())) return gpu.close(); // GPU 가 없는 PC
    const w = kind === "GPU" ? gpu : cpu;
    const said = await w.transcribe(readFileSync(join(SRC, "voice.wav")).subarray(44, 44 + BYTES_PER_SEC * 20));
    expect(said.map((s) => s.text).join("").replace(/\s/g, "")).toContain("환불기능출시회의");
    expect(await w.transcribe(Buffer.alloc(BYTES_PER_SEC * 3))).toEqual([]);
    const keys = Buffer.alloc(BYTES_PER_SEC * 3); // 키보드 치는 소리
    for (let k = 0; k < 9; k++) for (let i = 0; i < 800; i++) keys.writeInt16LE(Math.round((Math.random() * 2 - 1) * 13000 * Math.exp(-i / 150)), (k * 5000 + i) * 2);
    expect(await w.transcribe(keys)).toEqual([]);
    if (kind === "GPU") expect(gpu.device).not.toBeNull(); // 도중에 CPU 로 넘어가지 않았다
    expect(readdirSync(dir).filter((n) => n.startsWith("drco-meeting-"))).toEqual([]); // 임시 소리 파일이 남지 않는다
    gpu.close();
  }, 60_000);
});

describe.skipIf(!ready)("단어장을 실제 모델에 주기", () => {
  it.each(["CPU", "GPU"])("주면 처음 듣는 이름을 그 표기로 더 많이 적는다(%s)", async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "drco-words-"));
    writeFileSync(join(dir, "s.txt"), "이번 주에는 온누리페이 정산 모듈을 손보기로 했습니다.\n그라파나 대시보드에 결제 지연 지표를 추가해 주세요.\n파이프라인은 깃랩 러너에서 아르고시디로 바꿉니다.\n");
    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fileURLToPath(new URL("../../../tests/meeting/make-voice.ps1", import.meta.url)), "-Script", join(dir, "s.txt"), "-Out", join(dir, "s.wav")]);
    const wav = readFileSync(join(dir, "s.wav"));
    const pcm = wav.subarray(wav.indexOf("data") + 8);
    const p = whisperPaths(SRC);
    const cpu = new WhisperCli({ exe: () => p.exe, model: () => p.model, vad: () => p.vad });
    const gpu = new GpuTranscriber({ worker: WORKER, dir: () => p.dir, model: WHISPER_FILES.model.name, vad: WHISPER_FILES.vad.name, fallback: cpu });
    if (kind === "GPU" && !(await gpu.prepare())) return gpu.close();
    const w = kind === "GPU" ? gpu : cpu;
    const words = ["온누리페이", "그라파나", "깃랩", "아르고시디"];
    const count = async (hint?: string) => { const t = (await w.transcribe(pcm, undefined, hint ? { hint } : undefined)).map((s) => s.text).join("").replace(/\s/g, ""); return words.filter((x) => t.includes(x)).length; };
    const before = await count();
    const after = await count(hintText(words));
    process.stdout.write(`[단어장 ${kind}] 맞은 이름 ${before} → ${after} / ${words.length}\n`);
    expect(after).toBeGreaterThanOrEqual(before);
    if (kind === "GPU") expect(after).toBe(words.length);
    // 안내 글을 줘도 조용한 소리와 키보드 소리에서는 용어를 지어내지 않는다(말소리 판별이 먼저 거른다)
    const keys = Buffer.alloc(BYTES_PER_SEC * 3);
    for (let k = 0; k < 9; k++) for (let i = 0; i < 800; i++) keys.writeInt16LE(Math.round((Math.random() * 2 - 1) * 13000 * Math.exp(-i / 150)), (k * 5000 + i) * 2);
    for (const quiet of [Buffer.alloc(BYTES_PER_SEC * 3), keys]) expect(await w.transcribe(quiet, undefined, { hint: hintText(words) })).toEqual([]);
    if (kind === "GPU") expect(gpu.device).not.toBeNull();
    gpu.close();
  }, 90_000);
});

const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** 글자 오류율: 고쳐야 하는 글자 수 ÷ 정답 글자 수 */
function cer(ref: string, got: string): number {
  const a = flat(ref);
  const b = flat(got);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]! / a.length;
}

const mid = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? 0;
/** 확정한 조각(끝 바이트 cut)에서 마지막으로 말소리가 난 때(ms) */
function spokenEnd(pcm: Buffer, fromMs: number, cut: number): number {
  const f = BYTES_PER_SEC / 10;
  for (let i = Math.min(cut, pcm.length - f); i > (fromMs / 1000) * BYTES_PER_SEC; i -= f) if (rms(pcm, i, i + f) > 0.01) return ((i + f) / BYTES_PER_SEC) * 1000;
  return (cut / BYTES_PER_SEC) * 1000;
}

describe.skipIf(!ready)("실제 받아쓰기 도구로 실시간 흉내(음성을 실제 속도로 넣는다)", () => {
  it("말이 끝나면 곧바로(GPU 1.2초, CPU 8초 안) 글이 나오고, 짧게 잘라 받아써도 통째로 받아쓴 것보다 나빠지지 않는다", { timeout: 600_000 }, async () => {
    const cpu = new WhisperCli({ exe: () => join(SRC, "bin", "whisper-cli.exe"), model: () => join(SRC, WHISPER_FILES.model.name), vad: () => join(SRC, WHISPER_FILES.vad.name) });
    const w = new GpuTranscriber({ worker: WORKER, dir: () => SRC, model: WHISPER_FILES.model.name, vad: WHISPER_FILES.vad.name, fallback: cpu });
    const t = Date.now();
    const gpu = await w.prepare();
    process.stdout.write(`[준비] ${gpu ? w.device : "CPU"} ${Date.now() - t}ms\n`);
    const raw = readFileSync(join(SRC, "voice.wav"));
    const pcm = raw.subarray(raw.indexOf("data") + 8);
    // 대본의 수를 받아쓰기가 적는 모양(숫자)으로 바꾼 정답
    let ref = readFileSync(join(SRC, "..", "meeting", "script.txt"), "utf8");
    for (const [a, b] of [["십이월", "12월"], ["삼십일", "30일"], ["일월", "1월"], ["십이일", "12일"], ["칠일", "7일"], ["오일", "5일"], ["열 시", "10시"]]) ref = ref.replaceAll(a!, b!);
    const whole = (await w.transcribe(pcm)).map((x) => x.text).join(" ");

    let t0 = 0;
    let first = 0;
    let firstFinal = 0;
    let seen = 0;
    const lag: number[] = [];
    const tmp = () => mkdtempSync(join(tmpdir(), "drco-st-"));
    const s = new MeetingService({
      dir: tmp(), outDir: tmp(), transcriber: w,
      writer: { write: async (x) => checkMinutes({ title: "t", summary: [], topics: [], decisions: [], todos: [], open: [] }, x) },
      onChange: (m) => {
        if (!first && (s.interim(m).length || m.segments.length)) first = Date.now() - t0;
        // 새 줄이 확정될 때마다, 그 말의 소리가 끝난 때부터 화면에 확정으로 보일 때까지의 시간
        for (; seen < m.segments.length; seen++) lag.push(Date.now() - t0 - spokenEnd(pcm, m.segments[seen]!.t0, m.tracks.mic!.cursor));
        if (!firstFinal && m.segments.length) firstFinal = Date.now() - t0;
      },
    });
    const m = s.start("");
    t0 = Date.now();
    const step = BYTES_PER_SEC / 10;
    for (let i = 0; i * step < pcm.length; i++) {
      await new Promise((r) => setTimeout(r, Math.max(0, t0 + (i + 1) * 100 - Date.now())));
      s.append(m.id, "mic", Buffer.from(pcm.subarray(i * step, (i + 1) * step)));
    }
    const stopped = Date.now();
    s.stop(m.id);
    await s.settled(m.id);
    const got = m.segments.map((x) => x.text).join(" ");
    const rate = { stream: cer(ref, got), whole: cer(ref, whole) };
    process.stdout.write(`[실시간 흉내] 음성 ${(pcm.length / BYTES_PER_SEC).toFixed(1)}초, 첫 글 ${first}ms, 첫 확정 ${firstFinal}ms, 말끝→확정 중간값 ${mid(lag)}ms·최대 ${Math.max(...lag)}ms(${lag.length}줄), 끝낸 뒤 받아쓰기 마무리 ${Date.now() - stopped}ms(녹음 ${stopped - t0}ms), 글자 오류율 ${(rate.stream * 100).toFixed(1)}% (통째 ${(rate.whole * 100).toFixed(1)}%)\n`);
    expect([m.state, m.error]).toEqual(["done", null]);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(gpu ? 3000 : 8000);
    if (gpu) expect(mid(lag)).toBeLessThan(1200);
    w.close();
    expect(rate.stream).toBeLessThanOrEqual(rate.whole + 0.03);
  });
});
