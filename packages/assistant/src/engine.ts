import type { DatabaseSync } from "node:sqlite";
import { findLockViolations, type BrainAdapter, type BrainEvent, type BrainTool, type EffortLevel } from "@drco/agent-core";
import { AuditLog, createWorkspaceTools, guardPath, localDate, type GrantStore } from "@drco/workspace";
import { parseAnswer } from "./citations.js";
import { createMapTools, display, resolveDisplayPath, type ResolvedSource } from "./map-tools.js";
import { systemPrompt } from "./prompt.js";
import type { ChatStore, Source, StoredMessage } from "./store.js";

export type ChatEvent =
  | { type: "progress"; text: string }
  | { type: "final"; message: StoredMessage }
  | { type: "error"; code: string; message: string };

export interface EngineDeps {
  adapter: BrainAdapter;
  grants: GrantStore;
  audit: AuditLog;
  /** 지도(색인) DB */
  map: DatabaseSync;
  store: ChatStore;
  /** 두뇌의 작업 폴더(Dr.Co 전용 폴더, 사용자 폴더가 아니다) */
  home: string;
  model?: string;
  effort?: EffortLevel;
  now?: () => Date;
  /** 이어 갈 수 있는 대화인지(시험에서 끈다) */
  ephemeral?: boolean;
  maxTurns?: number;
  /** 직무 팩의 페르소나 글(없으면 null). 대화마다 지금 값을 읽는다 */
  persona?: () => string | null;
  /** 대화마다 더 붙일 도구(DB 도구 등). `seen` 에 파일을 넣으면 근거로 인정된다. */
  extraTools?: (ctx: { audit: AuditLog; convId: string; markSeen: (grantId: string, rel: string) => void }) => BrainTool[];
}

const seenKey = (grantId: string, rel: string) => `${grantId}|${rel.toLowerCase()}`;

const progressText = (name: string, input: unknown): string => {
  const a = (input ?? {}) as Record<string, unknown>;
  const short = name.replace(/^mcp__drco__/, "");
  if (short === "workspace_search") return `검색: ${String(a.query ?? "")}`;
  if (short === "workspace_read_document" || short === "workspace_read") return `읽는 중: ${String(a.path ?? "")}`;
  if (short === "workspace_projects") return "프로젝트 목록 확인";
  if (short === "workspace_recent_changes") return "최근 바뀐 파일 확인";
  if (short === "workspace_list") return `폴더 보기: ${String(a.path ?? "")}`;
  if (short === "db_schema") return a.connection ? `DB 구조 확인: ${String(a.connection)}` : "연결된 DB 확인";
  if (short === "meeting_list" || short === "meeting_transcript") return "녹음한 회의 확인";
  if (short === "db_query") return `DB 조회: ${String(a.connection ?? "")}`;
  if (short === "file_write" || short === "file_edit" || short === "file_delete" || short === "file_move") return `승인 요청 올리는 중: ${String(a.path ?? "")}`;
  return short;
};

/** 폴더를 가리지 않는 대화 엔진: 질문 → (두뇌가 지도·문서 도구로 조사) → 근거가 검증된 답. */
export class ChatEngine {
  constructor(private readonly d: EngineDeps) {}

  /** 근거로 적힌 경로를 열 수 있는지 지금 기준으로 확인한다(허락·제외·링크 검사 포함). */
  resolveSource(s: Pick<Source, "label"> | string): ResolvedSource {
    return resolveDisplayPath(this.d.grants, typeof s === "string" ? s : s.label);
  }

