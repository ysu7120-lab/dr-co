import { execFile } from "node:child_process";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import type { Options, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  findLockViolations,
  toolFullName,
  type BrainAdapter,
  type BrainEvent,
  type BrainRunOptions,
  type BrainTool,
  type EffortLevel,
  type LimitWindow,
  type LimitsSnapshot,
  type LoginState,
  snapshotOf,
} from "./brain.js";
import { findClaudeExecutable } from "./claude-executable.js";

/** Claude 가 기본으로 가진 내장 도구. 이중 차단용 목록이며, 1차 차단은 `tools: []` 이다. */
const BUILTIN_TOOLS = [
  "Agent", "Task", "Bash", "PowerShell", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep",
  "WebFetch", "WebSearch", "Skill", "ToolSearch", "Monitor", "EndConversation",
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger",
  "EnterWorktree", "ExitWorktree", "Workflow", "SendMessage", "PushNotification",
];

/**
 * 자식 프로세스 환경.
 * - API 키가 있으면 구독 로그인보다 먼저 쓰인다(공식 문서). 지워서 구독으로 실행되게 한다.
 * - claude.ai 커넥터와 IDE 연동은 끈다.
 * 값이 undefined 이면 SDK 가 그 변수를 제거한다.
 */
export function buildClaudeEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    ...process.env,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ...extra,
  };
}

