import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AsyncQueue } from "./async-queue.js";
import {
  findLockViolations,
  toolFullName,
  type BrainAdapter,
  type BrainEvent,
  type BrainRunOptions,
  type BrainTool,
  type EffortLevel,
  type LimitsSnapshot,
  type LoginHandle,
  type LoginState,
  snapshotOf,
} from "./brain.js";
import { defaultCodexHome, findCodexExecutable } from "./codex-executable.js";
import { CodexRpc } from "./codex-rpc.js";
import { toJsonSchema } from "./tool-schema.js";

/**
 * 끈다: 사용자 PC 의 파일·셸·브라우저·계정 연동에 닿는 기능들.
 * Windows 의 codex 샌드박스는 읽기를 작업 폴더로 가둘 수 없다(`:root` 읽기 권한이 필수).
 * 그래서 샌드박스가 아니라 도구 자체를 제거한다. (4단계 확인)
 */
const LOCK_FEATURES = [
  "shell_tool", "unified_exec", "view_image", "apps", "plugins", "hooks", "goals", "image_generation",
  "browser_use", "computer_use", "in_app_browser", "sleep_tool", "tool_suggest", "multi_agent",
];
/**
 * 기능 끄기로는 막히지 않는 것들(설정 값). 웹 검색은 `--disable` 목록에 없고, 끄지 않으면 모델이 검색어에
 * 사용자의 파일 내용을 실어 밖으로 보낼 수 있다(16단계 점검에서 실제로 검색이 실행되는 것을 확인했다).
 */
const LOCK_CONFIG = ['web_search="disabled"'];
const LOCK_ARGS = [...LOCK_FEATURES.flatMap((f) => ["--disable", f]), ...LOCK_CONFIG.flatMap((c) => ["-c", c])];

/**
 * 끌 수 없지만 사용자의 파일·계정·네트워크에 닿지 못하는 내장 도구.
 * - functions.exec: 파일·네트워크 없는 JavaScript 격리 실행기
 * - apply_patch: 쓰기 전용. 읽기 전용 샌드박스와 승인 거부로 실행되지 않는다
 * - collaboration.*: 같은 제한을 물려받는 하위 에이전트
 * - mcp 자원 조회: MCP 서버가 0개라 비어 있다(잠금 검사가 서버 0개를 확인한다)
 */
export const CODEX_INERT_TOOLS = [
  "functions.exec", "functions.wait", "functions.request_user_input", "functions.request_user_input_async",
  "functions.send_message_to_user_async", "clock.sleep", "clock__curr_time",
  "collaboration.followup_task", "collaboration.interrupt_agent", "collaboration.list_agents",
  "collaboration.send_message", "collaboration.spawn_agent", "collaboration.wait_agent",
  "apply_patch", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
] as const;

/** codex 는 동적 도구 이름이 `mcp__` 로 시작하는 것을 예약해 두었다(4단계 확인). 안에서는 `drco__` 를 쓰고, 밖으로는 공통 이름(`mcp__drco__`)으로 바꿔 내보낸다. */
const CODEX_PREFIX = "drco__";
const toCodexName = (name: string): string => `${CODEX_PREFIX}${name}`;
const fromCodexName = (codexName: string): string =>
  codexName.startsWith(CODEX_PREFIX) ? toolFullName(codexName.slice(CODEX_PREFIX.length)) : codexName;

/**
 * 제품 코드는 모델을 등급 이름(haiku·sonnet·opus)으로 고른다. GPT 에서는 같은 등급의 모델로 바꿔 쓴다.
 * 등급 대응: 작고 빠른 것(Luna) ↔ haiku, 일상 작업용(Sol) ↔ sonnet, 가장 강한 것(Astra) ↔ opus.
 * 구체적인 이름(gpt-…)을 주면 그대로 쓴다.
 */
export const CODEX_TIER_MODELS: Record<string, string> = { haiku: "gpt-6-luna", sonnet: "gpt-6.2-sol", opus: "gpt-6.3-astra" };
const resolveModel = (m: string | undefined): string | undefined => (m ? CODEX_TIER_MODELS[m] ?? m : undefined);

/** 이런 항목이 성공하면 잠금이 뚫린 것이다. */
const FORBIDDEN_ITEMS = new Set(["commandExecution", "fileChange", "webSearch", "imageView", "imageGeneration"]);
/**
 * 승인 정책(거절)이 막아 주지 못하는 항목. 이 항목은 시작되는 순간 잠금 위반이다(끝나기를 기다리지 않는다:
 * 검색어는 시작할 때 이미 밖으로 나간다).
 */
