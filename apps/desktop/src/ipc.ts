/** 화면(렌더러)과 주고받는 값의 모양. 렌더러는 이 파일의 타입만 안다. */
import type { Minutes } from "@drco/meeting";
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
export interface MeetingLine {
  t0: number;
  t1: number;
  me: boolean;
  text: string;
}
export interface MeetingView {
  id: string;
  /** 대화에서 시작하지 않은 회의는 빈 문자열 */
  convId: string;
  state: "recording" | "transcribing" | "writing" | "done" | "error";
  title: string;
  startedAt: string;
  durationMs: number;
  progress: number;
  /** 나/상대방을 나눠 녹음했는가 */
  two: boolean;
  /** 끝나기 전까지 확정된 말 전부. 끝난 뒤에는 비어 있다(meetingLines 로 읽는다) */
  lines: MeetingLine[];
  /** 아직 바뀔 수 있는 임시 글 */
  partial: MeetingLine[];
  count: number;
  minutes: Minutes | null;
  error: string | null;
  erased: boolean;
  notes: string;
  /** 회의록 파일을 그대로 두었거나 새로 만든 까닭 */
  fileNote: string | null;
  hasFile: boolean;
  /** 참석자(쉼표로 적은 그대로), 회의 유형, 요약에 바라는 점 */
  people: string;
  kind: string;
  ask: string;
  /** 받아쓴 글을 고칠 때마다 오른다 */
  rev: number;
  editable: boolean;
  canUndo: boolean;
  /** 녹음 소리가 남아 있어 다시 들을 수 있다 */
  hasAudio: boolean;
}
export interface MeetingListItem {
  id: string;
  title: string;
  state: MeetingView["state"];
  startedAt: string;
  durationMs: number;
  progress: number;
}
export interface BrainView {
  /** Claude 구독의 남은 한도(Claude 가 알려 준 값). 없으면 null */
  limits: { windows: { label: string; used: number; resetsAt: number | null }[]; reached: boolean; plan: string | null } | null;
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
  /** 녹음 중인 대화는 지우지 않고 false 를 돌려준다 */
  deleteConversation(convId: string): Promise<boolean>;
  // 회의 녹음
  meetingPrepare(): Promise<void>;
  /** 이 뒤 20초 동안만 마이크·컴퓨터 소리를 쓸 수 있다 */
  meetingArm(): Promise<void>;
  /** convId 가 비어 있으면 대화에 남기지 않고 회의 화면에서 시작한다 */
  meetingStart(convId: string): Promise<MeetingView>;
  meetingPcm(id: string, track: "mic" | "sys", pcm: ArrayBuffer): Promise<void>;
  meetingStop(id: string): Promise<void>;
  meetingRetry(id: string): Promise<void>;
  meetingErase(id: string): Promise<void>;
  meetingGet(id: string): Promise<MeetingView | null>;
  meetingLines(id: string): Promise<MeetingLine[]>;
  meetingOpen(id: string): Promise<{ ok: boolean; message?: string }>;
  meetingActive(): Promise<string | null>;
  meetingList(): Promise<MeetingListItem[]>;
  meetingNotes(id: string, notes: string): Promise<void>;
  meetingSettings(): Promise<{ words: string; kinds: { id: string; label: string }[] }>;
  meetingWords(text: string): Promise<void>;
  meetingPeople(id: string, people: string): Promise<void>;
  meetingStyle(id: string, kind: string, ask: string): Promise<void>;
  meetingEdit(id: string, t0: number, me: boolean, was: string, text: string): Promise<boolean>;
  meetingReplace(id: string, find: string, to: string, learn: boolean): Promise<{ lines: number; minutes: number; learned: boolean }>;
  meetingUndo(id: string): Promise<boolean>;
  meetingAudio(id: string, t0: number, t1: number, me: boolean): Promise<Uint8Array | null>;
  meetingTitle(id: string, title: string): Promise<void>;
  meetingTodo(id: string, index: number, done: boolean): Promise<void>;
  meetingRegenerate(id: string): Promise<void>;
  /** 회의록(마크다운)을 클립보드에 넣는다 */
  meetingCopy(id: string): Promise<void>;
  /** 이 회의에 대해 이어 물을 대화. 없으면 만든다 */
  meetingConversation(id: string): Promise<string>;
  onOpenMeeting(cb: (id: string) => void): void;
  onMeeting(cb: (v: MeetingView) => void): void;
  ask(convId: string, text: string): Promise<void>;
  cancel(convId: string): Promise<void>;
  addFolder(): Promise<{ ok: boolean; message?: string }>;
  /** 일하는 폴더를 스스로 찾는다. includeDeclined 면 전에 뺀 폴더도 다시 보여 준다 */
  discoverFolders(includeDeclined: boolean): Promise<{ path: string; name: string; reason: string }[]>;
  /** 방금 찾은 폴더 중 남긴 것만 허락한다 */
  acceptFolders(paths: string[]): Promise<{ added: number }>;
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
  updateInfo(): Promise<{ version: string; feed: string; pending: boolean; rollbackTo: string | null; packaged: boolean }>;
  updateSetFeed(v: string): Promise<void>;
  updateCheck(): Promise<{ ok: boolean; message: string; version: string | null; rollbackTo: string | null }>;
  updateRollback(): Promise<{ ok: boolean; message: string }>;
  updateQuitAndInstall(): Promise<void>;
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
