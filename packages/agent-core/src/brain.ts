/**
 * 두뇌 어댑터 인터페이스.
 *
 * Dr.Co 의 나머지 코드는 이 파일의 타입만 안다. Claude / GPT / Gemini 구현체는
 * 이 인터페이스 뒤에 숨는다. 구현체 하나 때문에 이 파일을 고치게 되면 설계가 틀린 것이다(4단계에서 확인).
 */
import type { ZodRawShape } from "zod";

export type BrainId = "claude" | "gpt" | "gemini";

/** 두뇌에게 줄 수 있는 도구. 허락·승인·감사는 이 계층(Dr.Co)에서 강제한다. */
export interface BrainTool {
  /** 짧은 이름. 두뇌에는 `mcp__drco__<name>` 으로 보인다. */
  name: string;
  description: string;
  /** zod 객체의 shape (예: { path: z.string() }) */
  input: ZodRawShape;
  /** read 는 사전 승인, write 는 승인 없이는 실행되지 않는다. */
  access: "read" | "write";
  run(args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}

/** 추론 강도. 두뇌마다 지원 범위가 달라 낮춰 적용될 수 있으므로, 실제 적용값은 init 이벤트로 확인한다. */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type LoginState =
  | { state: "ready"; method: string; plan?: string; expiresAt?: string }
  | { state: "login_required"; reason: string }
  | { state: "not_installed"; reason: string }
  | { state: "error"; message: string };

export type BrainErrorCode =
  | "login_required" // 로그인이 필요하다
  | "lock_violation" // 허용하지 않은 도구·서버가 열려 있다
  | "rate_limited" // 구독 한도 소진
  | "aborted" // 호출자가 중단했다
  | "failed"; // 그 밖의 실패

export type BrainEvent =
  | {
      type: "init";
      sessionId: string;
      /** 두뇌가 실제로 고른 모델 (별칭이 아니라 풀린 이름) */
      model: string;
      /**
       * 추론 강도. 요청한 값을 두뇌에 전달했고, 실행된 모델이 그 값을 지원한다고 두뇌가 답한 경우에만 그 값이다.
       * 요청하지 않았거나 지원 여부를 확인하지 못하면 null. (Claude 는 적용값 자체를 알려 주지 않는다.)
       */
      effort: EffortLevel | null;
      tools: string[];
      mcpServers: { name: string; status: string }[];
      skills: string[];
      /** 두뇌가 읽어 들인 플러그인. 두뇌 자체에 포함된(builtin) 것만 허용한다. */
      plugins: { name: string; builtin: boolean }[];
      /** 인증이 API 키가 아니라 로그인된 구독에서 왔는가 */
      usesApiKey: boolean;
    }
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; isError: boolean; text: string }
  | {
      type: "limits";
      status: "allowed" | "allowed_warning" | "rejected";
      window?: string;
      utilization?: number;
      resetsAt?: number;
    }
  | {
      type: "result";
      sessionId: string;
      text: string;
      denials: string[];
      /** 이 실행에서 실제로 호출된 모델들 */
      models: string[];
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number };
      costUsd?: number;
    }
  | { type: "error"; code: BrainErrorCode; message: string };

export interface BrainRunOptions {
  /** Dr.Co 전용 홈 폴더. 두뇌의 작업 디렉터리가 된다. 사용자 폴더가 아니다. */
  cwd: string;
  tools: BrainTool[];
  systemPrompt: string;
  /** 이어 갈 세션 ID */
  resume?: string;
  model?: string;
  effort?: EffortLevel;
  maxTurns?: number;
  signal?: AbortSignal;
  /** 이어 갈 수 없는 일회성 실행 */
  ephemeral?: boolean;
  /** 시험에서 환경 변수를 덮어쓸 때만 쓴다 (예: 빈 설정 폴더로 로그아웃 상태 만들기) */
  extraEnv?: Record<string, string>;
}

/** 구독 한도의 한 구간(예: 5시간, 7일). usedFraction 은 0~1 */
export interface LimitWindow {
  label: string;
  usedFraction: number;
  windowMinutes: number | null;
  /** 초기화 시각(Unix 초) */
  resetsAt: number | null;
}