const UNGATED_ITEMS = new Set(["webSearch", "imageView", "imageGeneration"]);

/** 일회성 실행의 스레드를 이만큼 지난 뒤에 지운다(같은 질문 안에서 한 번 더 이어 갈 수 있도록 바로 지우지 않는다) */
const DISPOSABLE_TTL_MS = 10 * 60_000;

export interface CodexAdapterOptions {
  executable?: string | null;
  /** Dr.Co 가 관리하는 codex 홈. 사용자의 ~/.codex 가 아니다. */
  codexHome?: string;
  /** 더 꺼 볼 기능(실험용). 잠금 검사의 기준 자료(debug prompt-input)에도 같은 값이 들어간다 */
  disableFeatures?: string[];
}

function codexEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home, ...extra };
  delete env.OPENAI_API_KEY; // 구독이 아니라 API 키로 실행되는 것을 막는다
  delete env.CODEX_API_KEY;
  return env;
}

export class CodexAdapter implements BrainAdapter {
  readonly id = "gpt" as const;
  readonly inertTools: readonly string[] = CODEX_INERT_TOOLS;
  private readonly executable: string | null;
  private readonly home: string;
  private probed: { home: string; names: string[] } | null = null;
  private readonly lockArgs: string[];

  constructor(opts: CodexAdapterOptions = {}) {
    this.executable = opts.executable === undefined ? findCodexExecutable() : opts.executable;
    this.home = opts.codexHome ?? defaultCodexHome();
    this.lockArgs = [...LOCK_ARGS, ...(opts.disableFeatures ?? []).flatMap((f) => ["--disable", f])];
  }

  async checkLogin(extraEnv: Record<string, string> = {}): Promise<LoginState> {
    if (!this.executable) return { state: "not_installed", reason: "codex 실행 파일을 찾지 못했다" };
    const home = extraEnv.CODEX_HOME ?? this.home;
    mkdirSync(home, { recursive: true });
    return new Promise<LoginState>((resolve) => {
      execFile(
        this.executable!,
        ["login", "status"],
        { env: codexEnv(home, extraEnv), windowsHide: true, timeout: 20_000, encoding: "utf8" },
        (err, stdout, stderr) => {
          const out = `${stdout}\n${stderr}`;
          if (!err && /logged in/i.test(out)) {
            resolve({ state: "ready", method: /chatgpt/i.test(out) ? "chatgpt" : /api key/i.test(out) ? "api_key" : "unknown" });
          } else if (/not logged in/i.test(out) || (err && (err as NodeJS.ErrnoException & { code?: number }).code === 1)) {
            resolve({ state: "login_required", reason: "codex 에 로그인되어 있지 않다" });
          } else {
            resolve({ state: "error", message: `codex login status 실패: ${err?.message ?? out.slice(0, 200)}` });
          }
        },
      );
    });
  }

  /**
   * 구독의 남은 한도(5시간·7일 구간). 토큰을 쓰지 않는다. 로그인이 안 되어 있으면 null.
   * `account/rateLimits/read` 는 계정 상태만 읽는다.
   */
  async readLimits(extraEnv: Record<string, string> = {}): Promise<LimitsSnapshot | null> {
    if (!this.executable) return null;
    const home = extraEnv.CODEX_HOME ?? this.home;
    const rpc = CodexRpc.start(this.executable, this.lockArgs, codexEnv(home, extraEnv));
    rpc.setHandlers({ request: async () => ({}), notification: () => {} });
    const timer = setTimeout(() => rpc.close(), 30_000);
    try {
      await rpc.request("initialize", { clientInfo: { name: "drco", title: "Dr.Co", version: "0.0.1" }, capabilities: { experimentalApi: true } });
      rpc.notify("initialized");
      const r = await rpc.request("account/rateLimits/read", {});
      const snap = r?.rateLimitsByLimitId?.codex ?? r?.rateLimits;
      if (!snap) return null;
      const label = (mins: number | null | undefined): string =>
        mins === 300 ? "5시간" : mins === 10080 ? "7일" : mins ? (mins % 1440 === 0 ? `${mins / 1440}일` : mins % 60 === 0 ? `${mins / 60}시간` : `${mins}분`) : "한도";
      const windows = [snap.primary, snap.secondary]
        .filter((w): w is { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null } => !!w && typeof w.usedPercent === "number")
        .map((w) => ({ label: label(w.windowDurationMins), usedFraction: Math.min(1, Math.max(0, w.usedPercent / 100)), windowMinutes: w.windowDurationMins ?? null, resetsAt: w.resetsAt ?? null }));
      return snapshotOf(windows, { reached: r?.ordinaryUsageAllowed === false || !!snap.rateLimitReachedType, plan: snap.planType ?? null });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      rpc.close();
    }
  }

