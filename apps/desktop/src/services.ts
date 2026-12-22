import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AgyAdapter, ClaudeAdapter, CodexAdapter, SwitchableAdapter, isLimited, type BrainAdapter, type BrainId, type EffortLevel, type LimitsSnapshot, type LoginHandle, type LoginState } from "@drco/agent-core";
import { ChatEngine, ChatStore } from "@drco/assistant";
import { openMap } from "@drco/map";
import { Autonomy, BrainTriager, type DbStep, type Notifier, type Triager } from "@drco/autonomy";
import { Upkeep, type CycleResult } from "@drco/upkeep";
import { prepareBriefing } from "@drco/autonomy";
import { BridgeServer, EXTENSION_ORIGIN, ForegroundProbe, resolveScreenContext, type PageContext, type ScreenContext, type Foreground } from "@drco/screen";
import { ConnectorHub, WindowsCredentialVault, MemoryVault, createExtSystem, createExtTools, type TokenVault } from "@drco/connectors";
import { applyPacks, lensOf, loadPacks, loginGuidance, personaPrompt, recommend, runFirstBriefing, selectedPackIds, storedPlacements, type FirstBriefingResult, type Guidance, type Pack, type PackError, type Placement, type Recommendation } from "@drco/persona";
import { DelegationRunner, createWriteSystem, createWriteTools, type WriteSystem } from "@drco/writeops";
import { DbAnalyzer, DbRegistry, createDbTools, detectCandidates, type DbCandidate } from "@drco/dbconn";
import { BrainDoneVerifier, BrainExtractor, type DoneVerifier, type Extractor } from "@drco/workmodel";
import { AuditLog, GrantStore, localDate } from "@drco/workspace";

export interface ServiceOptions {
  /** 앱 데이터 폴더(허락·지도·대화·감사 기록이 모인다) */
  userData: string;
  adapter?: BrainAdapter;
  model?: string;
  effort?: EffortLevel;
  /** 시작할 때 색인을 돌릴지(시험에서 끈다) */
  autoIndex?: boolean;
  /** 이어 갈 수 없는 일회성 대화로 돌릴지(시험용) */
  ephemeral?: boolean;
  /** 자율 루프의 두뇌 부품. 없으면 Claude(선별 haiku low, 분석 sonnet medium)를 쓴다. */
  autonomy?: { triager?: Triager; extractor?: Extractor; verifier?: DoneVerifier; dailyBudgetTokens?: number };
  /** 직무 팩 폴더들(앞이 기본 팩, 뒤가 사용자 팩. 같은 id 는 뒤가 이긴다). 사용자 팩 폴더(userData/packs)는 자동으로 더한다. */
  packsDirs?: string[];
  /** 개발·시험용: 토큰을 메모리에만 둔다 / 자격 증명 이름의 접두사 */
  memoryVault?: boolean;
  vaultPrefix?: string;
  /** 시간 트리거 간격(ms). 기본 60초 */
  tickMs?: number;
}

export interface IndexState {
  running: boolean;
  lastFinishedAt: string | null;
  files: number;
  error: string | null;
}

/** 앱의 상태를 가진 서비스 묶음. Electron 에 의존하지 않아 화면 없이도 시험할 수 있다. */
/** 앱을 켠 뒤 유휴 작업을 시작하기까지 기다리는 시간 */
const START_GRACE_MS = 120_000;

