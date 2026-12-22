/** 화면(렌더러)과 주고받는 값의 모양. 렌더러는 이 파일의 타입만 안다. */
import type { Conversation, StoredMessage } from "@drco/assistant";

export interface GrantView {
  id: string;
  name: string;
  path: string;
  access: string;
}
export interface AppState {
  grants: GrantView[];
  excludes: { dirs: string[]; files: string[] };
  index: { running: boolean; lastFinishedAt: string | null; files: number; error: string | null };
  login: { state: string; text: string };
  conversations: Conversation[];
  unseen: number;
  autonomy: { spentTokens: number; budgetTokens: number; paused: boolean; pausedBy: "budget" | "limit" | null; limitUsed: number | null; limitShare: number };
  brain: BrainView;
  me: string | null;
  pendingWrites: number;
  onboarded: boolean;
  dbs: { id: string; name: string; shown: string; usable: boolean; reason: string | null; openFindings: number; analyzedAt: string | null }[];
}
export interface BrainView {
  id: "claude" | "gpt" | "gemini";
  /** 고를 수 있는 두뇌 */
  available: ("claude" | "gpt" | "gemini")[];
  /** 남은 한도(두뇌가 알려 준 값). 없으면 null */
  limits: { windows: { label: string; used: number; resetsAt: number | null }[]; reached: boolean; plan: string | null } | null;
  /** 이 두뇌에서 제한 모드인 기능과 이유(온보딩·설정에서 알린다) */
  limited: { feature: string; reason: string }[];
  /** 기능 제한은 아니지만 알고 써야 하는 점(개인정보·한도 소모 등) */
  notices: string[];
}
export interface GuidanceView {
  state: string;
  level: "ok" | "action";
  title: string;
  steps: string[];
  link: string | null;
}
export interface PackRecView {
  packId: string;
  name: string;
  description: string;
  score: number;
  recommended: boolean;
  reasons: string[];
  agents: string[];
}
export interface PlacementView {
  packName: string;
  agentName: string;
  role: string;
  unitName: string;
  unitType: string;
  reason: string;
}
export interface PersonaStatus {
  selected: string[];
  packs: { id: string; name: string; description: string }[];
  errors: { file: string; message: string }[];
  placements: PlacementView[];
}
export interface FirstBriefingView {
  read: number;
  failed: number;
  items: number;
  remaining: number;
  sections: string[];
  entries: number;
  ms: number;
  error?: string;
}
export interface ConnectorView {
  id: string;
  kind: string;
  label: string;
  name: string;
  status: string;
  who: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  lastSyncAt: string | null;
  items: number;
  openMine: number;
  detail: string;
}
export interface ConnectInput {
  kind: "jira" | "github" | "gitlab" | "gchat" | "figma";
  name?: string;
  baseUrl?: string;
  flavor?: "cloud" | "datacenter";
  email?: string;
  token: string;
  fileKeys?: string;
  displayName?: string;
}
export interface ExtCardView {
  id: number;
  connName: string;
  kind: string;
  preview: string;
  opHash: string;
  createdAt: string;
}
export interface OverlayView {
  /** 이번에 부른 번호(답이 늦게 와도 지난 호출의 것을 섞지 않으려는 값) */
  id: number;
  source: string;
  chips: string[];
  hasContext: boolean;
}
export interface ScreenStatus {
  hotkey: string;
  hotkeyOk: boolean;
  browserRegistered: boolean;
  explorerMenu: boolean;
  extensionDir: string;
}
export interface WriteCardView {
  id: number;
  batchId: string | null;
  origin: string;
  delegation: string | null;
  kind: string;
  title: string;
  lines: string[];
  opHash: string;
  createdAt: string;
}
export interface JournalView {
  id: number;
  at: string;
  kind: string;
  label: string;
  undone: boolean;
  undoError: string | null;
}
export interface DelegationView {
  id: number;
  name: string;
  folder: string;
  instruction: string;
  weekday: number;
  time: string;
  enabled: boolean;
  lastRunAt: string | null;
}
export interface DbCandidateView {
  engine: string;
  source: string;
  connectPath: string | null;
  address: string | null;
  supported: boolean;
  note: string;
}
export interface BriefingView {
  postId: number;
  preparedAt: string;
  forDate: string;
  sections: { id: string; title: string; entries: { itemId: string; text: string; reason: string; due: string | null; owner: string | null; status: string; flags: string[]; sources: { label: string; rel: string; loc: string | null }[]; links: { label: string; url: string }[] }[] }[];
}
export interface FeedView {
  id: number;
  kind: string;
  title: string;
  createdAt: string;
  urgent: boolean;
  seen: boolean;
  entries: { text: string; reason: string; sources: { label: string; loc: string | null }[]; links: { label: string; url: string }[] }[];
}
export type AskEvent =
  | { type: "progress"; text: string }
  | { type: "final"; message: StoredMessage }
  | { type: "error"; code: string; message: string };