  /**
   * 로그인 위임: codex 가 로그인 주소를 만들고, 사용자가 브라우저에서 승인하면 Dr.Co 전용 홈에 로그인이 저장된다.
   * Dr.Co 는 주소를 보여 줄 뿐 자격 증명·토큰을 읽거나 입력하지 않는다. 10분 안에 끝나지 않으면 취소한다.
   */
  async startLogin(extraEnv: Record<string, string> = {}): Promise<LoginHandle> {
    if (!this.executable) throw new Error("codex 가 설치되어 있지 않다");
    const home = extraEnv.CODEX_HOME ?? this.home;
    mkdirSync(home, { recursive: true });
    const rpc = CodexRpc.start(this.executable, this.lockArgs, codexEnv(home, extraEnv));
    let settle: (r: { success: boolean; error?: string }) => void = () => {};
    const done = new Promise<{ success: boolean; error?: string }>((res) => (settle = res));
    let loginId = "";
    const end = (r: { success: boolean; error?: string }) => {
      clearTimeout(timer);
      settle(r);
      setTimeout(() => rpc.close(), 500);
    };
    rpc.setHandlers({
      request: async () => ({}),
      notification: (method, p: any) => {
        if (method === "account/login/completed" && (!loginId || !p.loginId || p.loginId === loginId)) {
          end(p.success ? { success: true } : { success: false, error: String(p.error ?? "로그인이 완료되지 않았다") });
        }
      },
    });
    const timer = setTimeout(() => cancel(), 10 * 60_000);
    const cancel = () => {
      if (loginId) void rpc.request("account/login/cancel", { loginId }).catch(() => {});
      end({ success: false, error: "취소됨" });
    };
    try {
      await rpc.request("initialize", { clientInfo: { name: "drco", title: "Dr.Co", version: "0.0.1" }, capabilities: { experimentalApi: true } });
      rpc.notify("initialized");
      const r = await rpc.request("account/login/start", { type: "chatgpt" });
      if (!r?.authUrl) throw new Error("로그인 주소를 받지 못했다");
      loginId = String(r.loginId ?? "");
      return { url: String(r.authUrl), done, cancel };
    } catch (e) {
      clearTimeout(timer);
      rpc.close();
      throw e;
    }
  }