export class Services {
  readonly grants: GrantStore;
  readonly map: DatabaseSync;
  readonly store: ChatStore;
  readonly audit: AuditLog;
  readonly engine: ChatEngine;
  readonly upkeep: Upkeep;
  readonly autonomy: Autonomy;
  readonly adapter: BrainAdapter;
  readonly dbs: DbRegistry;
  /** 쓰기: queue 는 AI·자율 루프에 주고, approver 는 화면(IPC)만 쓴다 */
  readonly writes: WriteSystem;
  readonly delegations: DelegationRunner;
  /** 외부 도구(Jira·GitHub·GitLab·Google Chat·Figma). 토큰은 Windows 자격 증명 관리자에만 있다 */
  readonly connectors: ConnectorHub;
  /** 화면 컨텍스트: 확장(네이티브 호스트)이 보낸 페이지를 받는 로컬 서버와 앞 창 도우미 */
  readonly bridge: BridgeServer;
  readonly foreground: ForegroundProbe;
  /** 사용자가 확장을 눌러 페이지가 도착했을 때 */
  onPage: ((p: PageContext) => void) | null = null;
  /** 외부로 나가는 쓰기: queue 는 AI 에게, approver 는 화면(IPC)만 */
  readonly ext: ReturnType<typeof createExtSystem>;
  private readonly extractor: Extractor;
  readonly dbAnalyzer: DbAnalyzer;
  /** 시험용: 로그인 상태를 정해 준다(실제 로그인은 건드리지 않는다) */
  loginOverride: LoginState | null = null;
  private loginCache: { state: LoginState; until: number } | null = null;
  private loginPending: Promise<LoginState> | null = null;
  readonly index: IndexState = { running: false, lastFinishedAt: null, files: 0, error: null };
  private listeners = new Set<() => void>();
  private notifier: Notifier | null = null;
  private idleProbe: () => boolean = () => false;
  /** 두뇌를 바꿔 끼우는 어댑터(시험에서 어댑터를 직접 준 경우는 없다) */
  private readonly switcher: SwitchableAdapter | null;
  private limitsCache: LimitsSnapshot | null = null;
  private limitsAt = 0;
  private limitsPending: Promise<void> | null = null;
  private loginHandle: LoginHandle | null = null;
  private readonly startedAt = Date.now();
  private timer: NodeJS.Timeout | null = null;

  constructor(readonly opts: ServiceOptions) {
    const dir = opts.userData;
    mkdirSync(dir, { recursive: true });
    const home = join(dir, "brain-home");
    mkdirSync(home, { recursive: true });
    this.grants = new GrantStore(join(dir, "grants.json"));
    this.map = openMap(join(dir, "map.db"));
    this.store = new ChatStore(join(dir, "chat.db"));
    this.audit = new AuditLog(join(dir, "audit"), 500); // 파일에는 전부 남기고 메모리에는 최근 것만 둔다
    if (opts.adapter) {
      this.adapter = opts.adapter;
      this.switcher = null;
    } else {
      const saved = this.store.getSetting("brain");
      this.switcher = new SwitchableAdapter(
        { claude: new ClaudeAdapter(), gpt: new CodexAdapter({ codexHome: join(dir, "codex-home") }), gemini: new AgyAdapter() },
        saved === "gpt" || saved === "gemini" ? saved : "claude",
      );
      this.adapter = this.switcher;
    }
    this.dbs = new DbRegistry(this.map, this.grants);
    const vault: TokenVault = opts.memoryVault ? new MemoryVault() : new WindowsCredentialVault(join(dir, "vault"), opts.vaultPrefix ?? "DrCo:");
    this.bridge = new BridgeServer({ bridgeFile: join(dir, "bridge.json"), allowedCallers: [EXTENSION_ORIGIN], onContext: (c) => this.onPage?.(c) });
    this.foreground = new ForegroundProbe(join(dir, "helpers"));
    this.connectors = new ConnectorHub({ db: this.map, vault });
    this.ext = createExtSystem(this.connectors);
    this.connectors.onChanged = () => { this.rebuildBriefing(); };
    this.writes = createWriteSystem({ db: this.map, grants: this.grants, backupDir: join(dir, "write-backups") });
    this.engine = new ChatEngine({
      extraTools: ({ audit, markSeen, convId }) => [
        ...createDbTools({ registry: this.dbs, audit, onSeen: markSeen }),
        ...createExtTools({ hub: this.connectors, queue: this.ext.queue, audit, convId: () => convId, onProposed: () => this.emit() }),
        ...createWriteTools({ queue: this.writes.queue, audit, ctx: () => ({ origin: "chat", convId }), onResult: () => this.emit() }),
      ],
      persona: () => this.personaText(),
      adapter: this.adapter, grants: this.grants, audit: this.audit, map: this.map, store: this.store, home,
      model: opts.model ?? this.store.getSetting("model") ?? "sonnet", effort: opts.effort ?? "medium", ephemeral: opts.ephemeral ?? false,
    });
    const a = opts.autonomy ?? {};
    this.extractor = a.extractor ?? new BrainExtractor(this.adapter, { cwd: home, model: "sonnet", effort: "medium" });
    const extractor = this.extractor;
    const verifier = a.verifier ?? new BrainDoneVerifier({ adapter: this.adapter, grants: this.grants, map: this.map, cwd: home, model: "sonnet", effort: "medium" });
    const triager = a.triager ?? new BrainTriager(this.adapter, { cwd: home, model: "haiku", effort: "low" });
    this.dbAnalyzer = new DbAnalyzer({ adapter: this.adapter, grants: this.grants, map: this.map, registry: this.dbs, cwd: home, model: "sonnet", effort: "medium" });
    this.delegations = new DelegationRunner({ db: this.map, grants: this.grants, queue: this.writes.queue, adapter: this.adapter, cwd: home, model: "sonnet", effort: "medium" });
    this.autonomy = new Autonomy({
      db: this.map, triager, extractor, verifier, dbStep: this.dbStep(), delegationStep: this.delegations, lens: () => lensOf(this.selectedPacks()), external: () => this.connectors.externalEntries(), connectorStep: this.connectors.step,
      notifier: { notify: (n) => this.notifier?.notify(n) },
      // 켠 직후에는 유휴 작업(밀린 파일 읽기)을 하지 않는다. 사용자가 자리에 없어도 앱이 뜬 지 2분은 지나야 시작한다
      // (10단계 기준 1: 시작 직후 AI 호출 0회).
      isIdle: () => Date.now() - this.startedAt >= START_GRACE_MS && this.idleProbe(),
      limits: () => this.limitsNow(),
      config: { me: this.store.getSetting("me"), dailyBudgetTokens: a.dailyBudgetTokens ?? (Number(this.store.getSetting("budget")) || 600_000) },
    });
    this.upkeep = new Upkeep({ db: this.map, grants: this.grants, quietMs: 3000, maxWaitMs: 30_000, onCycle: (c) => this.onCycle(c) });
  }