/** 지금 구독의 남은 한도. 두뇌가 알려 준 값 그대로이며 Dr.Co 가 추정한 것이 아니다. */
export interface LimitsSnapshot {
  windows: LimitWindow[];
  /** 가장 많이 쓴 구간의 사용률(0~1) */
  maxUsed: number;
  /** 지금 한도에 막혀 있는가 */
  reached: boolean;
  plan: string | null;
  /** 이 값을 읽은 시각(ms) */
  at: number;
}

/** 두뇌 로그인을 사용자 대신 시작한 결과. 사용자가 브라우저에서 직접 승인한다. 자격 증명은 Dr.Co 가 다루지 않는다. */
export interface LoginHandle {
  /** 사용자가 열어서 로그인할 주소 */
  url: string;
  /** 주소에서 입력해야 하는 코드(기기 코드 방식일 때만) */
  code?: string;
  /** 로그인이 끝나거나 실패하거나 취소되면 이행된다 */
  done: Promise<{ success: boolean; error?: string }>;
  cancel(): void;
}

export interface BrainAdapter {
  readonly id: BrainId;
  /**
   * 두뇌가 끌 수 없는 내장 도구 중, 사용자의 파일·계정·네트워크에 닿지 못해 허용하는 이름들.
   * 잠금 검사가 이 이름은 위반으로 보지 않는다. 도구를 통째로 제거할 수 있는 두뇌(Claude)는 빈 목록이다.
   */
  readonly inertTools: readonly string[];
  /** 설치·로그인 상태. 자격증명을 읽지 않고 공식 CLI 의 상태 명령만 쓴다. */
  checkLogin(extraEnv?: Record<string, string>): Promise<LoginState>;
  /** 남은 한도. 두뇌가 조회를 지원하면 지금 값을, 아니면 마지막으로 알려 준 값을(없으면 null) 돌려준다. */
  readLimits?(extraEnv?: Record<string, string>): Promise<LimitsSnapshot | null>;
  /** 로그인 위임. 사용자가 열 주소를 돌려주고 끝나기를 기다린다. 지원하지 않으면 없다. */
  startLogin?(extraEnv?: Record<string, string>): Promise<LoginHandle>;
  run(prompt: string, options: BrainRunOptions): AsyncGenerator<BrainEvent, void>;
}

/** 두뇌가 보는 도구 이름 */
export const TOOL_PREFIX = "mcp__drco__";
export const toolFullName = (name: string): string => `${TOOL_PREFIX}${name}`;

/**
 * 잠금 검사. 초기화 정보의 도구·서버가 Dr.Co 것뿐인지 확인한다.
 * 옵션이 바뀌거나 두뇌 버전이 올라가도 잠금이 풀린 채로 도는 일을 막는다.
 * 위반이 있으면 사유 목록을, 없으면 빈 배열을 돌려준다.
 */
export function findLockViolations(
  init: Extract<BrainEvent, { type: "init" }>,
  allowedTools: string[],
  inertTools: readonly string[] = [],
): string[] {
  const out: string[] = [];
  const allowed = new Set(allowedTools.map(toolFullName));
  const inert = new Set(inertTools);
  for (const t of init.tools) {
    if (inert.has(t)) continue;
    if (!t.startsWith(TOOL_PREFIX)) out.push(`허용하지 않은 도구: ${t}`);
    else if (!allowed.has(t)) out.push(`등록하지 않은 Dr.Co 도구: ${t}`);
  }
  for (const s of init.mcpServers) {
    if (s.name !== "drco") out.push(`허용하지 않은 MCP 서버: ${s.name}`);
  }
  for (const p of init.plugins) {
    if (!p.builtin) out.push(`허용하지 않은 플러그인: ${p.name}`);
  }
  if (init.usesApiKey) out.push("구독 로그인이 아니라 API 키로 실행되고 있다");
  return out;
}

/** `limits` 이벤트·조회 결과를 한 모양으로 만든다 */
export function snapshotOf(windows: LimitWindow[], opts: { reached?: boolean; plan?: string | null; at?: number } = {}): LimitsSnapshot {
  const maxUsed = windows.reduce((m, w) => Math.max(m, w.usedFraction), 0);
  return { windows, maxUsed, reached: opts.reached ?? maxUsed >= 1, plan: opts.plan ?? null, at: opts.at ?? Date.now() };
}