  private disposableFile(home: string): string {
    return join(home, "drco-disposable.json");
  }
  private readDisposable(home: string): { id: string; at: number }[] {
    try {
      const f = this.disposableFile(home);
      return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { id: string; at: number }[]) : [];
    } catch {
      return [];
    }
  }
  private markDisposable(home: string, id: string): void {
    try {
      writeFileSync(this.disposableFile(home), JSON.stringify([...this.readDisposable(home), { id, at: Date.now() }]));
    } catch {
      /* 정리 목록을 못 써도 실행은 계속한다 */
    }
  }
  /** 일회성 실행이 남긴 스레드 중 오래된 것을 지운다. 실패해도 실행에 영향이 없다. */
  private async sweepDisposable(rpc: CodexRpc, home: string): Promise<void> {
    const all = this.readDisposable(home);
    const keep: { id: string; at: number }[] = [];
    for (const d of all) {
      if (Date.now() - d.at < DISPOSABLE_TTL_MS) { keep.push(d); continue; }
      try {
        await rpc.request("thread/delete", { threadId: d.id });
      } catch (e) {
        if (!/not found|no rollout|unknown thread/i.test(String(e))) keep.push({ ...d, at: Date.now() - DISPOSABLE_TTL_MS + 60_000 }); // 못 지웠으면 1분 뒤 다시
      }
    }
    try {
      if (keep.length !== all.length) writeFileSync(this.disposableFile(home), JSON.stringify(keep));
    } catch {
      /* 무시 */
    }
  }

  /** 모델에게 보이는 도구 이름을 토큰 없이 조회한다. 잠금 검사의 기준 자료다. */
  private probeTools(home: string): Promise<string[]> {
    if (this.probed?.home === home) return Promise.resolve(this.probed.names);
    return new Promise((resolve, reject) => {
      execFile(
        this.executable!,
        ["debug", "prompt-input", ...this.lockArgs, "probe"],
        { env: codexEnv(home), windowsHide: true, timeout: 60_000, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => {
          if (err) return reject(new Error(`codex debug prompt-input 실패: ${err.message}`));
          try {
            const names = parseToolNames(JSON.parse(stdout));
            this.probed = { home, names };
            resolve(names);
          } catch (e) {
            reject(new Error(`도구 목록을 읽지 못했다: ${String(e)}`));
          }
        },
      );
    });
  }

  async *run(prompt: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    if (!this.executable) {
      yield { type: "error", code: "login_required", message: "codex 가 설치되어 있지 않다" };
      return;
    }
    const home = o.extraEnv?.CODEX_HOME ?? this.home;
    o = { ...o, model: resolveModel(o.model) };
    const login = await this.checkLogin(o.extraEnv);
    if (login.state === "login_required" || login.state === "not_installed") {
      yield { type: "error", code: "login_required", message: login.reason };
      return;
    }
    if (login.state === "error") {
      yield { type: "error", code: "failed", message: login.message };
      return;
    }

    const queue = new AsyncQueue<BrainEvent>();
    const rpc = CodexRpc.start(this.executable, this.lockArgs, codexEnv(home, o.extraEnv));
    const byName = new Map(o.tools.map((t) => [toCodexName(t.name), t] as const));
    const denials: string[] = [];
    const modelsSeen = new Set<string>();
    let threadId = "";
    let turnId = "";
    let lastAgentText = "";
    let finalAnswer = "";
    let usageBase: { in: number; out: number; cache: number } | null = null;
    let usageNow = { in: 0, out: 0, cache: 0 };
    let finished = false;
    const finish = (ev: BrainEvent) => {
      if (finished) return;
      finished = true;
      queue.push(ev);
      queue.close();
    };

    rpc.setHandlers({
      request: async (method, params) => {
        switch (method) {
          case "item/tool/call":
            return runDynamicTool(byName, params, denials);
          case "item/commandExecution/requestApproval":
          case "item/fileChange/requestApproval":
            return { decision: "decline" };
          case "applyPatchApproval":
          case "execCommandApproval":
            return { decision: "denied" };
          case "item/permissions/requestApproval":
            return { permissions: {}, scope: "turn" };
          case "item/tool/requestUserInput":
            return { answers: {} };
          case "mcpServer/elicitation/request":
            return { action: "decline" };
          default:
            throw new Error(`처리하지 않는 요청: ${method}`);
        }
      },
      notification: (method, p: any) => {
        switch (method) {
          case "item/started": {
            const it = p.item;
            if (it?.type === "dynamicToolCall") {
              queue.push({ type: "tool_call", id: String(it.id), name: fromCodexName(String(it.tool)), input: it.arguments });
            } else if (it && FORBIDDEN_ITEMS.has(it.type)) {
              queue.push({ type: "tool_call", id: String(it.id), name: String(it.type), input: it.command ?? it });
              if (UNGATED_ITEMS.has(it.type)) {
                finish({ type: "error", code: "lock_violation", message: `허용하지 않은 도구가 시작됐다: ${String(it.type)}` });
                void rpc.request("turn/interrupt", { threadId, turnId }).catch(() => {});
              }
            }
            break;
          }
          case "item/completed": {
            const it = p.item;
            if (!it) break;
            if (it.type === "dynamicToolCall") {
              const text = (it.contentItems ?? []).map((c: any) => c?.text ?? "").join("");
              queue.push({ type: "tool_result", id: String(it.id), isError: it.success !== true, text });
            } else if (FORBIDDEN_ITEMS.has(it.type)) {
              const ok = it.status === "completed";
              queue.push({ type: "tool_result", id: String(it.id), isError: !ok, text: String(it.aggregatedOutput ?? it.status ?? "") });
              if (ok) {
                finish({ type: "error", code: "lock_violation", message: `허용하지 않은 도구가 성공했다: ${String(it.type)}` });
                void rpc.request("turn/interrupt", { threadId, turnId }).catch(() => {});
              }
            } else if (it.type === "agentMessage" && typeof it.text === "string") {
              queue.push({ type: "text", text: it.text });
              lastAgentText = it.text;
              if (it.phase === "final_answer") finalAnswer = it.text;
            }
            break;
          }
          case "thread/tokenUsage/updated": {
            const t = p.tokenUsage;
            if (!t) break;
            if (!usageBase) {
              usageBase = {
                in: t.total.inputTokens - t.last.inputTokens,
                out: t.total.outputTokens - t.last.outputTokens,
                cache: t.total.cachedInputTokens - t.last.cachedInputTokens,
              };
            }
            usageNow = { in: t.total.inputTokens, out: t.total.outputTokens, cache: t.total.cachedInputTokens };
            break;
          }
          case "model/rerouted":
            if (typeof p.toModel === "string") modelsSeen.add(p.toModel);
            break;
          case "account/rateLimits/updated": {
            const r = p.rateLimits?.primary;
            if (r) {
              queue.push({
                type: "limits",
                status: r.usedPercent >= 100 ? "rejected" : r.usedPercent >= 80 ? "allowed_warning" : "allowed",
                window: `${String(r.windowDurationMins)}min`,
                utilization: r.usedPercent / 100,
                resetsAt: r.resetsAt,
              });
            }
            break;
          }
          case "error": {
            if (p.willRetry) break;
            const info = p.error?.codexErrorInfo;
            const code = info === "unauthorized" ? "login_required" : info === "usageLimitExceeded" || info === "rateLimitExceeded" ? "rate_limited" : "failed";
            finish({ type: "error", code, message: String(p.error?.message ?? "오류") });
            break;
          }
          case "turn/completed": {
            const turn = p.turn ?? {};
            if (turn.status === "interrupted" && finished) break;
            if (turn.status === "failed") {
              finish({ type: "error", code: "failed", message: String(turn.error?.message ?? "턴이 실패했다") });
              break;
            }
            if (turn.status === "interrupted") {
              finish({ type: "error", code: "aborted", message: "중단됨" });
              break;
            }
            const base = usageBase ?? { in: 0, out: 0, cache: 0 };
            const inputAll = usageNow.in - base.in;
            const cached = usageNow.cache - base.cache;
            finish({
              type: "result",
              sessionId: threadId,
              text: finalAnswer || lastAgentText,
              denials,
              models: [...modelsSeen],
              usage: {
                inputTokens: Math.max(0, inputAll - cached),
                outputTokens: usageNow.out - base.out,
                cacheReadTokens: cached,
                cacheCreateTokens: 0,
              },
            });
            break;
          }
        }
      },
    });

    const abort = () => {
      if (threadId && turnId) void rpc.request("turn/interrupt", { threadId, turnId }).catch(() => {});
      else {
        finish({ type: "error", code: "aborted", message: "중단됨" });
        rpc.close();
      }
    };
    o.signal?.addEventListener("abort", abort, { once: true });

    try {
      await rpc.request("initialize", {
        clientInfo: { name: "drco", title: "Dr.Co", version: "0.0.1" },
        capabilities: { experimentalApi: true },
      });
      rpc.notify("initialized");

      await this.sweepDisposable(rpc, home);
      const account = await rpc.request("account/read", {});
      if (!account?.account) {
        yield { type: "error", code: "login_required", message: "codex 계정이 없다" };
        return;
      }
      const usesApiKey = account.account.type !== "chatgpt";

      const dynamicTools = o.tools.map((t) => ({
        type: "function",
        name: toCodexName(t.name),
        description: t.description,
        inputSchema: toJsonSchema(t),
      }));
      const common = {
        cwd: o.cwd,
        approvalPolicy: "never",
        sandbox: "read-only",
        baseInstructions: o.systemPrompt,
        ...(o.model ? { model: o.model } : {}),
      };
      const started = o.resume
        ? await rpc.request("thread/resume", { threadId: o.resume, ...common, excludeTurns: true })
        // 일회성(ephemeral)으로 요청해도 스레드는 남겨 둔다. codex 의 ephemeral 스레드는 이어 갈 수 없어서(`no rollout found`),
        // 한 질문 안에서 근거를 다시 확인시키는 두 번째 호출이 실패하기 때문이다. 대신 일정 시간 뒤 지운다(sweepDisposable).
        : await rpc.request("thread/start", { ...common, dynamicTools, ephemeral: false });
      threadId = String(started.thread.id);
      if (o.ephemeral && !o.resume) this.markDisposable(home, threadId);
      const model = String(started.model ?? o.model ?? "");
      modelsSeen.add(model);

      // 잠금 검사: 모델에게 보이는 도구, MCP 서버, 인증 방식
      const [seen, mcp, modelList] = await Promise.all([
        this.probeTools(home),
        rpc.request("mcpServerStatus/list", {}),
        rpc.request("model/list", {}),
      ]);
      const effort = confirmEffort(modelList, model, o.effort);
      const init: Extract<BrainEvent, { type: "init" }> = {
        type: "init",
        sessionId: threadId,
        model,
        effort,
        tools: [...seen, ...o.tools.map((t) => toolFullName(t.name))],
        mcpServers: ((mcp?.data ?? []) as any[]).map((s) => ({ name: String(s.name), status: String(s.runtimeStatus ?? "unknown") })),
        skills: [],
        plugins: [],
        usesApiKey,
      };
      const bad = findLockViolations(init, o.tools.map((t) => t.name), this.inertTools);
      yield init;
      if (bad.length > 0) {
        yield { type: "error", code: "lock_violation", message: bad.join("; ") };
        return;
      }

      const turn = await rpc.request("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt }],
        ...(o.effort ? { effort: o.effort } : {}),
      });
      turnId = String(turn.turn?.id ?? "");
      if (o.signal?.aborted) abort();

      for await (const ev of queue.drain()) {
        yield ev;
        if (ev.type === "error" || ev.type === "result") break;
      }
    } catch (e) {
      if (o.signal?.aborted) {
        yield { type: "error", code: "aborted", message: "중단됨" };
      } else {
        const tail = rpc.stderrTail.join("").slice(-300);
        yield { type: "error", code: "failed", message: `${e instanceof Error ? e.message : String(e)}${tail ? ` | ${tail}` : ""}` };
      }
    } finally {
      o.signal?.removeEventListener("abort", abort);
      rpc.close();
    }
  }
}