  /** 시작 때 한 번: 꺼져 있는 동안 바뀐 파일을 찾고 감시를 켠다. */
  async start(): Promise<void> {
    if (this.opts.autoIndex === false) return;
    await this.rescan();
    this.upkeep.start();
    void this.autonomy.processChanges().then(() => this.emit()).catch(() => undefined);
    const tick = () => void this.refreshLimits().then(() => this.autonomy.tick()).then(() => this.emit()).catch(() => undefined);
    this.timer = setInterval(tick, this.opts.tickMs ?? 60_000);
    tick();
  }

  /** 연결 후보(SQLite 파일, 문서에 적힌 서버 DB 주소) */
  dbCandidates(): DbCandidate[] {
    return detectCandidates(this.map, this.grants, this.dbs);
  }

  /** 사용자가 고른 SQLite 파일을 읽기 전용으로 연결하고, 바로 문서와 대조한다(사용자가 한 행동이므로 자율 예산에 세지 않는다). */
  async connectDb(shown: string): Promise<{ ok: boolean; message?: string }> {
    const r = this.dbs.connect(shown);
    if (!r.ok) return { ok: false, message: r.reason };
    this.emit();
    void this.dbAnalyzer.run({ trigger: "user-db", remainingTokens: Number.MAX_SAFE_INTEGER }).then(() => this.emit()).catch(() => undefined);
    return { ok: true };
  }

  disconnectDb(id: string): void {
    this.dbs.disconnect(id);
    this.emit();
  }

  setNotifier(n: Notifier): void {
    this.notifier = n;
  }
  setIdleProbe(fn: () => boolean): void {
    this.idleProbe = fn;
  }

  /** 허락 범위가 바뀐 뒤 다시 훑고 감시를 새로 건다. */
  async rescan(): Promise<void> {
    this.index.running = true;
    this.emit();
    try {
      this.upkeep.stop();
      await this.upkeep.startupScan();
      this.upkeep.start();
      this.index.error = null;
    } catch (e) {
      this.index.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.index.running = false;
      this.emit();
    }
  }