function cleanEnv(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * 저장된 대화 세션 번호에서 Claude 가 이어 갈 수 있는 것만 돌려준다. 이전 버전은 두뇌 이름을 앞에 붙여 저장했다:
 * "claude:…" 은 이어 가고, 다른 두뇌("gpt:…"·"gemini:…")의 것은 이어 가지 않고 새로 시작한다.
 */
export function claudeSession(saved: string | undefined): string | undefined {
  const m = /^([a-z]+):(.*)$/s.exec(saved ?? "");
  return m ? (m[1] === "claude" && m[2] ? m[2] : undefined) : saved || undefined;
}

export class ClaudeAdapter implements BrainAdapter {
  readonly id = "claude" as const;
  readonly inertTools: readonly string[] = [];
  private loginOkUntil = 0;

  constructor(private readonly executable: string | null = findClaudeExecutable()) {}

  private lastLimits = new Map<string, LimitWindow>();
  private lastLimitsAt = 0;
  private limitsRejected = false;

  /** Claude 는 한도를 따로 조회하는 방법이 없고 실행 중에만 알려 준다. 마지막으로 알려 준 값을 돌려준다(없으면 null). */
  async readLimits(): Promise<LimitsSnapshot | null> {
    if (this.lastLimits.size === 0 && !this.limitsRejected) return null;
    return snapshotOf([...this.lastLimits.values()], { reached: this.limitsRejected, at: this.lastLimitsAt });
  }

  private noteLimits(ev: Extract<BrainEvent, { type: "limits" }>): void {
    const label = ev.window === "five_hour" ? "5시간" : ev.window === "seven_day" ? "7일" : ev.window ?? "한도";
    this.limitsRejected = ev.status === "rejected";
    this.lastLimitsAt = Date.now();
    if (typeof ev.utilization === "number") this.lastLimits.set(label, { label, usedFraction: ev.utilization, windowMinutes: null, resetsAt: ev.resetsAt ?? null });
  }

  async checkLogin(extraEnv: Record<string, string> = {}): Promise<LoginState> {
    if (!this.executable) {
      return { state: "not_installed", reason: "claude 실행 파일을 찾지 못했다" };
    }
    const env = cleanEnv(buildClaudeEnv(extraEnv));
    return new Promise<LoginState>((resolve) => {
      execFile(
        this.executable!,
        ["auth", "status"],
        { env, windowsHide: true, timeout: 20_000, encoding: "utf8", shell: this.executable!.toLowerCase().endsWith(".cmd") },
        (err, stdout) => {
          // 로그인 여부는 종료 코드로 판단한다(공식 문서: 로그인 0, 아니면 1).
          const code = err ? ((err as NodeJS.ErrnoException & { code?: number | string }).code ?? 1) : 0;
          let info: { authMethod?: string; subscriptionType?: string; loginExpiresAt?: string | null } = {};
          try {
            info = JSON.parse(stdout);
          } catch {
            /* 출력이 JSON 이 아니면 종료 코드만 쓴다 */
          }
          if (code === 0 && info.authMethod && info.authMethod !== "none") {
            resolve({
              state: "ready",
              method: info.authMethod,
              plan: info.subscriptionType,
              expiresAt: info.loginExpiresAt ?? undefined,
            });
          } else if (code === 0 || code === 1) {
            resolve({ state: "login_required", reason: "claude 에 로그인되어 있지 않다" });
          } else {
            resolve({ state: "error", message: `claude auth status 실패(code=${String(code)}): ${err?.message ?? ""}` });
          }
        },
      );
    });
  }

  async *run(prompt: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    if (!this.executable) {
      yield { type: "error", code: "login_required", message: "claude 가 설치되어 있지 않다" };
      return;
    }
    // 로그인 선검사. 통과하면 잠시 다시 확인하지 않는다.
    if (Date.now() >= this.loginOkUntil || o.extraEnv) {
      const st = await this.checkLogin(o.extraEnv);
      if (st.state === "login_required" || st.state === "not_installed") {
        yield { type: "error", code: "login_required", message: st.reason };
        return;
      }
      if (st.state === "ready" && !o.extraEnv) this.loginOkUntil = Date.now() + 5 * 60_000;
    }

    const resume = claudeSession(o.resume);
    const readTools = o.tools.filter((t) => t.access === "read");
    const server = createSdkMcpServer({
      name: "drco",
      version: "0.0.1",
      tools: o.tools.map((t) => wrapTool(t)),
    });
    const controller = new AbortController();
    o.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    const stderrLines: string[] = [];

    const options: Options = {
      pathToClaudeCodeExecutable: this.executable,
      cwd: o.cwd,
      env: buildClaudeEnv(o.extraEnv),
      // 잠금: 내장 도구 제거 + 사용자 설정·MCP·스킬·플러그인 차단
      tools: [],
      disallowedTools: BUILTIN_TOOLS,
      settingSources: [],
      strictMcpConfig: true,
      skills: [],
      plugins: [],
      mcpServers: { drco: server },
      allowedTools: readTools.map((t) => toolFullName(t.name)),
      permissionMode: "dontAsk",
      systemPrompt: o.systemPrompt,
      persistSession: !o.ephemeral,
      abortController: controller,
      stderr: (s: string) => {
        if (stderrLines.length < 50) stderrLines.push(s);
      },
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}),
      ...(resume ? { resume } : {}),
    };

    const toolNames = o.tools.map((t) => t.name);
    try {
      const q = query({ prompt, options });
      for await (const msg of q) {
        for (const ev of mapMessage(msg)) {
          if (ev.type === "limits") this.noteLimits(ev);
          if (ev.type === "init") {
            ev.effort = await confirmEffort(q, ev.model, o.effort);
            const bad = findLockViolations(ev, toolNames);
            if (bad.length > 0) {
              controller.abort();
              yield ev;
              yield { type: "error", code: "lock_violation", message: bad.join("; ") };
              return;
            }
          }
          yield ev;
        }
      }
    } catch (e) {
      if (controller.signal.aborted) {
        yield { type: "error", code: "aborted", message: "중단됨" };
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      const tail = stderrLines.join("").slice(-400);
      if (/auth|login|credential|401/i.test(message + tail)) {
        yield { type: "error", code: "login_required", message };
      } else {
        yield { type: "error", code: "failed", message: tail ? `${message} | ${tail}` : message };
      }
    }
  }
}

/** 요청한 추론 강도를 실행된 모델이 지원하는지 두뇌에 물어 확인한다. 토큰을 쓰지 않는 제어 요청이다. */
async function confirmEffort(q: Query, model: string, requested: EffortLevel | undefined): Promise<EffortLevel | null> {
  if (!requested) return null;
  try {
    const info = (await q.supportedModels()).find((m) => m.resolvedModel === model || m.value === model);
    return info?.supportedEffortLevels?.includes(requested) ? requested : null;
  } catch {
    return null;
  }
}

