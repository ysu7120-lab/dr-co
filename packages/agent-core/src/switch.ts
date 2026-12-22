import type { BrainAdapter, BrainEvent, BrainId, BrainRunOptions, LimitsSnapshot, LoginHandle, LoginState } from "./brain.js";

const ID_PREFIX = /^(claude|gpt|gemini):/;

/**
 * 두뇌를 실행 중에 바꿔 끼우는 어댑터. 앱의 나머지 코드는 이 하나만 알고, 어느 두뇌가 쓰이는지는 모른다.
 * - 세션 번호는 두뇌 이름을 앞에 붙여 낸다("gpt:…"). 다른 두뇌의 세션은 이어 갈 수 없으므로,
 *   두뇌를 바꾼 뒤 옛 대화를 이으면 이어 가지 않고 새 세션으로 시작한다(대화 기록은 Dr.Co 쪽에 남아 있다).
 * - 이름이 없는 옛 세션 번호는 Claude 의 것으로 본다(16단계 이전에 저장된 대화).
 */
export class SwitchableAdapter implements BrainAdapter {
  constructor(
    private readonly adapters: Partial<Record<BrainId, BrainAdapter>>,
    private current: BrainId,
  ) {
    if (!adapters[current]) throw new Error(`두뇌 어댑터가 없다: ${current}`);
  }

  get id(): BrainId {
    return this.current;
  }
  get inertTools(): readonly string[] {
    return this.cur.inertTools;
  }
  private get cur(): BrainAdapter {
    return this.adapters[this.current] as BrainAdapter;
  }

  available(): BrainId[] {
    return (Object.keys(this.adapters) as BrainId[]).filter((k) => this.adapters[k]);
  }
  use(id: BrainId): void {
    if (!this.adapters[id]) throw new Error(`두뇌 어댑터가 없다: ${id}`);
    this.current = id;
  }

  checkLogin(extraEnv?: Record<string, string>): Promise<LoginState> {
    return this.cur.checkLogin(extraEnv);
  }
  async readLimits(extraEnv?: Record<string, string>): Promise<LimitsSnapshot | null> {
    return (await this.cur.readLimits?.(extraEnv)) ?? null;
  }
  startLogin(extraEnv?: Record<string, string>): Promise<LoginHandle> {
    if (!this.cur.startLogin) return Promise.reject(new Error("이 두뇌는 로그인 위임을 지원하지 않는다"));
    return this.cur.startLogin(extraEnv);
  }

  async *run(prompt: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    const id = this.current;
    let resume = o.resume;
    if (resume) {
      const owner = ID_PREFIX.exec(resume)?.[1] ?? "claude";
      resume = owner === id ? resume.replace(ID_PREFIX, "") : undefined;
    }
    const { resume: _drop, ...rest } = o;
    void _drop;
    for await (const ev of this.cur.run(prompt, { ...rest, ...(resume ? { resume } : {}) })) {
      yield ev.type === "init" || ev.type === "result" ? { ...ev, sessionId: `${id}:${ev.sessionId}` } : ev;
    }
  }
}
