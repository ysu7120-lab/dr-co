import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { constants, cpus, setPriority } from "node:os";
import { basename, dirname, join } from "node:path";
import { BYTES_PER_SEC, wavHeader } from "./pcm.js";

/** 받아쓴 한 마디. 시각은 넘긴 소리의 처음부터 센 ms */
export interface SpokenText {
  t0: number;
  t1: number;
  text: string;
}

/** PCM 을 글로 바꾸는 쪽. 제품에서는 이 PC 안의 whisper.cpp, 시험에서는 가짜가 들어온다. */
export interface Transcriber {
  /**
   * interim: 곧 바뀔 임시 글(지금은 확정할 때와 같은 방법으로 받아써서, 말이 더 없으면 그대로 확정에 쓴다)
   * hint: 참석자 이름과 단어장(hintText 로 만든 글). 모델이 고유명사를 그 표기로 적게 한다
   */
  transcribe(pcm: Buffer, signal?: AbortSignal, opts?: { interim?: boolean; hint?: string }): Promise<SpokenText[]>;
}

/** 쉼표·줄바꿈으로 적은 이름과 용어를 낱개로 */
export function names(text: string): string[] {
  return [...new Set(text.split(/[,\n;]+/).map((x) => x.replace(/[<>\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim()).filter((x) => x && x.length <= 40))];
}

/** 모델은 안내 글의 뒤쪽 200여 토큰만 읽는다. 재 보니 400자를 넘으면 앞의 낱말이 버려졌다 */
const HINT_CHARS = 220;
/** 앞에 있을수록 중요하다. 넘치면 뒤의 것을 빼고, 중요한 것이 잘리지 않게 끝에 둔다 */
export function hintText(terms: string[]): string {
  const picked: string[] = [];
  let n = 0;
  for (const t of new Set(terms)) {
    if (n + t.length + 2 > HINT_CHARS) continue;
    picked.push(t);
    n += t.length + 2;
  }
  return picked.length ? `회의 용어: ${picked.reverse().join(", ")}.` : "";
}

/**
 * 짧은 조각은 모델이 30초 전체를 듣지 않게 줄여 준다(-ac, 1 = 0.02초). CPU 에서 처리 시간이 소리 길이에 맞춰 줄어든다.
 * 512(약 10초) 아래로 줄이면 엉뚱한 글을 내는 것을 재 보고 확인해 그 아래로는 내리지 않는다. 0 이면 전체.
 */
export function audioContext(pcmBytes: number): number {
  const ac = Math.max(512, Math.ceil((pcmBytes / BYTES_PER_SEC) * 50) + 64);
  return ac < 1500 ? ac : 0;
}

/** 조용한 소리에서 모델이 지어내는 것으로 알려진 자막 문구. 한 마디 전체가 이 문구일 때만 버린다. */
const MADE_UP = [/^(시청해\s?주셔서\s?)?감사합니다[.!]?\s*구독.*$/, /^시청해\s?주셔서\s?감사합니다[.!]?$/, /^구독과\s?좋아요.*$/, /^다음\s?영상에서\s?만나요[.!]?$/, /^(한글\s?)?자막\s?(제공|by).*$/i, /^MBC\s?뉴스.*$/i, /^[[(（].*[\])）]$/];
export function isHallucination(text: string): boolean {
  const t = text.trim();
  return !/[\p{L}\p{N}]/u.test(t) || MADE_UP.some((r) => r.test(t));
}

const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** 한 조각 안에서 같은 문장을 되풀이해 적는 오류: 그 시간에 두 번 할 수 없는 말이면(글자당 0.12초 미만) 한 번만 남긴다 */
function once(text: string, ms: number): string {
  if (ms >= flat(text).length * 120) return text;
  const parts = text.split(/(?<=[.?!])\s+/);
  return parts.filter((p, i) => i === 0 || flat(p).length < 4 || flat(p) !== flat(parts[i - 1] as string)).join(" ");
}

export function parseWhisperJson(raw: string): SpokenText[] {
  const d = JSON.parse(raw) as { transcription?: { offsets?: { from: number; to: number }; text?: string }[] };
  return cleanSpoken((d.transcription ?? []).flatMap((s) => (s.offsets ? [{ t0: s.offsets.from, t1: s.offsets.to, text: s.text ?? "" }] : [])));
}

/** 모델이 지어내거나 되풀이한 말을 거른다 */
export function cleanSpoken(raw: SpokenText[]): SpokenText[] {
  const out: SpokenText[] = [];
  for (const s of raw) {
    let text = s.text.replace(/\s+/g, " ").trim();
    if (isHallucination(text)) continue;
    text = once(text, s.t1 - s.t0);
    const prev = out[out.length - 1];
    if (prev && prev.text === text && s.t0 - prev.t1 < 1000) { prev.t1 = s.t1; continue; } // 같은 말이 되풀이되는 오류
    // 조각 끝에 앞의 말을 한 번 더 붙이는 오류: 그 짧은 시간에 할 수 없는 말이면서 바로 앞 말에 들어 있으면 버린다
    const f = flat(text);
    if (prev && f.length >= 6 && s.t1 - s.t0 < f.length * 40 && flat(prev.text).includes(f)) continue;
    out.push({ t0: s.t0, t1: s.t1, text });
  }
  return out;
}

/** GPU 가 없는 PC 에서 쓰는 whisper.cpp(CPU). 소리는 밖으로 나가지 않는다. */
export class WhisperCli implements Transcriber {
  /** model 과 vad 는 같은 폴더에 있어야 한다 */
  constructor(private readonly o: { exe: () => string; model: () => string; vad: () => string; language?: string; threads?: number }) {}

  async transcribe(pcm: Buffer, signal?: AbortSignal, opts?: { interim?: boolean; hint?: string }): Promise<SpokenText[]> {
    // whisper-cli 는 인자에 한글 경로가 있으면 죽는다(사용자 이름이 한글인 PC). 도구 폴더에서 돌리고 영문 상대 경로만 넘긴다.
    const cwd = dirname(this.o.model());
    const name = `drco-meeting-${randomUUID()}`;
    const base = join(cwd, name);
    const wav = `${base}.wav`;
    try {
      writeFileSync(wav, Buffer.concat([wavHeader(pcm.length), pcm]));
      const threads = this.o.threads ?? Math.max(2, Math.min(8, Math.floor(cpus().length / 2)));
      const args = ["-m", basename(this.o.model()), "-l", this.o.language ?? "ko", "-t", String(threads), "-f", `${name}.wav`, "--vad", "-vm", basename(this.o.vad()), "-oj", "-of", name, "-np"];
      if (opts?.hint) args.push("--prompt", opts.hint); // 인자의 한글 글은 괜찮다(깨지는 것은 한글 "경로")
      const ac = audioContext(pcm.length);
      if (ac) args.push("-ac", String(ac));
      await new Promise<void>((resolve, reject) => {
        const p = spawn(this.o.exe(), args, { cwd, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], signal });
        // 회의 프로그램이 버벅이지 않게 낮은 우선순위로 돌린다
        try { if (p.pid) setPriority(p.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 우선순위를 못 바꿔도 돌아간다 */ }
        let err = "";
        p.stderr.on("data", (d: Buffer) => { err = (err + d.toString("utf8")).slice(-600); });
        p.on("error", reject);
        p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`받아쓰기 실패(${c}): ${err.trim().split("\n").pop() ?? ""}`))));
      });
      // 말소리가 하나도 없으면 결과 파일이 없을 수 있다
      return existsSync(`${base}.json`) ? parseWhisperJson(readFileSync(`${base}.json`, "utf8")) : [];
    } finally {
      for (const f of [wav, `${base}.json`]) { try { unlinkSync(f); } catch { /* 없으면 그만 */ } }
    }
  }
}
