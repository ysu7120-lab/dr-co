import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { AsyncQueue } from "./async-queue.js";
import {
  toolFullName,
  type BrainAdapter,
  type BrainEvent,
  type BrainRunOptions,
  type EffortLevel,
  type LimitsSnapshot,
  type LoginState,
  snapshotOf,
} from "./brain.js";
import { findAgyExecutable } from "./agy-executable.js";
import { startMcpServer } from "./mcp-http.js";

/**
 * 제품 코드는 모델을 등급 이름(haiku·sonnet·opus)으로 고른다. Gemini 에서는 같은 등급의 모델 계열로 바꿔 쓴다.
 * 이 계정(무료·Plus)에서 쓸 수 있는 것은 Helium 과 Hydrogen 이다. 슬러그는 `<계열>-<추론 강도>` 이다(예: gemini-helium-low).
 * 구체적인 이름(gemini-…)을 주면 그대로 쓴다.
 */
export const AGY_TIER_MODELS: Record<string, string> = { haiku: "gemini-helium", sonnet: "gemini-4-hydrogen", opus: "gemini-4-neon" };
const EFFORT_SLUG: Record<EffortLevel, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
const SLUG_EFFORT = /-(low|medium|high|xhigh)$/;

export function resolveAgyModel(model: string | undefined, effort: EffortLevel | undefined): { slug: string; effort: EffortLevel | null } {
  const base = AGY_TIER_MODELS[model ?? "sonnet"] ?? model ?? AGY_TIER_MODELS.sonnet!;
  const given = SLUG_EFFORT.exec(base)?.[1] as EffortLevel | undefined;
  if (given) return { slug: base, effort: given };
  const e = EFFORT_SLUG[effort ?? "medium"] as EffortLevel;
  return { slug: `${base}-${e}`, effort: e };
}

/**
 * 끌 수 없지만 사용자의 파일·계정·네트워크에 닿지 못하는 내장 도구(에이전트가 스스로 말한 도구 목록과 실행 기록으로 확인).
 * - list_resources / read_resource: MCP 자원 조회. 서버가 Dr.Co 하나뿐이고 자원이 없다.
 * - manage_task: 대화 안의 할 일 목록
 */
export const AGY_INERT_TOOLS = ["list_resources", "read_resource", "manage_task"] as const;
const MCP_NAME = "drco";
const MCP_STEP_PREFIX = `mcp_${MCP_NAME}_`;

/** 에이전트가 쓸 수 있는 파일·명령·웹 권한을 모두 거부한다. 도구 자체를 에이전트 정의에서 뺀 위에 겹치는 두 번째 방어다. */
const DENY_RULES = ["read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)"];

export interface AgyAdapterOptions {
  executable?: string | null;
}

function agyEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.GEMINI_API_KEY; // 구독이 아니라 API 키로 실행되는 것을 막는다
  delete env.GOOGLE_API_KEY;
  return env;
}

export class AgyAdapter implements BrainAdapter {
  readonly id = "gemini" as const;
  readonly inertTools: readonly string[] = AGY_INERT_TOOLS;
  private readonly executable: string | null;

  constructor(opts: AgyAdapterOptions = {}) {
    this.executable = opts.executable === undefined ? findAgyExecutable() : opts.executable;
  }

  /** `agy login --status`(로그인되어 있으면 종료 코드 0). 출력에는 계정 이메일이 들어 있어 읽지 않고 버린다. */
  async checkLogin(extraEnv: Record<string, string> = {}): Promise<LoginState> {
    if (!this.executable) return { state: "not_installed", reason: "agy 실행 파일을 찾지 못했다" };
    return new Promise<LoginState>((resolve) => {
      execFile(this.executable!, ["login", "--status"], { env: agyEnv(extraEnv), windowsHide: true, timeout: 20_000, encoding: "utf8" }, (err) => {
        if (!err) return resolve({ state: "ready", method: "google" });
        const code = (err as unknown as { code?: number | string }).code;
        if (code === 1) return resolve({ state: "login_required", reason: "agy 에 로그인되어 있지 않다" });
        resolve({ state: "error", message: `agy login --status 실패: ${err.message.slice(0, 160)}` });
      });
    });
  }

