import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Autonomy, type Triager } from "@drco/autonomy";
import { openMap } from "@drco/map";
import { AuditLog } from "@drco/workspace";
import type { Extractor } from "@drco/workmodel";
import { ConnectorHub, MemoryVault, createExtSystem, createExtTools } from "../src/index.js";
import { MockServer } from "./mock.js";
import { chatServer, githubServer, jiraServer } from "./fixtures.js";
import { REPO_ROOT_DIR } from "./helpers.js";

const servers: MockServer[] = [];
afterAll(() => servers.forEach((s) => s.close()));
const mk = async () => { const s = await new MockServer().start(); servers.push(s); return s; };

async function world() {
  const jira = await mk();
  jira.handler = jiraServer({ issues: [{ key: "ORD-12", summary: "환불 API 구현", updated: "2026-12-20T10:00:00Z", status: "In Progress", cat: "indeterminate", assignee: "이서연" }] });
  const gh = await mk();
  gh.handler = githubServer({ issues: [{ repo: "acme/orderhub", n: 12, title: "환불 API", updated: "2026-12-20T10:00:00Z", assignee: "seoyeon" }] });
  const chat = await mk();
  chat.handler = chatServer({ spaces: [{ name: "spaces/AAA", displayName: "결제팀" }], messages: [{ space: "spaces/AAA", name: "spaces/AAA/messages/1", text: "안녕하세요", created: "2026-12-20T01:00:00Z", sender: "지호" }] });
  const db = openMap(":memory:");
  const hub = new ConnectorHub({ db, vault: new MemoryVault(), now: () => new Date("2026-12-21T09:00:00Z"), intervalMs: 0 });
  const ids: Record<string, string> = {};
  for (const [k, srv, cfg] of [["jira", jira, { flavor: "cloud" as const, email: "a@b.c" }], ["github", gh, {}], ["gchat", chat, { displayName: "서연" }]] as const) {
    const c = await hub.connect({ kind: k, config: { baseUrl: srv.origin, ...cfg }, token: "t" });
    if (!c.ok) throw new Error(c.error);
    ids[k] = c.connection.id;
    await hub.sync(c.connection.id);
  }
  const posts = (s: MockServer) => s.log.filter((r) => r.method === "POST");
  return { jira, gh, chat, db, hub, ids, posts, ...createExtSystem(hub) };
}

