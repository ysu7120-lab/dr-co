export type ConnKind = "jira" | "github" | "gitlab" | "gchat" | "figma";

export interface ExternalItem {
  /** 연결 안에서 유일한 id */
  extId: string;
  kind: "issue" | "pr" | "message" | "comment";
  /** 사람이 부르는 번호(ORD-12, repo#34, group/proj!5). 문서·일 모델에서 이 말로 찾는다 */
  key: string | null;
  title: string;
  text: string;
  url: string;
  status: string;
  /** 아직 끝나지 않은 일인가 */
  open: boolean;
  assignee: string | null;
  due: string | null;
  updatedAt: string;
  project: string | null;
  labels: string[];
  /** 나와 관련된 것인가(내게 배정됨, 내가 만듦, 리뷰 요청, 멘션) */
  mine: boolean;
}

export interface ConnConfig {
  /** 서버 주소(https). Jira 는 사이트 주소, GitLab 은 서버 주소, GitHub 는 비우면 api.github.com */
  baseUrl?: string;
  /** Jira: cloud(이메일+API 토큰) | datacenter(개인 액세스 토큰) */
  flavor?: "cloud" | "datacenter";
  email?: string;
  /** Google Chat: 내가 Chat 에서 보이는 이름(멘션을 알아보는 데 쓴다) */
  displayName?: string;
  /** Figma: 볼 파일 키들 */
  fileKeys?: string[];
  /** Google Chat: 볼 스페이스(비우면 참여 중인 전체) */
  spaces?: string[];
  /** 인증 방식: pat(개인 토큰) | oauth */
  auth?: "pat" | "oauth";
  oauth?: { tokenUrl: string; clientId: string };
  /** 처음 가져올 기간(일) */
  initialDays?: number;
}

export interface Connection {
  id: string;
  kind: ConnKind;
  name: string;
  config: ConnConfig;
  status: "new" | "connected" | "needs_reauth" | "error";
  who: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface SyncResult {
  items: ExternalItem[];
  cursor: string;
  requests: number;
}

export class AuthError extends Error {
  constructor(message: string, readonly status = 401) {
    super(message);
  }
}

export interface ConnectorCtx {
  cfg: ConnConfig;
  token(): Promise<string>;
  http: import("./http.js").Http;
  now: Date;
  who: string | null;
}

export interface ExtAction {
  kind: "comment" | "chat_message";
  /** 거울에 있는 항목의 extId(댓글) 또는 스페이스 이름(채팅) */
  target: string;
  text: string;
}

export interface ConnectorImpl {
  kind: ConnKind;
  label: string;
  health(ctx: ConnectorCtx): Promise<{ who: string }>;
  sync(ctx: ConnectorCtx, cursor: string | null): Promise<SyncResult>;
  act?(ctx: ConnectorCtx, a: ExtAction, item: ExternalItem | null): Promise<{ url: string | null }>;
}