/** 동적 도구 호출을 처리한다. 읽기 도구만 실행하고, 쓰기 도구는 승인 없이는 실행하지 않는다. */
async function runDynamicTool(byName: Map<string, BrainTool>, p: any, denials: string[]): Promise<unknown> {
  const name = String(p.tool);
  const tool = byName.get(name);
  const outward = fromCodexName(name);
  if (!tool) return { success: false, errorMessage: `알 수 없는 도구: ${name}` };
  if (tool.access !== "read") {
    denials.push(outward);
    return { success: false, errorMessage: "이 도구는 승인이 필요하다. 승인되지 않아 실행하지 않았다." };
  }
  try {
    const r = await tool.run((p.arguments ?? {}) as Record<string, unknown>);
    return { success: !r.isError, contentItems: [{ type: "inputText", text: r.text }] };
  } catch (e) {
    return { success: false, errorMessage: e instanceof Error ? e.message : String(e) };
  }
}

function confirmEffort(modelList: any, model: string, requested: EffortLevel | undefined): EffortLevel | null {
  if (!requested) return null;
  const m = ((modelList?.data ?? []) as any[]).find((x) => x.model === model || x.id === model);
  const levels = ((m?.supportedReasoningEfforts ?? []) as any[]).map((e) => (typeof e === "string" ? e : e?.reasoningEffort));
  return levels.includes(requested) ? requested : null;
}

/** `codex debug prompt-input` 출력에서 모델에게 보이는 도구 이름(최상위와 exec 안의 중첩)을 뽑는다. */
export function parseToolNames(prompt: unknown): string[] {
  const names = new Set<string>();
  const walk = (t: any, prefix: string) => {
    if (!t || typeof t !== "object") return;
    if (t.type === "namespace") {
      for (const x of t.tools ?? []) walk(x, `${prefix}${String(t.name)}.`);
      return;
    }
    if (t.name) names.add(`${prefix}${String(t.name)}`);
    const desc = typeof t.description === "string" ? t.description : "";
    for (const m of desc.matchAll(/^### `?([A-Za-z0-9_.]+)`?/gm)) if (m[1]) names.add(m[1]);
  };
  for (const item of prompt as any[]) {
    if (item?.type === "additional_tools") for (const t of item.tools ?? []) walk(t, "");
  }
  return [...names];
}
