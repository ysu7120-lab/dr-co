import { mkdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ClaudeAdapter, type BrainAdapter, type EffortLevel, type LimitsSnapshot, type LoginState } from "@drco/agent-core";
import { ChatEngine, ChatStore } from "@drco/assistant";
import { openMap } from "@drco/map";
import { Autonomy, BrainTriager, type Notifier, type Triager } from "@drco/autonomy";
import { Upkeep, type CycleResult } from "@drco/upkeep";
import { prepareBriefing } from "@drco/autonomy";
import { BridgeServer, EXTENSION_ORIGIN, ForegroundProbe, resolveScreenContext, type PageContext, type ScreenContext, type Foreground } from "@drco/screen";
import { ConnectorHub, WindowsCredentialVault, MemoryVault, createExtSystem, createExtTools, type TokenVault } from "@drco/connectors";
import { applyPacks, lensOf, loadPacks, loginGuidance, personaPrompt, recommend, runFirstBriefing, selectedPackIds, storedPlacements, type FirstBriefingResult, type Guidance, type Pack, type PackError, type Placement, type Recommendation } from "@drco/persona";
import { DelegationRunner, createWriteSystem, createWriteTools, type WriteSystem } from "@drco/writeops";
import { DbAnalyzer, DbRegistry, createDbTools, detectCandidates, type DbCandidate } from "@drco/dbconn";
import { BrainDoneVerifier, BrainExtractor, type DoneVerifier, type Extractor } from "@drco/workmodel";
import { BrainMinutesWriter, GpuTranscriber, MeetingService, WHISPER_FILES, WhisperCli, createMeetingTools, names, whisperPaths, whisperReady, type Meeting, type Transcriber, type WhisperPaths } from "@drco/meeting";
import { AuditLog, GrantStore, defaultPlaces, discoverWorkFolders, listFixedDrives, localDate, type DiscoverPlace, type WorkFolder } from "@drco/workspace";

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
  /** 일하는 폴더를 찾을 때 살펴볼 곳(시험용). 없으면 이 PC의 바탕 화면·문서·OneDrive·드라이브를 본다 */
  discoverPlaces?: () => DiscoverPlace[];
  /** 회의: 회의록 파일을 두는 폴더(기본은 앱 데이터 안), 받아쓰기 도구 폴더, 시험용 받아쓰기 */
  meeting?: { outDir?: string; /** 앱에 들어 있는 받아쓰기 파일 폴더 */ whisperDir?: string; /** GPU 받아쓰기 프로세스 파일. 없으면 CPU 로만 */ worker?: string; transcriber?: Transcriber };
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
  /** 회의 녹음·받아쓰기·회의록 */
  readonly meetings: MeetingService;
  readonly whisper: WhisperPaths;
  readonly gpu: GpuTranscriber | null;
  onMeeting: ((m: Meeting) => void) | null = null;
  onMeetingDone: ((m: Meeting) => void) | null = null;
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
  private limitsCache: LimitsSnapshot | null = null;
  private limitsAt = 0;
  private limitsPending: Promise<void> | null = null;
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
    // 두뇌는 Claude Code 하나다. 이전 버전이 저장해 둔 두뇌 선택("brain" 설정)은 읽지 않는다
    this.adapter = opts.adapter ?? new ClaudeAdapter();
    this.dbs = new DbRegistry(this.map, this.grants);
    const vault: TokenVault = opts.memoryVault ? new MemoryVault() : new WindowsCredentialVault(join(dir, "vault"), opts.vaultPrefix ?? "DrCo:");
    this.bridge = new BridgeServer({ bridgeFile: join(dir, "bridge.json"), allowedCallers: [EXTENSION_ORIGIN], onContext: (c) => this.onPage?.(c) });
    this.foreground = new ForegroundProbe(join(dir, "helpers"));
    this.connectors = new ConnectorHub({ db: this.map, vault });
    this.ext = createExtSystem(this.connectors);
    this.connectors.onChanged = () => { this.rebuildBriefing(); };
    this.writes = createWriteSystem({ db: this.map, grants: this.grants, backupDir: join(dir, "write-backups") });
    this.whisper = whisperPaths(opts.meeting?.whisperDir ?? join(dir, "whisper"));
    const cpu = new WhisperCli({ exe: () => this.whisper.exe, model: () => this.whisper.model, vad: () => this.whisper.vad });
    this.gpu = opts.meeting?.worker ? new GpuTranscriber({ worker: opts.meeting.worker, dir: () => this.whisper.dir, model: WHISPER_FILES.model.name, vad: WHISPER_FILES.vad.name, fallback: cpu }) : null;
    this.meetings = new MeetingService({
      dir: join(dir, "meetings"), outDir: opts.meeting?.outDir ?? join(dir, "minutes"),
      transcriber: opts.meeting?.transcriber ?? this.gpu ?? cpu,
      writer: new BrainMinutesWriter(this.adapter, { cwd: home, model: "sonnet", effort: "medium", audit: this.audit }),
      words: () => names(this.meetingWords()),
      onChange: (m) => this.onMeeting?.(m),
      onDone: (m) => this.meetingDone(m),
    });
    this.engine = new ChatEngine({
      extraTools: ({ audit, markSeen, convId }) => [
        ...createDbTools({ registry: this.dbs, audit, onSeen: markSeen }),
        ...createMeetingTools({ meetings: this.meetings, audit, cite: (f) => { const p = this.locate(f); if (!p) return null; markSeen(p.grantId, p.rel); return p.shown; } }),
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
      db: this.map, triager, extractor, verifier, dbStep: this.dbAnalyzer, delegationStep: this.delegations, lens: () => lensOf(this.selectedPacks()), external: () => this.connectors.externalEntries(), connectorStep: this.connectors.step,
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
    this.meetings.resume(); // 회의 중에 꺼졌으면 이어서 끝낸다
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

  /** 허락된 폴더 안의 파일이면 대화에 보이는 경로를 돌려준다 */
  private locate(file: string): { grantId: string; rel: string; shown: string } | null {
    const g = this.grants.find(file);
    if (!g) return null;
    const rel = relative(g.path, file).split(sep).join("/");
    return { grantId: g.id, rel, shown: `${g.name}/${rel}` };
  }

  /** 단어장: 사용자가 적은 그대로 */
  meetingWords(): string { return this.store.getSetting("meetingWords") ?? ""; }
  setMeetingWords(text: string): void { this.store.setSetting("meetingWords", text.slice(0, 5000)); }
  /** 받아쓴 글을 고치며 바로잡은 말을 다음 회의부터 쓰게 단어장 앞에 넣는다 */
  learnWord(word: string): boolean {
    const w = names(word)[0];
    if (!w || w.length > 20 || w.split(" ").length > 3 || names(this.meetingWords()).includes(w)) return false;
    this.setMeetingWords([w, this.meetingWords().trim()].filter(Boolean).join(", "));
    return true;
  }

  forgetWord(word: string): void {
    const all = names(this.meetingWords());
    if (all.includes(word)) this.setMeetingWords(all.filter((x) => x !== word).join(", "));
  }

  /** 회의를 시작할 것 같을 때 받아쓰기를 미리 켜 둔다(처음 켤 때 몇 초 걸린다) */
  prepareMeeting(): void {
    if (whisperReady(this.whisper)) void this.gpu?.prepare();
  }
  /** 새로 설치한 뒤 한 번: 그래픽 드라이버의 첫 준비(10초 남짓)를 첫 회의 전에 끝내 둔다 */
  warmUpOnce(version: string): void {
    if (this.store.getSetting("gpuWarmed") === version || !whisperReady(this.whisper)) return;
    void this.gpu?.prepare().then((ok) => { if (ok) this.store.setSetting("gpuWarmed", version); });
  }

  /** 회의를 시작한다. 대화에서 시작하면(convId) 카드가 될 메시지를 그 대화에 남긴다. 회의 화면에서 시작하면 빈 문자열 */
  startMeeting(convId: string): Meeting {
    if (convId && !this.store.getConversation(convId)) throw new Error("대화를 찾을 수 없습니다.");
    if (!whisperReady(this.whisper) && !this.opts.meeting?.transcriber) throw new Error("받아쓰기 파일이 없거나 손상됐습니다. Dr.Co 를 다시 설치해 주세요.");
    const m = this.meetings.start(convId);
    if (convId) this.meetingCard(m, convId, "회의 녹음");
    this.emit();
    return m;
  }

  /** 이 회의에 대해 이어 물을 대화를 돌려준다. 없으면(또는 지웠으면) 회의 카드가 담긴 대화를 만든다 */
  meetingConversation(id: string): string {
    const m = this.meetings.get(id);
    if (!m) throw new Error("회의를 찾을 수 없습니다.");
    if (m.convId && this.store.messages(m.convId).some((x) => x.id === m.messageId)) return m.convId;
    const conv = this.store.createConversation();
    this.meetingCard(m, conv.id, `회의: ${m.title}`);
    this.emit();
    return conv.id;
  }

  private meetingCard(m: Meeting, convId: string, title: string): void {
    const x = m.minutes;
    const msg = this.store.addMessage({ convId, role: "assistant", text: x ? [`회의록: ${x.title}`, ...x.summary.map((s) => `- ${s}`)].join("\n") : "회의 녹음", kind: "chat", meta: { meeting: m.id } });
    this.meetings.setConversation(m.id, convId, msg.id);
    if (this.store.getConversation(convId)?.title === "새 대화") this.store.setTitle(convId, title);
  }

  /** 회의록이 나왔다: 대화 기록을 채우고, 회의록 폴더를 읽게 해 할 일이 브리핑에 올라오게 한다 */
  private meetingDone(m: Meeting): void {
    const x = m.minutes;
    if (m.messageId !== null && x) this.store.setMessageText(m.messageId, [`회의록: ${x.title}`, ...x.summary.map((s) => `- ${s}`)].join("\n"));
    if (this.store.getConversation(m.convId)?.title === "회의 녹음") this.store.setTitle(m.convId, `회의: ${m.title}`);
    if (m.file && !this.locate(m.file) && this.store.getSetting("minutesGranted") !== "1") {
      // 처음 한 번만 허락 목록에 넣는다. 사용자가 뒤에 빼면 다시 넣지 않는다
      try { this.grants.add(join(m.file, ".."), "read"); this.store.setSetting("minutesGranted", "1"); } catch { /* 허락하지 못해도 회의록은 남는다 */ }
    }
    void this.rescan();
    this.onMeetingDone?.(m);
    this.emit();
  }

  private discovered = new Map<string, WorkFolder>();
  private declinedFolders(): string[] {
    try { return (JSON.parse(this.store.getSetting("discoverDeclined") ?? "[]") as unknown[]).map(String); } catch { return []; }
  }

  /**
   * 일하는 폴더를 스스로 찾는다(이름·확장자·수정 시각만 본다. 내용은 열지 않는다).
   * 이미 허락한 폴더는 빼고, 사용자가 전에 뺀 폴더는 includeDeclined 일 때만 다시 보여 준다.
   */
  async discoverFolders(includeDeclined: boolean): Promise<WorkFolder[]> {
    const places = this.opts.discoverPlaces ? this.opts.discoverPlaces() : defaultPlaces(process.env, await listFixedDrives());
    const skip = [...this.grants.list().map((g) => g.path), ...(includeDeclined ? [] : this.declinedFolders())];
    const list = await discoverWorkFolders({ places, excludes: this.grants.excludes(), skip });
    this.discovered = new Map(list.map((f) => [f.path.toLowerCase(), f]));
    return list;
  }

  /** 방금 찾은 폴더 중 남긴 것만 읽기 전용으로 허락한다. 찾은 적 없는 경로는 받지 않는다. 뺀 것은 기억해 다시 넣지 않는다. */
  acceptDiscovered(paths: string[]): number {
    const want = new Set(paths.map((p) => String(p).toLowerCase()));
    const declined = new Set(this.declinedFolders());
    let added = 0;
    for (const [k, f] of this.discovered) {
      if (!want.has(k)) { declined.add(k); continue; }
      try { this.grants.add(f.path, "read"); added++; declined.delete(k); } catch { /* 허락할 수 없는 위치는 건너뛴다 */ }
    }
    this.store.setSetting("discoverDeclined", JSON.stringify([...declined]));
    this.discovered.clear();
    return added;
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
    return loginGuidance(await this.login(fresh));
  }

  // ── 구독 한도 ──
  /** 마지막으로 읽은 구독 한도. 한 시간이 지난 값은 쓰지 않는다. */
  limitsNow(): LimitsSnapshot | null {
    return this.limitsCache && Date.now() - this.limitsCache.at < 3_600_000 ? this.limitsCache : null;
  }
  /** 한도를 새로 읽는다(5분 안에 읽었으면 다시 읽지 않는다) */
  async refreshLimits(force = false): Promise<void> {
    if (!force && Date.now() - this.limitsAt < 300_000) return;
    if (!this.limitsPending) {
      this.limitsAt = Date.now();
      this.limitsPending = this.adapter.readLimits?.().then((l) => { if (l) this.limitsCache = l; }).catch(() => undefined).finally(() => { this.limitsPending = null; }) ?? Promise.resolve();
    }
    return this.limitsPending;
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
    this.meetings.close();
    this.gpu?.close();
    this.upkeep.stop();
    this.bridge.stop();
    this.foreground.stop();
    this.store.close();
    this.map.close();
  }
}