  async *ask(convId: string, question: string, signal?: AbortSignal, opts: { context?: string; /** 컨텍스트에 사용자가 보낸 페이지 내용이 들어 있는가 */ pageContext?: boolean } = {}): AsyncGenerator<ChatEvent, void> {
    const { store } = this.d;
    const conv = store.getConversation(convId);
    if (!conv) {
      yield { type: "error", code: "no_conversation", message: "대화를 찾을 수 없다" };
      return;
    }
    store.addMessage({ convId, role: "user", text: question });
    if (conv.title === "새 대화") store.setTitle(convId, question.replace(/\s+/g, " ").slice(0, 40));

    const seen = new Set<string>();
    const tools = this.turnTools(seen, convId);
    const allowed = tools.map((t) => t.name);
    const roots = this.d.grants.list().map((g) => g.name);
    const today = localDate(this.d.now?.() ?? new Date());
    const seqStart = this.d.audit.count;

    let sessionId = conv.sessionId;
    let prompt = opts.context ? `${opts.context}\n\n질문: ${question}` : question;
    let result: Extract<BrainEvent, { type: "result" }> | null = null;
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    let model = "";
    let retried = false;
    // 파일 근거 없이도 받아들이는 답의 조건. 도구를 "불렀다"가 아니라 "성공했다"로 판단한다.
    let proposed = false; // 쓰기·외부 전송 제안이 승인함에 올라갔다
    let usedExt = false; // 외부 도구 거울에서 실제 항목을 읽었다
    let usedWorkspace = false; // 작업 폴더를 찾아봤다(이 경우 파일 근거가 있어야 한다)
    const calls = new Map<string, string>();

    for (let attempt = 0; attempt < 2; attempt++) {
      result = null;
      for await (const ev of this.d.adapter.run(prompt, {
        cwd: this.d.home, tools, systemPrompt: systemPrompt({ today, roots, persona: this.d.persona?.() ?? null }), model: this.d.model, effort: this.d.effort,
        resume: sessionId ?? undefined, maxTurns: this.d.maxTurns ?? 14, ephemeral: this.d.ephemeral ?? false, signal,
      })) {
        if (ev.type === "init") {
          const bad = findLockViolations(ev, allowed, this.d.adapter.inertTools);
          if (bad.length) {
            yield { type: "error", code: "lock_violation", message: `잠금 위반: ${bad.join(", ")}` };
            return;
          }
          model = ev.model;
        } else if (ev.type === "tool_call") {
          calls.set(ev.id, ev.name.replace(/^mcp__drco__/, ""));
          yield { type: "progress", text: progressText(ev.name, ev.input) };
        } else if (ev.type === "tool_result") {
          const name = calls.get(ev.id) ?? "";
          if (!ev.isError) {
            if (/^(file_(write|edit|delete|move)|ext_(comment|chat_message))$/.test(name) && ev.text.includes("승인 대기 중")) proposed = true;
            if (name === "ext_read" || (name === "ext_search" && /(^|\n)- id=/.test(ev.text))) usedExt = true;
            if (/^workspace_(search|read_document|read|list|recent_changes|projects)$/.test(name) || /^db_/.test(name)) usedWorkspace = true;
          }
        } else if (ev.type === "error") {
          if (sessionId && ev.code === "failed" && attempt === 0 && !retried) {
            // 이어 갈 세션이 사라졌다면 새 세션으로 다시 시도한다
            retried = true;
            sessionId = null;
            store.setSession(convId, null);
            result = null;
            break;
          }
          yield { type: "error", code: ev.code, message: ev.message };
          return;
        } else if (ev.type === "result") {
          result = ev;
          sessionId = ev.sessionId;
          usage.inputTokens += ev.usage.inputTokens;
          usage.outputTokens += ev.usage.outputTokens;
          usage.cacheReadTokens += ev.usage.cacheReadTokens;
          usage.cacheCreateTokens += ev.usage.cacheCreateTokens;
        }
      }
      if (!result && retried && attempt === 0) continue;
      if (!result) {
        yield { type: "error", code: "failed", message: "결과 없이 끝났다" };
        return;
      }
      const parsed = parseAnswer(result.text);
      const sources = this.verify(parsed.cited, seen);
      // 파일을 근거로 적었는데 하나도 확인되지 않았다면 어떤 예외도 적용하지 않는다(되묻고, 그래도 안 되면 "추정" 경고).
      const claimedButUnverified = parsed.cited.length > 0 && sources.length === 0;
      // 사용자가 보낸 페이지에만 근거한 답(작업 폴더를 찾아보지 않은 경우)과 외부 도구 항목을 읽고 한 답은 파일 근거가 필요 없다
      const groundedElsewhere = !claimedButUnverified && (usedExt || (!!opts.pageContext && !usedWorkspace));
      const exempt = !claimedButUnverified && (proposed || groundedElsewhere);
      if (parsed.unknown || sources.length > 0 || (parsed.chat && parsed.cited.length === 0) || exempt || attempt === 1) {
        store.setSession(convId, sessionId);
        const kind = parsed.unknown ? "unknown" : sources.length > 0 ? "answer" : groundedElsewhere && !proposed ? "answer" : (parsed.chat && parsed.cited.length === 0) || (proposed && !claimedButUnverified) ? "chat" : "ungrounded";
        const text = kind === "ungrounded" ? `⚠ 근거 파일을 확인하지 못한 답변입니다(추정).\n${parsed.text}` : parsed.text;
        const msg = store.addMessage({
          convId, role: "assistant", text, kind, sources: kind === "unknown" ? [] : sources,
          meta: { model, usage, citedUnverified: parsed.cited.length - sources.length, toolCalls: this.d.audit.count - seqStart },
        });
        yield { type: "final", message: msg };
        return;
      }
      // 근거를 확인할 수 없는 답: 한 번만 되묻는다
      yield { type: "progress", text: "근거 확인 중" };
      prompt = "Your answer had no valid 근거 line. Cite only files you actually saw in tool results, exactly as the tools show them (folder/relative path), as the last line `근거: <path> | <path>`. If no file supports the answer, reply with [모름] instead. Reply with the corrected final answer only.";
    }
  }

  /** 답변이 적은 경로 중 실제로 보았고 지금도 열 수 있는 것만 남긴다 */
  private verify(cited: string[], seen: Set<string>): Source[] {
    const out: Source[] = [];
    for (const c of cited) {
      const r = resolveDisplayPath(this.d.grants, c);
      if (!r.ok) continue;
      if (!seen.has(seenKey(r.grantId, r.rel))) continue;
      if (out.some((s) => s.grantId === r.grantId && s.rel === r.rel)) continue;
      out.push({ label: display(r.rootName, r.rel), grantId: r.grantId, rel: r.rel });
    }
    return out;
  }

  /** 이번 질문 하나의 도구 묶음. AI 가 본 파일을 `seen` 에 모은다. */
  private turnTools(seen: Set<string>, convId: string): BrainTool[] {
    const ctx = { grants: this.d.grants, audit: this.d.audit, db: this.d.map, now: this.d.now, onSeen: (g: string, rel: string) => seen.add(seenKey(g, rel)) };
    const wrapRead = (t: BrainTool): BrainTool =>
      t.name !== "workspace_read"
        ? t
        : {
            ...t,
            run: async (args) => {
              const res = await t.run(args);
              if (!res.isError) {
                const a = args as { path: string; root?: string };
                const g = guardPath({ path: a.path, root: a.root }, this.d.grants);
                if (g.ok) seen.add(seenKey(g.grant.id, g.segments.join("/")));
              }
              return res;
            },
          };
    const extra = this.d.extraTools?.({ audit: this.d.audit, convId, markSeen: (g, rel) => seen.add(seenKey(g, rel)) }) ?? [];
    return [...createMapTools(ctx), ...createWorkspaceTools({ grants: this.d.grants, audit: this.d.audit }).map(wrapRead), ...extra];
  }
}
