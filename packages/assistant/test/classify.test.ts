import { describe, expect, it } from "vitest";
import type { BrainAdapter, BrainEvent, BrainRunOptions } from "@drco/agent-core";
import { ChatEngine, ChatStore, parseAnswer, type StoredMessage } from "../src/index.js";
import { tempDir, workspaceEnv } from "./helpers.js";

type Step = { call: string; ok?: boolean; text?: string } | { answer: string };

/** 정해 둔 도구 호출·결과와 답을 그대로 내는 가짜 두뇌(도구를 실제로 돌리지 않는다) */
class Scripted implements BrainAdapter {
  readonly id = "claude" as const;
  readonly inertTools: readonly string[] = [];
  runs = 0;
  constructor(private readonly attempts: Step[][]) {}
  async checkLogin() { return { state: "ready" as const, method: "fake" }; }
  async *run(_p: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    const steps = this.attempts[Math.min(this.runs, this.attempts.length - 1)] as Step[];
    this.runs++;
    yield { type: "init", sessionId: "s", model: "fake", effort: null, tools: o.tools.map((t) => `mcp__drco__${t.name}`), mcpServers: [{ name: "drco", status: "connected" }], skills: [], plugins: [], usesApiKey: false };
    let n = 0;
    for (const s of steps) {
      if ("call" in s) {
        const id = `t${n++}`;
        yield { type: "tool_call", id, name: `mcp__drco__${s.call}`, input: {} };
        yield { type: "tool_result", id, isError: s.ok === false, text: s.text ?? "" };
      } else {
        yield { type: "result", sessionId: "s", text: s.answer, denials: [], models: ["fake"], usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 } };
      }
    }
  }
}

async function ask(attempts: Step[][], opts: { pageContext?: boolean } = {}): Promise<{ msg: StoredMessage; runs: number }> {
  const env = await workspaceEnv();
  const store = new ChatStore(":memory:");
  const brain = new Scripted(attempts);
  const engine = new ChatEngine({ adapter: brain, grants: env.grants, audit: env.audit, map: env.db, store, home: tempDir(), ephemeral: true });
  const conv = store.createConversation();
  let msg: StoredMessage | null = null;
  for await (const ev of engine.ask(conv.id, "질문", undefined, opts.pageContext ? { context: "[현재 화면]\n페이지: https://x", pageContext: true } : {})) if (ev.type === "final") msg = ev.message;
  if (!msg) throw new Error("답이 없다");
  return { msg, runs: brain.runs };
}
const WARN = "근거 파일을 확인하지 못한 답변";

describe("답변 분류: 근거 없는 작업 폴더 답은 '추정' 경고 없이 지나가지 못한다", () => {
  it("아무 근거도 없으면 한 번 되묻고, 그래도 없으면 추정 경고를 붙인다", async () => {
    const r = await ask([[{ answer: "출시일은 12월 29일입니다." }]]);
    expect(r.runs).toBe(2);
    expect(r.msg.kind).toBe("ungrounded");
    expect(r.msg.text).toContain(WARN);
  });

  it("외부 도구를 불렀지만 결과가 없었거나 실패했다면 근거로 치지 않는다", async () => {
    for (const step of [{ call: "ext_search", text: "일치하는 항목이 없다." }, { call: "ext_search", text: "연결된 외부 도구가 없다." }, { call: "ext_read", ok: false, text: "거부됨: 거울에 없는 항목이다" }]) {
      const r = await ask([[step, { answer: "ORD-12 는 진행 중입니다." }]]);
      expect(r.msg.kind, JSON.stringify(step)).toBe("ungrounded");
      expect(r.msg.text).toContain(WARN);
    }
  });

  it("외부 도구에서 실제 항목을 읽었으면 파일 근거 없이 답으로 받아들인다", async () => {
    const a = await ask([[{ call: "ext_search", text: "(외부 도구 글)\n- id=jira:ORD-12 | conn=Jira | ORD-12 | In Progress | 환불 API" }, { answer: "ORD-12 는 진행 중입니다." }]]);
    expect(a.msg.kind).toBe("answer");
    expect(a.msg.text).not.toContain(WARN);
    expect(a.runs).toBe(1);
    const b = await ask([[{ call: "ext_read", text: "# ORD-12" }, { answer: "ORD-12 는 진행 중입니다." }]]);
    expect(b.msg.kind).toBe("answer");
  });

  it("파일을 근거로 적었는데 하나도 확인되지 않으면, 외부 도구·페이지·제안이 있어도 경고가 붙는다", async () => {
    const steps: Step[] = [{ call: "ext_read", text: "# ORD-12" }, { answer: "출시일은 29일입니다.\n근거: workspace/없는/파일.md" }];
    const r = await ask([steps]);
    expect(r.runs).toBe(2);
    expect(r.msg.kind).toBe("ungrounded");
    expect(r.msg.meta.citedUnverified).toBe(1);
    const p = await ask([[{ answer: "선택한 문장의 뜻은 …\n근거: workspace/본 적 없는 파일.md" }]], { pageContext: true });
    expect(p.msg.kind).toBe("ungrounded");
  });

  it("사용자가 보낸 페이지에만 근거한 답은 받아들이지만, 작업 폴더를 찾아보고도 근거를 못 댄 답은 아니다", async () => {
    const a = await ask([[{ answer: "선택한 문장은 멱등성에 대한 설명입니다." }]], { pageContext: true });
    expect(a.msg.kind).toBe("answer");
    expect(a.runs).toBe(1);
    const b = await ask([[{ call: "workspace_search", text: "검색 결과가 없다." }, { answer: "출시일은 12월 29일입니다." }]], { pageContext: true });
    expect(b.msg.kind).toBe("ungrounded");
    expect(b.msg.text).toContain(WARN);
  });

  it("쓰기 제안은 실제로 승인함에 올라갔을 때만 근거 없는 답을 허용한다(거부된 제안은 아니다)", async () => {
    const ok = await ask([[{ call: "file_write", text: "새 파일: a/b.md\n(요청 #1) 승인 대기 중. …" }, { answer: "승인 대기 중입니다." }]]);
    expect(ok.msg.kind).toBe("chat");
    expect(ok.runs).toBe(1);
    const no = await ask([[{ call: "file_write", ok: false, text: "거부됨: 이 폴더는 읽기만 허락되어 있어 쓸 수 없다" }, { answer: "파일을 만들었습니다." }]]);
    expect(no.msg.kind).toBe("ungrounded");
    expect(no.msg.text).toContain(WARN);
  });

  it("이번 질문의 도구 호출 수만 센다", async () => {
    const r = await ask([[{ answer: "[대화] 네, 알겠습니다." }]]);
    expect(r.msg.kind).toBe("chat");
    expect(r.msg.meta.toolCalls).toBe(0);
  });

  it("[모름]·[대화] 는 답의 맨 앞에 있을 때만 표시로 본다", () => {
    expect(parseAnswer("[모름] 문서에 없습니다.").unknown).toBe(true);
    const mid = parseAnswer("담당자는 이서연이고 기한은 [모름]으로 적혀 있습니다.\n근거: a/b.md");
    expect(mid.unknown).toBe(false);
    expect(mid.text).toContain("[모름]");
    expect(mid.cited).toEqual(["a/b.md"]);
    expect(parseAnswer("[대화] 고맙습니다").chat).toBe(true);
    expect(parseAnswer("문서에 [대화] 라는 말이 있습니다").chat).toBe(false);
  });
});
