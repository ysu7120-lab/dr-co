import { watch, type FSWatcher } from "node:fs";
import { sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { indexAll, type RunSummary } from "@drco/map";
import type { GrantStore } from "@drco/workspace";
import { refreshSummaries, type RefreshResult, type Trigger } from "./refresh.js";
import type { Summarizer } from "./summarizer.js";

/**
 * 연속 저장 묶기. 변경 신호가 오면 조용한 시간(quietMs)이 지나서야 한 번 알린다.
 * 계속 저장이 이어지면 maxWaitMs 가 지났을 때 한 번 알려 준다(영영 안 읽는 일을 막는다).
 */
export class Coalescer {
  private timer: NodeJS.Timeout | null = null;
  private firstAt = 0;
  private paths = new Set<string>();
  signals = 0;
  fires = 0;

  constructor(private readonly quietMs: number, private readonly maxWaitMs: number, private readonly fire: (paths: string[]) => void) {}

  push(path: string): void {
    this.signals++;
    this.paths.add(path);
    const now = Date.now();
    if (this.timer === null) this.firstAt = now;
    else clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.quietMs, this.firstAt + this.maxWaitMs - now));
    this.timer = setTimeout(() => this.flush(), wait);
  }

  get pending(): boolean {
    return this.timer !== null;
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.paths.size === 0) return;
    const p = [...this.paths];
    this.paths.clear();
    this.fires++;
    this.fire(p);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.paths.clear();
  }
}

export interface UpkeepOptions {
  db: DatabaseSync;
  grants: GrantStore;
  /** 없으면 색인과 변경 감지만 하고 AI 요약은 하지 않는다 */
  summarizer?: Summarizer;
  quietMs?: number;
  maxWaitMs?: number;
  /** 한 번의 실행에서 AI 를 부를 수 있는 최대 횟수 */
  maxCallsPerRun?: number;
  onCycle?: (r: CycleResult) => void;
}

const EMPTY_REFRESH = (): RefreshResult => ({
  fileHits: 0, fileCalls: 0, projectHits: 0, projectCalls: 0, deferred: 0, failed: 0, projectsWaiting: 0, calls: 0,
  inputTokens: 0, outputTokens: 0, pending: { files: 0, projects: 0, inputChars: 0 },
});

export interface CycleResult {
  trigger: Trigger;
  index: RunSummary[];
  refresh: RefreshResult;
}

/**
 * 색인 → 요약 갱신을 이어 돌리고, 허락된 폴더의 파일 변화를 지켜본다.
 * 한 번에 한 사이클만 돈다. 도는 중에 변화가 오면 끝난 뒤 한 번 더 돈다.
 */
export class Upkeep {
  private watchers: FSWatcher[] = [];
  private readonly coalescer: Coalescer;
  private running: Promise<CycleResult> | null = null;
  private again = false;
  private stopped = false;
  readonly cycles: CycleResult[] = [];
  /** 이벤트 처리 중 난 오류 */
  readonly errors: string[] = [];

  constructor(private readonly opts: UpkeepOptions) {
    this.coalescer = new Coalescer(opts.quietMs ?? 2000, opts.maxWaitMs ?? 30_000, () => void this.trigger("watch"));
  }

  get signalsSeen(): number {
    return this.coalescer.signals;
  }

  /** 시작할 때의 사이클. 꺼져 있는 동안 바뀐 것은 이 색인이 크기·수정 시각으로 찾는다. */
  startupScan(opts: { deep?: boolean } = {}): Promise<CycleResult> {
    return this.cycle("startup", opts.deep === true);
  }

  runNow(): Promise<CycleResult> {
    return this.cycle("manual", false);
  }

  start(): void {
    this.stopped = false;
    const rules = this.opts.grants.excludes();
    for (const g of this.opts.grants.list()) {
      try {
        const w = watch(g.path, { recursive: true, persistent: false }, (_ev, name) => {
          if (!name) return;
          const rel = String(name);
          const segs = rel.split(sep).filter(Boolean);
          if (rules.isExcludedPath(segs)) return;
          this.coalescer.push(rel);
        });
        w.on("error", (e) => this.errors.push(String(e.message)));
        this.watchers.push(w);
      } catch (e) {
        this.errors.push(`감시 시작 실패(${g.name}): ${(e as Error).message}`);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    this.coalescer.dispose();
  }

  /** 대기 중이거나 도는 사이클이 모두 끝날 때까지 기다린다(시험·종료용) */
  async idle(): Promise<void> {
    for (;;) {
      if (this.coalescer.pending) this.coalescer.flush();
      if (!this.running) return;
      await this.running.catch(() => undefined);
    }
  }

  private async trigger(t: Trigger): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    await this.cycle(t, false).catch((e) => this.errors.push(String((e as Error).message)));
  }

  private cycle(trigger: Trigger, deep: boolean): Promise<CycleResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const p = (async () => {
      const index = await indexAll({ grants: this.opts.grants, db: this.opts.db, deep });
      const refresh = this.opts.summarizer
        ? await refreshSummaries(this.opts.db, { summarizer: this.opts.summarizer, trigger, maxCalls: this.opts.maxCallsPerRun })
        : EMPTY_REFRESH();
      const r: CycleResult = { trigger, index, refresh };
      this.cycles.push(r);
      this.opts.onCycle?.(r);
      return r;
    })();
    this.running = p;
    const done = () => {
      this.running = null;
      if (this.again && !this.stopped) {
        this.again = false;
        void this.cycle("watch", false).catch((e) => this.errors.push(String((e as Error).message)));
      }
    };
    p.then(done, done);
    return p;
  }
}