  private onCycle(c: CycleResult): void {
    this.index.lastFinishedAt = new Date().toISOString();
    this.index.files = c.index.reduce((n, s) => n + s.files, 0);
    this.emit();
    if (c.index.some((s) => s.changes.added + s.changes.modified + s.changes.removed + s.changes.renamed > 0)) {
      void this.autonomy.processChanges().then(() => this.emit()).catch(() => undefined);
    }
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(): void {
    for (const l of this.listeners) l();
  }

  /** 로그인 상태. 화면이 상태를 물을 때마다 CLI 를 띄우지 않도록 잠깐 기억한다(준비됨 60초, 그 밖에는 5초). `fresh` 면 다시 확인한다. */
  async login(fresh = false): Promise<LoginState> {
    if (this.loginOverride) return this.loginOverride;
    const now = Date.now();
    if (!fresh && this.loginCache && now < this.loginCache.until) return this.loginCache.state;
    if (!this.loginPending) {
      this.loginPending = this.adapter.checkLogin().then((st) => {
        this.loginCache = { state: st, until: Date.now() + (st.state === "ready" ? 60_000 : 5_000) };
        return st;
      }).finally(() => { this.loginPending = null; });
    }
    return this.loginPending;
  }

  /** 내 이름(브리핑에서 내 일만 고르는 기준). 저장값과 자율 루프의 값을 같게 두고 브리핑을 다시 만든다 */
  setMe(name: string): void {
    const v = name.trim().slice(0, 40);
    this.store.setSetting("me", v);
    this.autonomy.cfg.me = v || null;
    this.rebuildBriefing();
  }

  async loginGuide(fresh = false): Promise<Guidance> {
    return loginGuidance(await this.login(fresh), this.brainId());
  }

  /**
   * 자율 루프가 부르는 DB 단계. 지금 두뇌에서 "문서-DB 자율 대조"가 제한 모드이면 DB 가 바뀌었는지 확인만 하고
   * AI 분석은 하지 않는다(사용자가 연결할 때 하는 분석과 DB 질문은 그대로다).
   */
  private dbStep(): DbStep {
    return {
      run: (o) => this.dbAnalyzer.run(isLimited(this.brainId(), "db-analysis") ? { ...o, analyze: false } : o),
      recheck: () => this.dbAnalyzer.recheck(),
    };
  }

  // ── 두뇌 선택·구독 한도 ──
  /** 지금 쓰는 두뇌 */
  brainId(): BrainId {
    return this.switcher?.id ?? this.adapter.id;
  }
  brains(): BrainId[] {
    return this.switcher?.available() ?? [this.adapter.id];
  }
  /** 두뇌를 바꾼다. 로그인·한도 캐시를 버리고, 이어 가던 대화는 새 세션으로 시작한다(기록은 남는다). */
  setBrain(id: BrainId): void {
    if (!this.switcher) throw new Error("이 실행에서는 두뇌를 바꿀 수 없다");
    this.switcher.use(id);
    this.store.setSetting("brain", id);
    this.loginCache = null;
    this.limitsCache = null;
    this.limitsAt = 0;
    void this.refreshLimits().then(() => this.emit());
    this.emit();
  }

  /** 마지막으로 읽은 구독 한도. 한 시간이 지난 값은 쓰지 않는다. */
  limitsNow(): LimitsSnapshot | null {
    return this.limitsCache && Date.now() - this.limitsCache.at < 3_600_000 ? this.limitsCache : null;
  }
  /** 한도를 새로 읽는다(5분 안에 읽었으면 다시 읽지 않는다). 두뇌가 조회를 지원하지 않으면 아무것도 하지 않는다. */
  async refreshLimits(force = false): Promise<void> {
    if (!force && Date.now() - this.limitsAt < 300_000) return;
    if (!this.limitsPending) {
      this.limitsAt = Date.now();
      this.limitsPending = this.adapter.readLimits?.().then((l) => { if (l) this.limitsCache = l; }).catch(() => undefined).finally(() => { this.limitsPending = null; }) ?? Promise.resolve();
    }
    return this.limitsPending;
  }

  /**
   * 로그인 위임(GPT). 로그인 주소를 돌려주고, 사용자가 브라우저에서 승인하면 상태를 갱신한다.
   * 이미 진행 중이면 그것을 취소하고 새로 시작한다.
   */
  async startBrainLogin(): Promise<{ url: string }> {
    if (!this.adapter.startLogin) throw new Error("이 두뇌는 로그인 위임을 지원하지 않는다");
    this.loginHandle?.cancel();
    const h = await this.adapter.startLogin();
    this.loginHandle = h;
    void h.done.then(() => { if (this.loginHandle === h) this.loginHandle = null; this.loginCache = null; this.emit(); });
    return { url: h.url };
  }

  // ── 직무 팩·온보딩 ──
  /** 팩 파일은 쓸 때마다 다시 읽는다(팩 파일을 고치면 앱을 다시 켜지 않아도 반영된다) */
  packs(): { packs: Pack[]; errors: PackError[] } {
    return loadPacks([...(this.opts.packsDirs ?? []), join(this.opts.userData, "packs")]);
  }
  selectedPacks(): Pack[] {
    const ids = selectedPackIds(this.map);
    if (!ids) return [];
    const all = this.packs().packs;
    return ids.map((i) => all.find((p) => p.id === i)).filter((p): p is Pack => !!p);
  }
  private personaText(): string | null {
    return personaPrompt(this.selectedPacks(), storedPlacements(this.map));
  }
  recommendPacks(): Recommendation[] {
    return recommend(this.map, this.packs().packs);
  }
  private dbUnits() {
    return this.dbs.list().flatMap((c) => {
      const r = this.dbs.resolve(c);
      return r.ok ? [{ id: c.id, name: c.name, shown: r.shown, rootId: c.rootId, rel: c.rel }] : [];
    });
  }
  applyPersona(ids: string[]): Placement[] {
    const r = applyPacks(this.map, this.grants, this.packs().packs, ids, this.dbUnits());
    // 저장된 브리핑도 새 관점으로 바로 다시 만든다(AI 없음)
    this.rebuildBriefing(lensOf(r.applied));
    this.emit();
    return r.placements;
  }
  /** 사용자가 부른 순간의 화면 정보를 AI 에게 줄 컨텍스트로 바꾼다(허락된 폴더 밖은 쓰지 않는다) */
  screenContext(input: { fg?: Foreground | null; page?: PageContext | null; folderArg?: string | null }): ScreenContext {
    return resolveScreenContext(input, {
      grants: this.grants,
      extItems: () => this.connectors.store.items({ limit: 100000 }).map((i) => ({ connId: i.connId, extId: i.extId, key: i.key, title: i.title, url: i.url, label: `${this.connectors.store.get(i.connId)?.name ?? ""} ${i.key ?? ""}`.trim() })),
    });
  }

  /** 저장된 브리핑을 지금의 관점·외부 항목으로 다시 만든다(AI 없음) */
  rebuildBriefing(lens = lensOf(this.selectedPacks())): void {
    const d = new Date();
    const today = localDate(d);
    prepareBriefing(this.map, { today, me: this.store.getSetting("me"), lens, external: this.connectors.externalEntries(12, today), now: d });
    this.emit();
  }

  placements(): Placement[] {
    return storedPlacements(this.map);
  }
  isOnboarded(): boolean {
    return this.store.getSetting("onboarded") === "1";
  }
  finishOnboarding(): void {
    this.store.setSetting("onboarded", "1");
    this.emit();
  }
  /** 온보딩의 마지막: 배치된 영역의 문서를 몇 개만 읽어 첫 브리핑을 만든다. 나머지는 유휴 때 이어서 읽는다. */
  firstBriefing(onProgress?: (t: string) => void): Promise<FirstBriefingResult> {
    const today = localDate();
    return runFirstBriefing({ db: this.map, extractor: this.extractor, today, me: this.store.getSetting("me"), lens: lensOf(this.selectedPacks()), external: this.connectors.externalEntries(12, today), placements: this.placements(), onProgress }).then((r) => {
      this.emit();
      return r;
    });
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.loginHandle?.cancel();
    this.upkeep.stop();
    this.bridge.stop();
    this.foreground.stop();
    this.store.close();
    this.map.close();
  }
}