export interface DrcoApi {
  state(): Promise<AppState>;
  createConversation(): Promise<Conversation>;
  messages(convId: string): Promise<StoredMessage[]>;
  deleteConversation(convId: string): Promise<void>;
  ask(convId: string, text: string): Promise<void>;
  cancel(convId: string): Promise<void>;
  addFolder(): Promise<{ ok: boolean; message?: string }>;
  removeFolder(id: string): Promise<void>;
  addExclude(pattern: string, kind: "dir" | "file"): Promise<void>;
  removeExclude(pattern: string, kind: "dir" | "file"): Promise<void>;
  openSource(label: string): Promise<{ ok: boolean; message?: string }>;
  revealSource(label: string): Promise<{ ok: boolean; message?: string }>;
  briefing(): Promise<BriefingView | null>;
  feed(): Promise<FeedView[]>;
  markFeedSeen(): Promise<void>;
  setMe(name: string): Promise<void>;
  dbCandidates(): Promise<DbCandidateView[]>;
  connectorList(): Promise<ConnectorView[]>;
  connectorConnect(i: ConnectInput): Promise<{ ok: boolean; error?: string }>;
  connectorOAuth(i: { clientId: string; clientSecret: string; displayName?: string }): Promise<{ ok: boolean; error?: string }>;
  connectorDisconnect(id: string): Promise<void>;
  connectorSync(id: string): Promise<{ ok: boolean; fetched: number; added: number; changed: number; error?: string }>;
  extInbox(): Promise<ExtCardView[]>;
  extApprove(id: number, opHash: string): Promise<{ ok: boolean; message: string }>;
  extReject(id: number): Promise<void>;
  openLink(url: string): Promise<{ ok: boolean }>;
  screenStatus(): Promise<ScreenStatus>;
  screenRegisterBrowser(): Promise<{ ok: boolean; extensionDir: string; error?: string }>;
  screenExplorerMenu(on: boolean): Promise<{ ok: boolean; error?: string }>;
  onOpenConversation(cb: (id: string) => void): void;
  onOpenBriefing(cb: () => void): void;
  onboardLogin(): Promise<GuidanceView>;
  setBrain(id: string): Promise<void>;
  brainLogin(): Promise<{ ok: boolean; message?: string }>;
  onboardRecommend(): Promise<PackRecView[]>;
  onboardApply(ids: string[]): Promise<PlacementView[]>;
  onboardFirst(): Promise<FirstBriefingView>;
  onboardFinish(): Promise<void>;
  personaStatus(): Promise<PersonaStatus>;
  onProgress(cb: (text: string) => void): void;
  setAccess(id: string, access: "read" | "readwrite"): Promise<void>;
  inbox(): Promise<WriteCardView[]>;
  approve(id: number, opHash: string): Promise<{ ok: boolean; message: string }>;
  /** 화면에 보인 카드들(번호와 내용 해시)만 승인한다 */
  approveBatch(items: { id: number; opHash: string }[]): Promise<{ done: number; failed: number }>;
  reject(id: number): Promise<void>;
  journal(): Promise<JournalView[]>;
  undo(journalId: number): Promise<{ ok: boolean; message: string }>;
  delegationList(): Promise<DelegationView[]>;
  delegationCreate(o: { name: string; rootId: string; rel: string; instruction: string; weekday: number; time: string }): Promise<{ ok: boolean; message?: string }>;
  delegationRemove(id: number): Promise<void>;
  delegationRun(id: number): Promise<{ proposed: number; denied: number; error?: string }>;
  dbConnect(shown: string): Promise<{ ok: boolean; message?: string }>;
  dbDisconnect(id: string): Promise<void>;
  onEvent(cb: (e: { convId: string; event: AskEvent }) => void): void;
  onState(cb: () => void): void;
}

/** 오버레이 창 전용 API(메인 화면과 따로 둔다) */
export interface OverlayApi {
  ask(text: string): Promise<void>;
  cancel(): Promise<void>;
  hide(): Promise<void>;
  openInApp(): Promise<void>;
  painted(id: number): void;
  onShow(cb: (v: OverlayView) => void): void;
  onEvent(cb: (e: { id: number; event: AskEvent }) => void): void;
}