  /** `agy usage --json`: 토큰을 쓰지 않고 주간 한도의 남은 비율을 읽는다. */
  async readLimits(extraEnv: Record<string, string> = {}): Promise<LimitsSnapshot | null> {
    if (!this.executable) return null;
    return new Promise<LimitsSnapshot | null>((resolve) => {
      execFile(this.executable!, ["usage", "--json"], { env: agyEnv(extraEnv), windowsHide: true, timeout: 30_000, encoding: "utf8" }, (err, stdout) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(stdout) as { command?: { data?: { groups?: { buckets?: { window?: string; remaining_fraction?: number; reset_time?: string }[] }[] } } };
          const windows = (j.command?.data?.groups ?? [])
            .flatMap((g) => g.buckets ?? [])
            .filter((b) => typeof b.remaining_fraction === "number")
            .map((b) => ({
              label: b.window === "weekly" ? "7일" : b.window === "daily" ? "1일" : String(b.window ?? "한도"),
              usedFraction: Math.min(1, Math.max(0, 1 - (b.remaining_fraction as number))),
              windowMinutes: b.window === "weekly" ? 10080 : b.window === "daily" ? 1440 : null,
              resetsAt: b.reset_time ? Math.floor(Date.parse(b.reset_time) / 1000) : null,
            }));
          resolve(windows.length ? snapshotOf(windows, { plan: null }) : null);
        } catch {
          resolve(null);
        }
      });
    });
  }

  async *run(prompt: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    if (!this.executable) {
      yield { type: "error", code: "login_required", message: "agy 가 설치되어 있지 않다" };
      return;
    }
    const login = await this.checkLogin(o.extraEnv);
    if (login.state === "login_required" || login.state === "not_installed") {
      yield { type: "error", code: "login_required", message: login.reason };
      return;
    }
    if (login.state === "error") {
      yield { type: "error", code: "failed", message: login.message };
      return;
    }

    const model = resolveAgyModel(o.model, o.effort);
    mkdirSync(o.cwd, { recursive: true });
    const runsDir = join(o.cwd, "agy-runs");
    mkdirSync(runsDir, { recursive: true });
    // 실행마다 따로 만드는 작업 폴더: 에이전트 정의·MCP 설정·권한 규칙이 여기에만 있어 동시에 도는 실행끼리 섞이지 않는다.
    const dir = mkdtempSync(join(runsDir, "r-"));
    const mcp = await startMcpServer(MCP_NAME, o.tools);
    let child: ChildProcessWithoutNullStreams | null = null;
    const queue = new AsyncQueue<BrainEvent>();
    let finished = false;
    const finish = (ev: BrainEvent) => {
      if (finished) return;
      finished = true;
      queue.push(ev);
      queue.close();
      killTree(child);
    };
    const abort = () => finish({ type: "error", code: "aborted", message: "중단됨" });
    o.signal?.addEventListener("abort", abort, { once: true });

    try {
      mkdirSync(join(dir, ".agents", "agents", MCP_NAME), { recursive: true });
      writeFileSync(
        join(dir, ".agents", "agents", MCP_NAME, "agent.md"),
        `---\nname: ${MCP_NAME}\ndescription: Dr.Co brain (locked: only Dr.Co tools)\nexcludeDefaultComponents: true\ntools: []\n---\n${o.systemPrompt}\n`,
      );
      writeFileSync(
        join(dir, ".agents", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            [MCP_NAME]: {
              serverUrl: mcp.url,
              headers: { Authorization: `Bearer ${mcp.token}` },
              timeoutSeconds: 300,
              tools: Object.fromEntries(o.tools.map((t) => [t.name, { eager: true }])),
            },
          },
        }),
      );
      const settings = join(dir, "settings.json");
      writeFileSync(settings, JSON.stringify({ permissions: { allow: [`mcp(${MCP_NAME}/*)`], deny: DENY_RULES } }));

      const args = [
        "--agent", MCP_NAME, "--settings", settings, "--model", model.slug, "--disable-slash-commands",
        "--input-format", "stream-json", "--output-format", "stream-json",
        ...(o.resume ? ["--conversation", o.resume] : []),
      ];
      child = spawn(this.executable, args, { cwd: dir, env: agyEnv(o.extraEnv), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const stderrTail: string[] = [];
      child.stderr.on("data", (d: Buffer) => { stderrTail.push(d.toString()); if (stderrTail.length > 30) stderrTail.shift(); });
      child.on("error", (e) => finish({ type: "error", code: "failed", message: `agy 를 실행하지 못했다: ${e.message}` }));
      child.on("exit", (code) => {
        if (!finished) finish({ type: "error", code: "failed", message: `agy 가 결과 없이 종료됐다(code=${String(code)}) ${stderrTail.join("").slice(-300)}` });
      });
      child.stdin.write(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
      child.stdin.end();

      let sessionId = o.resume ?? "";
      let turnText = "";
      const stepText = new Map<number, string>();
      const seenTool = new Set<number>();
      const modelsSeen = new Set<string>();
      createInterface({ input: child.stdout }).on("line", (line) => {
        let e: any;
        try { e = JSON.parse(line); } catch { return; }
        if (e.event === "init") {
          sessionId = String(e.conversation_id ?? sessionId);
          const m = String(e.init?.model ?? model.slug);
          modelsSeen.add(m);
          // 잠금: 이 에이전트가 쓸 수 있는 도구는 에이전트 정의(`tools: []`)와 Dr.Co MCP 서버가 정한다. init.tools 에는 에이전트가
          // 아니라 기본 도구 목록이 그대로 나오므로(5장) 믿지 않고, 실행 중 도구 단계를 지켜 본다.
          queue.push({
            type: "init", sessionId, model: m, effort: model.effort,
            tools: o.tools.map((t) => toolFullName(t.name)),
            mcpServers: [{ name: MCP_NAME, status: "configured" }], skills: [], plugins: [], usesApiKey: false,
          });
        } else if (e.event === "step_update") {
          const s = e.step_update ?? {};
          const idx = Number(s.step_index);
          if (s.step_type === "tool") {
            const name = String(s.tool_name ?? "");
            if (name.startsWith(MCP_STEP_PREFIX)) {
              const outward = toolFullName(name.slice(MCP_STEP_PREFIX.length));
              if (!seenTool.has(idx)) {
                seenTool.add(idx);
                queue.push({ type: "tool_call", id: `${sessionId}:${idx}`, name: outward, input: s.tool_info?.parameters ?? {} });
              }
              if (s.state === "DONE") {
                const err = s.tool_info?.error;
                queue.push({ type: "tool_result", id: `${sessionId}:${idx}`, isError: !!err, text: String(err?.message ?? s.tool_info?.output ?? "") });
              }
            } else if (!(AGY_INERT_TOOLS as readonly string[]).includes(name)) {
              queue.push({ type: "tool_call", id: `${sessionId}:${idx}`, name, input: s.tool_info?.parameters ?? {} });
              finish({ type: "error", code: "lock_violation", message: `허용하지 않은 도구가 사용됐다: ${name}` });
            }
          } else if (s.step_type === "agent_response") {
            stepText.set(idx, (stepText.get(idx) ?? "") + String(s.text_delta ?? ""));
            if (s.state === "DONE") {
              const t = (stepText.get(idx) ?? "").trim();
              if (t) { queue.push({ type: "text", text: t }); turnText = t; }
            }
          }
        } else if (e.event === "result") {
          const r = e.result ?? {};
          if (r.status === "SUCCESS") {
            const u = r.usage ?? {};
            finish({
              type: "result", sessionId: String(r.conversation_id ?? sessionId), text: String(r.response ?? turnText).trim(), denials: mcp.denials, models: [...modelsSeen],
              usage: {
                inputTokens: Number(u.input_tokens ?? 0),
                outputTokens: Number(u.output_tokens ?? 0) + Number(u.thinking_tokens ?? 0),
                cacheReadTokens: Number(u.cache_read_tokens ?? 0),
                cacheCreateTokens: 0,
              },
            });
          } else {
            const msg = String(r.error ?? r.status ?? "실패");
            const code = /quota|exhaust|rate.?limit|resource.?exhausted|429|limit/i.test(msg) ? "rate_limited" : /auth|sign|login|credential/i.test(msg) ? "login_required" : r.status === "CANCELED" || r.status === "INTERRUPTED" ? "aborted" : "failed";
            finish({ type: "error", code, message: msg.slice(0, 400) });
          }
        }
      });
      if (o.signal?.aborted) abort();
      for await (const ev of queue.drain()) {
        yield ev;
        if (ev.type === "error" || ev.type === "result") break;
      }
    } catch (e) {
      yield { type: "error", code: o.signal?.aborted ? "aborted" : "failed", message: e instanceof Error ? e.message : String(e) };
    } finally {
      o.signal?.removeEventListener("abort", abort);
      finished = true;
      killTree(child);
      await mcp.close().catch(() => undefined);
      removeTree(dir);
    }
  }
}

function killTree(child: ChildProcessWithoutNullStreams | null): void {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => undefined);
  } catch {
    child.kill();
  }
}

/**
 * 폴더를 지운다. 이 PC 의 Node 에서는 `fs.rmSync` 가 한글 파일명에서 프로세스를 죽이므로(5·6단계 확인) 한 파일씩 지운다.
 * 지우지 못해도 실행 결과에는 영향이 없다.
 */
function removeTree(p: string): void {
  try {
    for (const name of readdirSync(p)) {
      const f = join(p, name);
      if (lstatSync(f).isDirectory()) removeTree(f);
      else unlinkSync(f);
    }
    rmdirSync(p);
  } catch {
    /* 무시 */
  }
}
