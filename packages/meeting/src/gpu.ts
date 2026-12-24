import { fork, type ChildProcess } from "node:child_process";
import { constants, setPriority } from "node:os";
import { cleanSpoken, type SpokenText, type Transcriber } from "./transcribe.js";

interface Reply { ready?: boolean; why?: string; device?: string; passMs?: number; id?: number; said?: SpokenText[]; error?: string }
interface Running { child: ChildProcess; ready: Promise<boolean>; waiting: Map<number, { ok: (s: SpokenText[]) => void; no: (e: Error) => void }> }

/** 이보다 느린 GPU(오래된 내장 그래픽 등)는 쓰지 않는다 */
const TOO_SLOW_MS = 3000;
const START_MS = 180_000;
/** 설치 직후 첫 준비는 수십 초 걸릴 수 있다. 이만큼만 기다리고, 준비되는 동안은 CPU 로 받아쓴다 */
const WAIT_MS = 4000;

/**
 * GPU 로 받아쓴다. 모델을 올려 둔 프로세스 하나를 계속 쓴다.
 * GPU 가 없거나 프로세스가 죽으면 fallback(CPU)으로 받아써서 회의 글이 빠지지 않는다.
 */
export class GpuTranscriber implements Transcriber {
  private cur: Running | null = null;
  private n = 0;
  private crashes = 0;
  private off = false;
  private closed = false;
  private idle: NodeJS.Timeout | null = null;
  /** 쓰고 있는 장치 이름. CPU 로 받아쓰면 null */
  device: string | null = null;

  constructor(private readonly o: { worker: string; dir: () => string; model: string; vad: string; fallback: Transcriber; idleMs?: number; waitMs?: number }) {}

  /** 미리 켜 둔다. GPU 로 받아쓸 수 있으면 true */
  prepare(): Promise<boolean> {
    if (this.closed || this.off) return Promise.resolve(false);
    this.touch();
    return (this.cur ??= this.start()).ready;
  }

  async transcribe(pcm: Buffer, signal?: AbortSignal, opts?: { interim?: boolean; hint?: string }): Promise<SpokenText[]> {
    let timer: NodeJS.Timeout | undefined;
    const soon = await Promise.race([this.prepare(), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), this.o.waitMs ?? WAIT_MS); })]);
    clearTimeout(timer);
    if (soon) {
      signal?.throwIfAborted();
      const r = this.cur;
      if (r) {
        try {
          const said = await this.ask(r, pcm, signal, opts?.hint);
          this.crashes = 0;
          return cleanSpoken(said);
        } catch (e) { if (signal?.aborted) throw e; }
      }
    }
    return this.o.fallback.transcribe(pcm, signal, opts);
  }

  close(): void {
    this.closed = true;
    this.stop();
  }

  // ── 안쪽 ──
  private start(): Running {
    const child = fork(this.o.worker, [this.o.dir(), this.o.model, this.o.vad], { serialization: "advanced", execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] } as Parameters<typeof fork>[2]);
    const waiting: Running["waiting"] = new Map();
    const run: Running = {
      child, waiting,
      ready: new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { this.off = true; child.kill(); resolve(false); }, START_MS);
        const gone = () => {
          clearTimeout(timer);
          if (this.cur === run) { this.cur = null; this.device = null; if (++this.crashes >= 3) this.off = true; }
          for (const w of waiting.values()) w.no(new Error("받아쓰기 프로세스가 멈췄다"));
          waiting.clear();
          resolve(false);
        };
        child.on("error", gone);
        child.on("exit", gone);
        child.on("message", (raw) => {
          const m = raw as Reply;
          if (m.ready !== undefined) {
            clearTimeout(timer);
            const good = m.ready && (m.passMs ?? 0) < TOO_SLOW_MS;
            if (good) {
              this.device = m.device ?? "GPU";
              // 다른 프로그램이 CPU 를 다 쓰면 받아쓰기가 11배까지 느려졌다. 실제 계산은 GPU 가 하므로 CPU 는 잠깐씩만 쓴다
              try { if (child.pid) setPriority(child.pid, constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* 못 바꿔도 돌아간다 */ }
            }
            else { this.off = true; child.kill(); }
            resolve(good);
            return;
          }
          const w = waiting.get(m.id as number);
          waiting.delete(m.id as number);
          if (m.said) w?.ok(m.said);
          else w?.no(new Error(m.error));
        });
      }),
    };
    return run;
  }
  private ask(r: Running, pcm: Buffer, signal?: AbortSignal, hint?: string): Promise<SpokenText[]> {
    const id = ++this.n;
    return new Promise<SpokenText[]>((ok, no) => {
      const abort = () => { r.waiting.delete(id); no(new Error("그만두었다")); };
      const end = () => signal?.removeEventListener("abort", abort);
      signal?.addEventListener("abort", abort, { once: true });
      r.waiting.set(id, { ok: (s) => { end(); ok(s); }, no: (e) => { end(); no(e); } });
      r.child.send({ id, pcm: new Uint8Array(pcm), hint }, (e) => { if (e) { r.waiting.delete(id); end(); no(e); } });
    });
  }
  /** 한동안 쓰지 않으면 꺼서 그래픽 메모리를 돌려준다 */
  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), this.o.idleMs ?? 10 * 60_000);
    this.idle.unref();
  }
  private stop(): void {
    if (this.idle) clearTimeout(this.idle);
    const r = this.cur;
    this.cur = null;
    this.device = null;
    r?.child.kill();
  }
}