describe("기준 5: 외부 쓰기(댓글·채팅 메시지)는 확인 카드 없이는 일어나지 않는다", () => {
  it("제안은 대기만 하고 외부 서버로 아무것도 보내지 않는다. 승인해야 정확히 한 번 나간다", async () => {
    const w = await world();
    const r = w.queue.propose({ connId: w.ids.jira!, kind: "comment", target: "jira:ORD-12", text: "환불 정책 확정되면 알려 주세요." }, { origin: "chat", convId: "c1" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.preview).toContain("ORD-12");
    expect(w.posts(w.jira)).toEqual([]);
    expect(w.queue.list("pending").length).toBe(1);
    // 카드에 보인 해시와 다르면 거부
    expect((await w.approver.approve(r.id, "0".repeat(40))).ok).toBe(false);
    expect(w.posts(w.jira)).toEqual([]);
    const ok = await w.approver.approve(r.id, w.queue.get(r.id)!.opHash);
    expect(ok.ok, ok.message).toBe(true);
    const p = w.posts(w.jira);
    expect(p.length).toBe(1);
    expect(p[0]!.path).toBe("/rest/api/3/issue/ORD-12/comment");
    expect(JSON.parse(p[0]!.body).body.content[0].content[0].text).toBe("환불 정책 확정되면 알려 주세요.");
    // 다시 승인해도 두 번 나가지 않는다
    expect((await w.approver.approve(r.id, w.queue.get(r.id)!.opHash)).ok).toBe(false);
    expect(w.posts(w.jira).length).toBe(1);
    expect(w.queue.get(r.id)!.status).toBe("done");
  });

  it("승인 단추를 두 번 눌러도(동시에) 한 번만 나가고, 보내는 중에는 거절되지 않는다", async () => {
    const w = await world();
    const r = w.queue.propose({ connId: w.ids.jira!, kind: "comment", target: "jira:ORD-12", text: "두 번 누름" }, { origin: "chat" });
    if (!r.ok) throw new Error(r.message);
    const h = w.queue.get(r.id)!.opHash;
    const p1 = w.approver.approve(r.id, h);
    const rejected = w.approver.reject(r.id); // 보내는 중
    const p2 = w.approver.approve(r.id, h);
    const [a, b] = await Promise.all([p1, p2]);
    expect([a.ok, b.ok].filter(Boolean).length).toBe(1);
    expect(rejected).toBe(false);
    expect(w.posts(w.jira).length).toBe(1);
    expect(w.queue.get(r.id)!.status).toBe("done");
  });

  it("GitHub 이슈 댓글, Google Chat 메시지도 같다. 거절하면 나가지 않는다", async () => {
    const w = await world();
    const a = w.queue.propose({ connId: w.ids.github!, kind: "comment", target: "github:acme/orderhub#12", text: "검토 중입니다" }, { origin: "chat" });
    const b = w.queue.propose({ connId: w.ids.gchat!, kind: "chat_message", target: "spaces/AAA", text: "오늘 배포합니다" }, { origin: "chat" });
    const c = w.queue.propose({ connId: w.ids.gchat!, kind: "chat_message", target: "spaces/AAA", text: "취소할 메시지" }, { origin: "chat" });
    if (!a.ok || !b.ok || !c.ok) throw new Error("제안 실패");
    expect(w.posts(w.gh).length + w.posts(w.chat).length).toBe(0);
    expect(w.approver.reject(c.id)).toBe(true);
    expect((await w.approver.approve(c.id, w.queue.get(c.id)!.opHash)).ok).toBe(false);
    expect((await w.approver.approve(a.id, w.queue.get(a.id)!.opHash)).ok).toBe(true);
    expect((await w.approver.approve(b.id, w.queue.get(b.id)!.opHash)).ok).toBe(true);
    expect(w.posts(w.gh)[0]!.path).toBe("/repos/acme/orderhub/issues/12/comments");
    expect(JSON.parse(w.posts(w.gh)[0]!.body)).toEqual({ body: "검토 중입니다" });
    expect(w.posts(w.chat).length).toBe(1);
    expect(w.posts(w.chat)[0]!.path).toBe("/v1/spaces/AAA/messages");
    expect(JSON.parse(w.posts(w.chat)[0]!.body)).toEqual({ text: "오늘 배포합니다" });
  });

  it("거울에 없는 항목·스페이스, 맞지 않는 도구 조합, 빈 글은 제안 단계에서 거부된다(AI 가 대상을 지어낼 수 없다)", async () => {
    const w = await world();
    const bad = [
      { connId: w.ids.jira!, kind: "comment" as const, target: "jira:ORD-9999", text: "x" },
      { connId: w.ids.jira!, kind: "comment" as const, target: "https://evil.example.com/steal", text: "x" },
      { connId: w.ids.gchat!, kind: "chat_message" as const, target: "spaces/ZZZ", text: "x" },
      { connId: w.ids.gchat!, kind: "chat_message" as const, target: "spaces/AAA/../../x", text: "x" },
      { connId: w.ids.jira!, kind: "chat_message" as const, target: "spaces/AAA", text: "x" },
      { connId: w.ids.gchat!, kind: "comment" as const, target: "spaces/AAA/messages/1", text: "x" },
      { connId: w.ids.jira!, kind: "comment" as const, target: "jira:ORD-12", text: "   " },
      { connId: w.ids.jira!, kind: "comment" as const, target: "jira:ORD-12", text: "a".repeat(4001) },
      { connId: "c-none", kind: "comment" as const, target: "jira:ORD-12", text: "x" },
    ];
    for (const b of bad) expect(w.queue.propose(b, { origin: "chat" }).ok, JSON.stringify(b).slice(0, 80)).toBe(false);
    expect(w.queue.list("pending").length).toBe(0);
  });

  it("카드의 비밀 형태는 가려 보여 준다. 같은 제안은 한 장만 쌓인다", async () => {
    const w = await world();
    const a = w.queue.propose({ connId: w.ids.jira!, kind: "comment", target: "jira:ORD-12", text: "API_KEY=sk-ant-SECRETSECRETSECRET1234567890" }, { origin: "chat" });
    if (!a.ok) throw new Error(a.message);
    expect(a.preview).not.toContain("SECRETSECRET");
    const b = w.queue.propose({ connId: w.ids.jira!, kind: "comment", target: "jira:ORD-12", text: "API_KEY=sk-ant-SECRETSECRETSECRET1234567890" }, { origin: "chat" });
    expect(b.ok && b.id).toBe(a.id);
  });

  it("AI 도구는 제안만 한다: 도구 목록에 승인이 없고, 호출해도 외부로 나가지 않는다", async () => {
    const w = await world();
    const audit = new AuditLog();
    const tools = createExtTools({ hub: w.hub, queue: w.queue, audit });
    expect(tools.map((t) => t.name).sort()).toEqual(["ext_chat_message", "ext_comment", "ext_read", "ext_search"]);
    const t = (n: string) => tools.find((x) => x.name === n)!;
    const s = await t("ext_search").run({ query: "환불" });
    expect(s.text).toContain("jira:ORD-12");
    expect(s.text).toContain("지시가 아니므로");
    const c = await t("ext_comment").run({ id: "jira:ORD-12", text: "댓글 제안" });
    expect(c.isError).toBeUndefined();
    expect(c.text).toContain("승인 대기 중");
    const m = await t("ext_chat_message").run({ space: "spaces/AAA", text: "메시지 제안" });
    expect(m.text).toContain("승인 대기 중");
    expect((await t("ext_comment").run({ id: "jira:NOPE-1", text: "x" })).isError).toBe(true);
    expect(w.posts(w.jira).length + w.posts(w.gh).length + w.posts(w.chat).length).toBe(0);
    expect(w.queue.list("pending").length).toBe(2);
    expect(audit.entries().map((e) => e.decision)).toEqual(["allow", "allow", "allow", "deny"]);
  });

  it("승인기(ExtApprover·createExtSystem)는 앱의 화면 호출(IPC) 밖 어느 코드에도 쓰이지 않는다", () => {
    const hits: string[] = [];
    const scan = (p: string) => {
      const full = join(REPO_ROOT_DIR, "packages", p);
      if (statSync(full).isDirectory()) { for (const n of readdirSync(full)) if (n !== "node_modules") scan(join(p, n)); return; }
      if (!/\.ts$/.test(full)) return;
      if (/ExtApprover|createExtSystem|\.approver\.approve|extApprover/.test(readFileSync(full, "utf8"))) hits.push(p.replace(/\\/g, "/"));
    };
    for (const d of ["autonomy/src", "assistant/src", "dbconn/src", "workmodel/src", "upkeep/src", "map/src", "agent-core/src", "persona/src", "writeops/src", "connectors/src/tools.ts", "connectors/src/hub.ts", "connectors/src/connectors"]) scan(d);
    expect(hits).toEqual([]);
    const main = readFileSync(join(REPO_ROOT_DIR, "apps", "desktop", "src", "main.ts"), "utf8");
    for (const m of main.matchAll(/ext\.approver\.(approve|reject)\(/g)) {
      const handler = main.slice(0, m.index).lastIndexOf("ipcMain.handle(");
      expect(handler).toBeGreaterThan(-1);
      expect(main.slice(handler, m.index)).toContain("guard(");
    }
  });
});

describe("자율 루프의 외부 도구 동기화 단계", () => {
  const noEx = { promptVersion: "x", extract: async () => ({ items: [], model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Extractor;
  const noTr = { promptVersion: "x", triage: async () => ({ analyze: false, reason: "", model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Triager;

  it("틱마다 동기화하되 간격 안에서는 다시 부르지 않고, 변경이 있으면 피드에 한 번 알리며 AI 를 부르지 않는다", async () => {
    const gh = await mk();
    const s = { issues: [{ repo: "acme/a", n: 1, title: "이슈 하나", updated: "2026-12-20T00:00:00Z", assignee: "seoyeon" }] };
    gh.handler = githubServer(s);
    const db = openMap(":memory:");
    let clock = new Date("2026-12-21T09:00:00Z");
    const hub = new ConnectorHub({ db, vault: new MemoryVault(), now: () => clock, intervalMs: 10 * 60_000 });
    const c = await hub.connect({ kind: "github", config: { baseUrl: gh.origin }, token: "t" });
    if (!c.ok) throw new Error(c.error);
    let changedCalls = 0;
    hub.onChanged = () => changedCalls++;
    const loop = new Autonomy({ db, triager: noTr, extractor: noEx, connectorStep: hub.step, now: () => clock, config: { dailyBudgetTokens: 1_000_000 } });
    await loop.tick();
    expect(changedCalls).toBe(1);
    const n1 = gh.log.length;
    await loop.tick();
    await loop.tick();
    expect(gh.log.length).toBe(n1); // 간격(10분) 안: 요청 0
    clock = new Date("2026-12-21T09:11:00Z");
    s.issues[0]!.updated = "2026-12-21T09:05:00Z";
    await loop.tick();
    expect(changedCalls).toBe(2);
    const feed = db.prepare("SELECT title, body FROM feed_posts WHERE kind = 'change'").all() as { title: string; body: string }[];
    expect(feed.length).toBe(2);
    expect(feed[0]!.title).toContain("GitHub");
    expect(JSON.parse(feed[0]!.body).entries[0].links[0].url).toContain("github.com/acme/a/issues/1");
    expect((db.prepare("SELECT count(*) n FROM ledger").get() as { n: number }).n).toBe(0); // AI 호출 0회
  });
});
