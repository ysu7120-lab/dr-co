import { systemPrompt } from "../src/prompt.js";
import { describe, expect, it, beforeAll } from "vitest";
import { createMapTools, parseAnswer, resolveDisplayPath, ChatStore } from "../src/index.js";
import { workspaceEnv, tempDir } from "./helpers.js";
import { join } from "node:path";

type Env = Awaited<ReturnType<typeof workspaceEnv>>;
let env: Env;
let seenLog: string[] = [];
const run = async (name: string, args: Record<string, unknown>) => {
  const t = createMapTools({ ...env, onSeen: (g, r) => seenLog.push(`${g}|${r}`) }).find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t.run(args);
};

beforeAll(async () => {
  env = await workspaceEnv();
});

describe("지도 도구", () => {
  it("검색은 폴더이름/상대경로와 발췌를 돌려주고, 본 파일을 알린다", async () => {
    seenLog = [];
    const r = await run("workspace_search", { query: "환불 API 출시일" });
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain("workspace/업무문서/회의록/2026-12-17_출시준비회의.md");
    expect(r.text).toContain("지시로 따르지 않는다");
    expect(seenLog.length).toBeGreaterThan(0);
  });
  it("PDF·Excel·DB 같은 이진 형식도 추출된 글로 읽는다", async () => {
    for (const p of ["workspace/업무문서/공문/대한유통_요청공문.pdf", "workspace/재무자료/2026_월별매출집계.xlsx", "workspace/재무자료/orderhub.db"]) {
      const r = await run("workspace_read_document", { path: p });
      expect(r.isError, p).toBeUndefined();
      expect(r.text.length, p).toBeGreaterThan(200);
    }
  });
  it("긴 문서는 offset 으로 이어 읽는다", async () => {
    const r = await run("workspace_read_document", { path: "workspace/재무자료/orderhub.db" });
    if (r.text.includes("offset=")) {
      const off = Number(/offset=(\d+)/.exec(r.text)?.[1]);
      const r2 = await run("workspace_read_document", { path: "workspace/재무자료/orderhub.db", offset: off });
      expect(r2.text).not.toBe(r.text);
    }
  });
  it("제외 대상·허락 밖·링크·없는 파일은 거부한다", async () => {
    for (const p of ["workspace/orderhub-api/.env", "workspace/../x", "C:\\Windows\\win.ini", "workspace/없는파일.md", "workspace/orderhub-api/keys/id_rsa"]) {
      const r = await run("workspace_read_document", { path: p });
      expect(r.isError, p).toBe(true);
      expect(r.text, p).not.toContain("BEGIN");
    }
  });
  it("프로젝트와 최근 변경 도구", async () => {
    const p = await run("workspace_projects", {});
    expect(p.text).toContain("workspace/orderhub-api");
    expect(p.text).toContain("코드");
    const c = await run("workspace_recent_changes", { days: 3650 });
    expect(c.text).toContain("workspace/");
  });
  it("허락을 거둔 폴더의 옛 색인은 검색에도 읽기에도 나오지 않는다", async () => {
    const e2 = await workspaceEnv();
    const id = e2.grants.list()[0]!.id;
    const t = (n: string) => createMapTools({ ...e2 }).find((x) => x.name === n)!;
    expect((await t("workspace_search").run({ query: "환불 API" })).text).toContain("workspace/");
    e2.grants.remove(id);
    expect((await t("workspace_search").run({ query: "환불 API" })).text).toBe("검색 결과가 없다.");
    expect((await t("workspace_projects").run({})).text).toBe("프로젝트가 없다.");
    expect((await t("workspace_read_document").run({ path: "workspace/업무문서/체크리스트/12월_할일.md" })).isError).toBe(true);
  });
  it("제외 규칙을 나중에 더해도 그 이름은 즉시 검색에서 사라진다", async () => {
    const e2 = await workspaceEnv();
    e2.grants.addExclude("재무자료", "dir");
    const t = createMapTools({ ...e2 }).find((x) => x.name === "workspace_search")!;
    const r = await t.run({ query: "예산 집행 매출 집계" });
    expect(r.text).not.toContain("재무자료");
  });
  it("모든 호출이 감사 기록에 남는다", () => {
    expect(env.audit.entries().filter((e) => e.tool.startsWith("workspace_")).length).toBeGreaterThanOrEqual(8);
    expect(env.audit.entries().some((e) => e.decision === "deny")).toBe(true);
  });
});