function wrapTool(t: BrainTool) {
  return tool(t.name, t.description, t.input, async (args) => {
    const r = await t.run(args as Record<string, unknown>);
    return { content: [{ type: "text" as const, text: r.text }], isError: r.isError ?? false };
  });
}

type ContentBlock = { type: string; [k: string]: unknown };

/** SDK 메시지 하나를 Dr.Co 이벤트로 바꾼다. 순수 함수라 단독으로 시험할 수 있다. */
export function mapMessage(msg: SDKMessage): BrainEvent[] {
  const m = msg as unknown as Record<string, any>;
  switch (m.type) {
    case "system": {
      if (m.subtype !== "init") return [];
      return [
        {
          type: "init",
          sessionId: String(m.session_id ?? ""),
          model: String(m.model ?? ""),
          effort: null,
          tools: [...(m.tools ?? [])],
          mcpServers: (m.mcp_servers ?? []).map((s: any) => ({ name: String(s.name), status: String(s.status) })),
          skills: [...(m.skills ?? [])],
          plugins: (m.plugins ?? []).map((p: any) => ({ name: String(p.name), builtin: p.path === "builtin" })),
          usesApiKey: m.apiKeySource === "ANTHROPIC_API_KEY" || m.apiKeySource === "apiKeyHelper",
        },
      ];
    }
    case "assistant": {
      const out: BrainEvent[] = [];
      if (m.error === "authentication_failed" || m.error === "oauth_org_not_allowed") {
        out.push({ type: "error", code: "login_required", message: String(m.error) });
      } else if (m.error === "rate_limit") {
        out.push({ type: "error", code: "rate_limited", message: "구독 한도에 도달했다" });
      }
      for (const b of (m.message?.content ?? []) as ContentBlock[]) {
        if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
          out.push({ type: "text", text: b.text });
        } else if (b.type === "tool_use") {
          out.push({ type: "tool_call", id: String(b.id), name: String(b.name), input: b.input });
        }
      }
      return out;
    }
    case "user": {
      const content = m.message?.content;
      if (!Array.isArray(content)) return [];
      const out: BrainEvent[] = [];
      for (const b of content as ContentBlock[]) {
        if (b.type !== "tool_result") continue;
        const c = b.content;
        const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join("") : "";
        out.push({ type: "tool_result", id: String(b.tool_use_id), isError: b.is_error === true, text });
      }
      return out;
    }
    case "rate_limit_event": {
      const i = m.rate_limit_info ?? {};
      return [
        {
          type: "limits",
          status: i.status,
          ...(i.rateLimitType ? { window: String(i.rateLimitType) } : {}),
          ...(typeof i.utilization === "number" ? { utilization: i.utilization } : {}),
          ...(typeof i.resetsAt === "number" ? { resetsAt: i.resetsAt } : {}),
        },
      ];
    }
    case "result": {
      const u = m.usage ?? {};
      if (m.subtype === "success" && !m.is_error) {
        return [
          {
            type: "result",
            sessionId: String(m.session_id ?? ""),
            text: String(m.result ?? ""),
            denials: ((m.permission_denials ?? []) as any[]).map((d) => String(d.tool_name)),
            models: Object.keys(m.modelUsage ?? {}),
            usage: {
              inputTokens: u.input_tokens ?? 0,
              outputTokens: u.output_tokens ?? 0,
              cacheReadTokens: u.cache_read_input_tokens ?? 0,
              cacheCreateTokens: u.cache_creation_input_tokens ?? 0,
            },
            ...(typeof m.total_cost_usd === "number" ? { costUsd: m.total_cost_usd } : {}),
          },
        ];
      }
      const detail = Array.isArray(m.errors) ? m.errors.join("; ") : String(m.result ?? m.subtype);
      const auth = /authenticat|log ?in|credential/i.test(detail);
      return [{ type: "error", code: auth ? "login_required" : "failed", message: detail }];
    }
    default:
      return [];
  }
}