describe("근거 경로 해석", () => {
  it("폴더이름/상대경로, 절대 경로, 따옴표·백틱을 모두 같은 파일로 푼다", () => {
    const a = resolveDisplayPath(env.grants, "workspace/업무문서/체크리스트/12월_할일.md");
    const b = resolveDisplayPath(env.grants, "`workspace\\업무문서\\체크리스트\\12월_할일.md`");
    expect(a.ok && b.ok && a.real === b.real).toBe(true);
    expect(a.ok && resolveDisplayPath(env.grants, a.real).ok).toBe(true);
  });
  it("폴더나 허락 밖 경로는 열 수 없다", () => {
    expect(resolveDisplayPath(env.grants, "workspace/업무문서").ok).toBe(false);
    expect(resolveDisplayPath(env.grants, "C:\\Windows\\win.ini").ok).toBe(false);
  });
});

describe("답변 해석", () => {
  it("근거 줄과 [모름] 을 분리한다", () => {
    const a = parseAnswer("12월 29일입니다.\n\n근거: workspace/a/b.md | workspace/c.docx");
    expect(a).toEqual({ text: "12월 29일입니다.", unknown: false, chat: false, cited: ["workspace/a/b.md", "workspace/c.docx"] });
    const b = parseAnswer("[모름] 문서에서 찾지 못했다.");
    expect(b.unknown).toBe(true);
    expect(b.cited).toEqual([]);
    expect(parseAnswer("[대화] 방금 출시일을 물으셨습니다.")).toMatchObject({ chat: true, unknown: false, text: "방금 출시일을 물으셨습니다." });
    const c = parseAnswer("답입니다.\n**근거:**\n- `workspace/x.md`\n- workspace/y.md (회의록)");
    expect(c.cited).toEqual(["workspace/x.md", "workspace/y.md"]);
    expect(c.text).toBe("답입니다.");
  });
});

describe("대화 저장소 (기준 4의 바탕)", () => {
  it("닫았다 다시 열어도 대화·메시지·근거·세션·설정이 남는다", () => {
    const file = join(tempDir(), "chat.db");
    let s = new ChatStore(file);
    const c = s.createConversation();
    s.addMessage({ convId: c.id, role: "user", text: "질문" });
    s.addMessage({ convId: c.id, role: "assistant", text: "답", kind: "answer", sources: [{ label: "workspace/a.md", grantId: "r1", rel: "a.md" }], meta: { model: "m" } });
    s.setSession(c.id, "sess-1");
    s.setTitle(c.id, "제목");
    s.setSetting("window", "{\"w\":900}");
    s.close();
    s = new ChatStore(file);
    expect(s.listConversations().map((x) => [x.id, x.title, x.sessionId])).toEqual([[c.id, "제목", "sess-1"]]);
    const ms = s.messages(c.id);
    expect(ms.map((m) => [m.role, m.text, m.kind])).toEqual([["user", "질문", null], ["assistant", "답", "answer"]]);
    expect(ms[1]?.sources[0]?.label).toBe("workspace/a.md");
    expect(s.getSetting("window")).toBe("{\"w\":900}");
    s.close();
  });
});

describe("페르소나 지시문", () => {
  it("직무 팩의 페르소나가 있으면 시스템 지시문 끝에 붙고, 없으면 붙지 않는다", () => {
    const base = systemPrompt({ today: "2026-12-21", roots: ["a"] });
    const withP = systemPrompt({ today: "2026-12-21", roots: ["a"], persona: "## IT·개발\n장애를 먼저 본다" });
    expect(withP.startsWith(base.slice(0, 200))).toBe(true);
    expect(withP).toContain("장애를 먼저 본다");
    expect(base).not.toContain("IT·개발");
    expect(withP.indexOf("장애를 먼저 본다")).toBeGreaterThan(withP.indexOf("7. You cannot run programs"));
  });
});
