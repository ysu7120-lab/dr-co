import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildBriefing } from "@drco/autonomy";
import { openMap } from "@drco/map";
import { AuditLog } from "@drco/workspace";
import { ensureWorkSchema } from "@drco/workmodel";
import { ConnectorHub, MemoryVault, WindowsCredentialVault, createExtSystem, createExtTools, oauthLogin, Http, type ConnKind } from "../src/index.js";
import { MockServer } from "./mock.js";
import { chatServer, figmaServer, githubServer, gitlabServer, jiraServer } from "./fixtures.js";
import { tempDir } from "./helpers.js";

const servers: MockServer[] = [];
const mk = async () => { const s = await new MockServer().start(); servers.push(s); return s; };
afterAll(() => servers.forEach((s) => s.close()));

let clock = new Date("2026-12-21T09:00:00Z");
const now = () => clock;
function newHub(opts: { file?: string; vault?: import("../src/vault.js").TokenVault } = {}) {
  const db = openMap(opts.file ?? ":memory:");
  const vault = opts.vault ?? new MemoryVault();
  const hub = new ConnectorHub({ db, vault, now, intervalMs: 0 });
  return { db, vault, hub };
}

describe("연결과 인증 헤더", () => {
  it("5개 도구가 각자의 방식으로 토큰을 보내고, 연결하면 사용자 이름을 확인한다", async () => {
    const jc = await mk(); jc.handler = jiraServer({ issues: [] });
    const jd = await mk(); jd.handler = jiraServer({ issues: [] }, false);
    const gh = await mk(); gh.handler = githubServer({ issues: [] });
    const gl = await mk(); gl.handler = gitlabServer({ issues: [] });
    const ch = await mk(); ch.handler = chatServer({ spaces: [], messages: [] });
    const fg = await mk(); fg.handler = figmaServer({ comments: [] });
    const { hub } = newHub();
    const t = async (kind: ConnKind, srv: MockServer, cfg: object, tok: string) => {
      const r = await hub.connect({ kind, config: { baseUrl: srv.origin, ...cfg }, token: tok });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      return srv.log[0]!.headers;
    };
    const h1 = await t("jira", jc, { flavor: "cloud", email: "seoyeon@example.com" }, "jira-api-token");
    expect(h1.authorization).toBe("Basic " + Buffer.from("seoyeon@example.com:jira-api-token").toString("base64"));
    expect((await t("jira", jd, { flavor: "datacenter" }, "dc-pat")).authorization).toBe("Bearer dc-pat");
    expect((await t("github", gh, {}, "ghp_x")).authorization).toBe("Bearer ghp_x");
    expect((await t("gitlab", gl, {}, "glpat-x"))["private-token"]).toBe("glpat-x");
    expect((await t("gchat", ch, {}, "ya29.x")).authorization).toBe("Bearer ya29.x");
    expect((await t("figma", fg, { fileKeys: ["F1"] }, "figd_x"))["x-figma-token"]).toBe("figd_x");
    expect(hub.store.list().map((c) => c.who).sort()).toEqual(["Google 계정", "seoyeon", "seoyeon", "seoyeon", "이서연", "이서연"]);
    expect(hub.store.list().every((c) => c.status === "connected")).toBe(true);
  });

  it("잘못된 토큰(401)이면 연결을 만들지 않고 이유를 알리며 보관소에 아무것도 남기지 않는다", async () => {
    const gh = await mk(); gh.handler = () => ({ status: 401, json: { message: "Bad credentials" } });
    const { hub, vault } = newHub();
    const r = await hub.connect({ kind: "github", config: { baseUrl: gh.origin }, token: "ghp_bad" });
    expect(r.ok).toBe(false);
    expect(hub.store.list()).toEqual([]);
    expect((vault as MemoryVault).data.size).toBe(0);
  });

  it("https 가 아닌 주소, 설정하지 않은 호스트, 리다이렉트로는 토큰이 나가지 않는다", async () => {
    const { hub } = newHub();
    expect((await hub.connect({ kind: "gitlab", config: { baseUrl: "http://gitlab.example.com" }, token: "t" })).ok).toBe(false);
    expect((await hub.connect({ kind: "jira", config: { baseUrl: "https://x.atlassian.net" }, token: "t" })).ok).toBe(false); // 이메일 없음
    const http = new Http(["http://127.0.0.1:1"]);
    await expect(http.get("https://evil.example.com/steal")).rejects.toThrow(/설정하지 않은 호스트/);
    const redir = await mk(); redir.handler = () => ({ status: 302, headers: { location: "https://evil.example.com/" }, text: "" });
    await expect(new Http([redir.origin]).get(`${redir.origin}/x`, { authorization: "Bearer secret" })).rejects.toThrow(/리다이렉트/);
  });
});

describe("커넥터: 처음 한 번 + 이후 변경분만", () => {
  it("Jira(Cloud·Data Center 모두): 첫 동기화는 최근 기간, 이후는 마지막 위치 이후만 요청하고 내용이 같으면 바뀐 것으로 세지 않는다", async () => {
    for (const cloud of [true, false]) {
      const srv = await mk();
      const s = { issues: [
        { key: "ORD-12", summary: "환불 API 구현", updated: "2026-12-19T10:00:00Z", status: "In Progress", cat: "indeterminate", assignee: "이서연", due: "2026-12-24", desc: "환불 정책 확정 대기" },
        { key: "ORD-13", summary: "배포 스크립트 점검", updated: "2026-12-20T10:00:00Z", status: "Done", cat: "done", assignee: "이서연" },
        { key: "ORD-99", summary: "오래된 일", updated: "2026-10-01T00:00:00Z", status: "To Do", cat: "new", assignee: "이서연" },
      ] };
      srv.handler = jiraServer(s, cloud);
      const { hub } = newHub();
      const c = await hub.connect({ kind: "jira", config: { baseUrl: srv.origin, flavor: cloud ? "cloud" : "datacenter", email: "seoyeon@example.com" }, token: "t" });
      if (!c.ok) throw new Error(c.error);
      const id = c.connection.id;
      const r1 = await hub.sync(id);
      expect(r1).toMatchObject({ ok: true, fetched: 2, added: 2, changed: 0 }); // 30일 밖의 ORD-99 는 안 가져온다
      const items = hub.store.items({ connId: id, limit: 10 });
      const o12 = items.find((i) => i.key === "ORD-12")!;
      expect(o12).toMatchObject({ title: "환불 API 구현", status: "In Progress", open: true, due: "2026-12-24", assignee: "이서연", mine: true, url: `${srv.origin}/browse/ORD-12` });
      expect(o12.text).toContain("환불 정책 확정 대기"); // Cloud 의 ADF 도 글로 풀린다
      expect(items.find((i) => i.key === "ORD-13")!.open).toBe(false);
      // 두 번째: 바뀐 것 하나만
      srv.reset();
      s.issues[1]!.status = "Reopened"; s.issues[1]!.cat = "indeterminate"; s.issues[1]!.updated = "2026-12-21T08:00:00Z";
      const r2 = await hub.sync(id);
      expect(r2.ok).toBe(true);
      expect(r2.added).toBe(0);
      expect(r2.changed).toBe(1);
      const jql = srv.log.find((q) => q.query.get("jql"))!.query.get("jql")!;
      expect(jql).toContain('updated >= "2026/12/19 21:00"'); // 마지막 위치(12-20 10:00)에서 13시간 앞(시간대를 몰라도 빠뜨리지 않게). 처음의 30일 전(11/21)이 아니다
      // 세 번째: 아무것도 안 바뀌었다
      const r3 = await hub.sync(id);
      expect(r3).toMatchObject({ added: 0, changed: 0 });
    }
  });

  it("GitHub: since 로 변경분만, 열린 PR·리뷰 요청 표시, 내 일만 mine", async () => {
    const srv = await mk();
    type GI = { repo: string; n: number; title: string; updated: string; state?: string; assignee?: string; pr?: boolean };
    const s: { issues: GI[]; reviews: { repo: string; n: number; title: string; updated: string }[] } = { issues: [
      { repo: "acme/orderhub", n: 12, title: "환불 API", updated: "2026-12-20T10:00:00Z", assignee: "seoyeon" },
      { repo: "acme/orderhub", n: 14, title: "테스트 수정 PR", updated: "2026-12-20T11:00:00Z", pr: true },
      { repo: "acme/other", n: 3, title: "남의 이슈", updated: "2026-12-20T12:00:00Z", assignee: "other" },
    ], reviews: [{ repo: "acme/orderhub", n: 20, title: "리뷰 부탁 PR", updated: "2026-12-20T13:00:00Z" }] };
    srv.handler = githubServer(s);
    const { hub } = newHub();
    const c = await hub.connect({ kind: "github", config: { baseUrl: srv.origin }, token: "ghp_t" });
    if (!c.ok) throw new Error(c.error);
    const r1 = await hub.sync(c.connection.id);
    expect(r1).toMatchObject({ ok: true, fetched: 4, added: 4 });
    const items = hub.store.items({ connId: c.connection.id, limit: 10 });
    expect(items.find((i) => i.key === "acme/orderhub#12")).toMatchObject({ kind: "issue", mine: true, open: true });
    expect(items.find((i) => i.key === "acme/orderhub#14")?.kind).toBe("pr");
    expect(items.find((i) => i.key === "acme/other#3")?.mine).toBe(false);
    expect(items.find((i) => i.key === "acme/orderhub#20")).toMatchObject({ mine: true, labels: expect.arrayContaining(["리뷰 요청"]) });
    srv.reset();
    s.issues[0]!.updated = "2026-12-21T08:30:00Z"; s.issues[0]!.state = "closed";
    const r2 = await hub.sync(c.connection.id);
    expect(srv.log.find((q) => q.path === "/issues")!.query.get("since")).toBe("2026-12-20T12:00:00Z"); // 이슈 목록에서 본 마지막 시각. 리뷰 요청(13:00)은 위치를 옮기지 않는다
    expect(r2.changed).toBe(1);
    expect(hub.store.items({ connId: c.connection.id, limit: 10 }).find((i) => i.key === "acme/orderhub#12")?.open).toBe(false);
  });

  it("GitLab: 내게 배정된 이슈·MR·리뷰 요청, 기한, updated_after", async () => {
    const srv = await mk();
    const s = { issues: [{ id: 101, iid: 5, proj: "team/api", title: "정산 API 버그", updated: "2026-12-20T10:00:00Z", due: "2026-12-23", assignee: "seoyeon" }], mrs: [{ id: 201, iid: 9, proj: "team/api", title: "정산 수정 MR", updated: "2026-12-20T11:00:00Z" }] };
    srv.handler = gitlabServer(s);
    const { hub } = newHub();
    const c = await hub.connect({ kind: "gitlab", config: { baseUrl: srv.origin }, token: "glpat" });
    if (!c.ok) throw new Error(c.error);
    const r1 = await hub.sync(c.connection.id);
    expect(r1.ok).toBe(true);
    const items = hub.store.items({ connId: c.connection.id, limit: 10 });
    expect(items.find((i) => i.key === "team/api#5")).toMatchObject({ due: "2026-12-23", mine: true, open: true });
    expect(items.find((i) => i.key === "team/api!9")).toMatchObject({ kind: "pr", mine: true, labels: ["리뷰 요청"] });
    srv.reset();
    await hub.sync(c.connection.id);
    expect(srv.log.find((q) => q.path === "/api/v4/issues")!.query.get("updated_after")).toBe("2026-12-20T11:00:00Z");
  });

  it("Google Chat: 마지막 메시지 이후만, 멘션·다이렉트만 mine", async () => {
    const srv = await mk();
    const s = { spaces: [{ name: "spaces/AAA", displayName: "결제팀" }, { name: "spaces/BBB", displayName: "서연+지호", type: "DIRECT_MESSAGE" }], messages: [
      { space: "spaces/AAA", name: "spaces/AAA/messages/1", text: "잡담입니다", created: "2026-12-20T01:00:00Z", sender: "지호" },
      { space: "spaces/AAA", name: "spaces/AAA/messages/2", text: "@서연 환불 검토 부탁", created: "2026-12-20T02:00:00Z", sender: "지호", mention: true },
      { space: "spaces/BBB", name: "spaces/BBB/messages/3", text: "내일 배포 괜찮아?", created: "2026-12-20T03:00:00Z", sender: "지호" },
    ] };
    srv.handler = chatServer(s);
    const { hub } = newHub();
    const c = await hub.connect({ kind: "gchat", config: { baseUrl: srv.origin, displayName: "서연" }, token: "ya29" });
    if (!c.ok) throw new Error(c.error);
    // 보는 사람 이름은 멘션 비교에 쓰인다
    const r1 = await hub.sync(c.connection.id);
    expect(r1).toMatchObject({ ok: true, fetched: 3 });
    const items = hub.store.items({ connId: c.connection.id, limit: 10 });
    expect(items.filter((i) => i.mine).map((i) => i.text).sort()).toEqual(["@서연 환불 검토 부탁", "내일 배포 괜찮아?"]);
    srv.reset();
    s.messages.push({ space: "spaces/AAA", name: "spaces/AAA/messages/4", text: "새 글", created: "2026-12-21T02:00:00Z", sender: "지호" });
    const r2 = await hub.sync(c.connection.id);
    expect(r2.fetched).toBe(1);
    const q = srv.log.find((x) => x.path.endsWith("/messages"))!.query.get("filter")!;
    expect(q).toContain("2026-12-20T03:00:00Z");
  });

  it("Figma: 열린(해결 안 된) 최상위 댓글만 열린 일이고, 해결되면 닫힌다", async () => {
    const srv = await mk();
    const s = { comments: [
      { file: "F1", id: "c1", msg: "버튼 간격 수정 필요 @seoyeon", created: "2026-12-20T01:00:00Z" },
      { file: "F1", id: "c2", msg: "확인했습니다", created: "2026-12-20T02:00:00Z", parent: "c1" },
      { file: "F1", id: "c3", msg: "색상 확정", created: "2026-12-19T02:00:00Z", resolved: "2026-12-20T05:00:00Z" },
    ] };
    srv.handler = figmaServer(s);
    const { hub } = newHub();
    const c = await hub.connect({ kind: "figma", config: { baseUrl: srv.origin, fileKeys: ["F1"] }, token: "figd" });
    if (!c.ok) throw new Error(c.error);
    const r1 = await hub.sync(c.connection.id);
    expect(r1).toMatchObject({ ok: true, fetched: 2 }); // 답글은 제외
    const items = hub.store.items({ connId: c.connection.id, limit: 10 });
    expect(items.find((i) => i.extId.endsWith(":c1"))).toMatchObject({ open: true, mine: true, labels: ["멘션"] });
    expect(items.find((i) => i.extId.endsWith(":c3"))?.open).toBe(false);
    s.comments[0]!.resolved = "2026-12-21T01:00:00Z";
    const r2 = await hub.sync(c.connection.id);
    expect(r2.changed).toBe(1);
    expect(hub.store.items({ connId: c.connection.id, limit: 10 }).find((i) => i.extId.endsWith(":c1"))?.open).toBe(false);
  });
});

describe("기준 3: PC 를 껐다 켠 뒤에는 변경분만 가져온다(전체를 다시 받지 않는다)", () => {
  it("DB·보관소를 그대로 두고 허브를 새로 만들어도 마지막 위치부터 이어서 받는다", async () => {
    const dir = tempDir();
    const file = join(dir, "map.db");
    const srv = await mk();
    const s = { issues: Array.from({ length: 40 }, (_, i) => ({ repo: "acme/a", n: i + 1, title: `이슈 ${i + 1}`, updated: new Date(Date.parse("2026-12-10T00:00:00Z") + i * 3_600_000).toISOString(), assignee: "seoyeon" })) };
    srv.handler = githubServer(s);
    const vault = new MemoryVault();
    let hub = newHub({ file, vault }).hub;
    const c = await hub.connect({ kind: "github", config: { baseUrl: srv.origin }, token: "ghp_t" });
    if (!c.ok) throw new Error(c.error);
    expect((await hub.sync(c.connection.id)).fetched).toBe(40);
    // 앱을 끄고, 밤사이 이슈 2개가 바뀌었고, 다시 켠다
    s.issues[3]!.updated = "2026-12-21T03:00:00Z";
    s.issues[7]!.updated = "2026-12-21T04:00:00Z";
    srv.reset();
    hub = newHub({ file, vault }).hub; // 새 허브 = 앱 재시작
    const r = await hub.sync(c.connection.id);
    expect(r).toMatchObject({ ok: true, changed: 2, added: 0 });
    expect(r.fetched).toBeLessThanOrEqual(3); // 마지막 위치의 항목은 경계라 한 번 더 올 수 있다. 40개 전체가 아니다
    expect(srv.log.find((q) => q.path === "/issues")!.query.get("since")).toBe(new Date(Date.parse("2026-12-10T00:00:00Z") + 39 * 3_600_000).toISOString());
    // 아무것도 안 바뀌었으면 받는 것이 0 에 가깝다
    srv.reset();
    const r2 = await newHub({ file, vault }).hub.sync(c.connection.id);
    expect(r2.changed).toBe(0);
  });
});

describe("기준 2: 만료된 토큰은 사용자 개입 없이 갱신되고, 갱신이 안 되면 재연결을 안내한다", () => {
  async function oauthSetup(refreshOk: boolean) {
    const api = await mk();
    api.handler = (r) => {
      if (r.path === "/user") return r.headers.authorization === "Bearer access-OLD" ? { status: 401, json: {} } : r.headers.authorization === "Bearer access-NEW" ? { json: { login: "seoyeon" } } : { status: 401, json: {} };
      if (r.path === "/issues") return r.headers.authorization === "Bearer access-NEW" ? { json: [] } : { status: 401, json: {} };
      if (r.path === "/search/issues") return { json: { items: [] } };
      return undefined;
    };
    const tok = await mk();
    tok.handler = (r) => {
      if (r.path !== "/token") return undefined;
      const f = new URLSearchParams(r.body);
      if (!refreshOk || f.get("refresh_token") !== "refresh-1") return { status: 400, json: { error: "invalid_grant" } };
      return { json: { access_token: "access-NEW", refresh_token: "refresh-2", expires_in: 3600 } };
    };
    const { hub, vault } = newHub();
    const c = hub.store.create("github", "GitHub", { baseUrl: api.origin, auth: "oauth", oauth: { tokenUrl: `${tok.origin}/token`, clientId: "cid" } });
    await hub.auth.saveToken(c.id, "access-OLD", { refresh: "refresh-1", expiresInSec: 30 }); // 30초 뒤 만료 = 1분 안이라 곧바로 갱신 대상
    return { api, tok, hub, vault: vault as MemoryVault, c };
  }

  it("만료가 임박한 토큰은 동기화 전에 갱신되고(새 토큰·돌려받은 새 갱신 토큰 저장), 그 토큰으로 요청한다", async () => {
    const { api, tok, hub, vault, c } = await oauthSetup(true);
    const h = await hub.health(c.id);
    expect(h.ok, h.error).toBe(true);
    expect(new URLSearchParams(tok.log[0]!.body).get("grant_type")).toBe("refresh_token");
    expect(api.log[0]!.headers.authorization).toBe("Bearer access-NEW");
    expect(vault.data.get(`conn:${c.id}:token`)).toBe("access-NEW");
    expect(vault.data.get(`conn:${c.id}:refresh`)).toBe("refresh-2");
    expect(hub.store.get(c.id)!.status).toBe("connected");
  });

  it("서버가 401 을 주면(만료 시각을 모를 때도) 한 번 갱신해서 다시 시도한다", async () => {
    const { api, tok, hub, vault, c } = await oauthSetup(true);
    hub.store.setTokenExpiry(c.id, Date.now() + 3_600_000); // 만료 시각은 아직 먼 것으로 기록돼 있지만 서버가 거부한다
    await hub.auth.saveToken(c.id, "access-OLD", { refresh: "refresh-1", expiresInSec: 3600 });
    const r = await hub.sync(c.id);
    expect(r.ok, r.error).toBe(true);
    expect(tok.log.length).toBe(1);
    expect(api.log.some((q) => q.headers.authorization === "Bearer access-NEW")).toBe(true);
    expect(vault.data.get(`conn:${c.id}:token`)).toBe("access-NEW");
  });

  it("갱신이 거부되면 재연결 필요로 표시하고 안내 문구를 남기며, 자동 동기화에서 빠진다", async () => {
    const { hub, c } = await oauthSetup(false);
    const r = await hub.sync(c.id);
    expect(r.ok).toBe(false);
    expect(hub.store.get(c.id)!.status).toBe("needs_reauth");
    expect(hub.store.get(c.id)!.lastError).toContain("다시 연결");
    expect((await hub.syncAll()).length).toBe(0);
    const step = await hub.step.run({ trigger: "t", remainingTokens: 1 });
    expect(step.analyzed).toBe(0);
  });

  it("네트워크 끊김·서버 오류로 갱신에 실패한 것은 재연결 필요가 아니다(다음에 다시 해 본다). 갱신 요청은 겹쳐도 한 번만 나간다", async () => {
    const { tok, hub, c } = await oauthSetup(true);
    const orig = tok.handler;
    tok.handler = () => ({ status: 503, json: { error: "temporarily_unavailable" } });
    const r = await hub.sync(c.id);
    expect(r.ok).toBe(false);
    expect(hub.store.get(c.id)!.status).toBe("error"); // needs_reauth 가 아니다
    expect((await hub.syncAll()).length).toBe(1); // 자동 동기화에서 빠지지 않는다
    tok.handler = orig;
    tok.reset();
    const [a, b] = await Promise.all([hub.auth.refresh(hub.store.get(c.id)!), hub.auth.refresh(hub.store.get(c.id)!)]);
    expect(a).toBe("access-NEW");
    expect(b).toBe("access-NEW");
    expect(tok.log.length).toBe(1);
    expect(hub.store.get(c.id)!.status).toBe("connected");
  });

  it("403(이 항목에 권한 없음)은 연결 전체를 재연결 필요로 만들지 않는다", async () => {
    const srv = await mk();
    const h = githubServer({ issues: [] });
    srv.handler = (r) => h(r);
    const { hub } = newHub();
    const c = await hub.connect({ kind: "github", config: { baseUrl: srv.origin }, token: "ghp_t" });
    if (!c.ok) throw new Error(c.error);
    srv.handler = (r) => (r.path === "/issues" ? { status: 403, json: { message: "Resource protected by organization SAML enforcement" } } : h(r));
    const r = await hub.sync(c.connection.id);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("권한");
    expect(hub.store.get(c.connection.id)!.status).toBe("error");
  });

  it("개인 토큰(PAT)이 취소되면(401) 재연결을 안내한다", async () => {
    const srv = await mk();
    const h = githubServer({ issues: [] });
    srv.handler = (r) => h(r);
    const { hub } = newHub();
    const c = await hub.connect({ kind: "github", config: { baseUrl: srv.origin }, token: "ghp_t" });
    if (!c.ok) throw new Error(c.error);
    srv.handler = () => ({ status: 401, json: { message: "Bad credentials" } });
    const r = await hub.sync(c.connection.id);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("다시 연결");
    expect(hub.store.get(c.connection.id)!.status).toBe("needs_reauth");
  });

  it("브라우저 로그인(OAuth PKCE): 사용자가 로그인하면 코드를 받아 교환하고, state·PKCE 가 맞는다", async () => {
    const idp = await mk();
    let seenChallenge = "";
    idp.handler = (r) => {
      if (r.path === "/authorize") {
        seenChallenge = r.query.get("code_challenge") ?? "";
        const back = new URL(r.query.get("redirect_uri")!);
        back.searchParams.set("code", "CODE1");
        back.searchParams.set("state", r.query.get("state")!);
        return { status: 302, headers: { location: back.toString() }, text: "" };
      }
      if (r.path === "/token") {
        const f = new URLSearchParams(r.body);
        const ok = f.get("code") === "CODE1" && createHash("sha256").update(f.get("code_verifier")!).digest("base64url") === seenChallenge;
        return ok ? { json: { access_token: "AT", refresh_token: "RT", expires_in: 3600 } } : { status: 400, json: { error: "invalid_grant" } };
      }
      return undefined;
    };
    const { hub } = newHub();
    const t = await oauthLogin({
      authorizeUrl: `${idp.origin}/authorize`, tokenUrl: `${idp.origin}/token`, clientId: "cid", scopes: ["a", "b"], http: hub.httpFor({ kind: "github", config: { baseUrl: idp.origin } }),
      openBrowser: async (url) => { // 사용자가 브라우저에서 로그인·동의했다고 보고 인가 주소를 연다
        const r = await fetch(url, { redirect: "manual" });
        await fetch(r.headers.get("location")!);
      },
    });
    expect(t).toMatchObject({ access_token: "AT", refresh_token: "RT" });
    const auth = new URL(idp.log[0]!.path, idp.origin);
    void auth;
    expect(idp.log[0]!.query.get("code_challenge_method")).toBe("S256");
    expect(idp.log[0]!.query.get("scope")).toBe("a b");
    // state 가 다르면 거부한다
    await expect(oauthLogin({ authorizeUrl: `${idp.origin}/authorize`, tokenUrl: `${idp.origin}/token`, clientId: "cid", scopes: [], http: hub.httpFor({ kind: "github", config: { baseUrl: idp.origin } }), timeoutMs: 3000,
      openBrowser: async (url) => { const u = new URL(url); await fetch(`${u.searchParams.get("redirect_uri")}?code=X&state=WRONG`); } })).rejects.toThrow(/state/);
  });
});

describe("기준 1: 토큰은 Windows 자격 증명 관리자에만 있다 (실제 자격 증명 관리자)", () => {
  it("연결 뒤 앱 데이터 폴더·DB·시험 폴더 전체를 뒤져도 평문 토큰이 0건이고, 자격 증명 관리자에는 있다", async () => {
    const dir = tempDir();
    const secretDir = join(dir, "data");
    mkdirSync(secretDir);
    const TOKEN = "ghp_PLAINTEXT_PROBE_9f8e7d6c5b4a3210ZZ";
    const REFRESH = "rt_PLAINTEXT_PROBE_1122334455667788QQ";
    const srv = await mk();
    srv.handler = githubServer({ issues: [{ repo: "acme/a", n: 1, title: "t", updated: "2026-12-20T00:00:00Z", assignee: "seoyeon" }] });
    const vault = new WindowsCredentialVault(join(secretDir, "vault"), `DrCoTest${Date.now()}:`);
    const dbFile = join(secretDir, "map.db");
    const { hub, db } = newHub({ file: dbFile, vault });
    const audit = new AuditLog(join(secretDir, "audit"));
    const c = await hub.connect({ kind: "github", config: { baseUrl: srv.origin }, token: TOKEN, refreshToken: REFRESH, expiresInSec: 3600 });
    if (!c.ok) throw new Error(c.error);
    await hub.sync(c.connection.id);
    createExtTools({ hub, queue: createExtSystem(hub).queue, audit }).find((t) => t.name === "ext_search")!.run({ query: "t" });
    db.close();
    // 저장된 토큰은 보관소에서 읽힌다
    expect(await new WindowsCredentialVault(join(secretDir, "vault"), (vault as unknown as { prefix: string }).prefix).get(`conn:${c.connection.id}:token`)).toBe(TOKEN);
    expect(execFileSync("cmdkey", ["/list"], { encoding: "utf8" })).toContain(`conn:${c.connection.id}:token`);
    // 디스크 전체(앱 데이터 폴더 전부, SQLite 파일의 원시 바이트 포함)에 평문이 없다
    const hits: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else { const b = readFileSync(p); if (b.includes(TOKEN) || b.includes(REFRESH)) hits.push(p); } } };
    walk(dir);
    expect(hits).toEqual([]);
    // 연결을 끊으면 보관소에서도 사라진다
    const { hub: h2 } = newHub({ file: dbFile, vault });
    await h2.disconnect(c.connection.id);
    expect(execFileSync("cmdkey", ["/list"], { encoding: "utf8" })).not.toContain(`conn:${c.connection.id}:token`);
  }, 120_000);
});

describe("기준 4: 외부 항목이 일 모델 항목과 연결되어 브리핑에 함께 나온다", () => {
  it("문서·일감에 적힌 번호·주소로 연결하고, 번호가 더 긴 번호의 일부일 때는 연결하지 않는다", async () => {
    const jira = await mk();
    jira.handler = jiraServer({ issues: [
      { key: "ORD-12", summary: "환불 API 구현", updated: "2026-12-20T10:00:00Z", status: "In Progress", cat: "indeterminate", assignee: "이서연", due: "2026-12-20" },
      { key: "ORD-1", summary: "다른 이슈", updated: "2026-12-20T10:00:00Z", status: "To Do", cat: "new", assignee: "이서연" },
    ] });
    const gh = await mk();
    gh.handler = githubServer({ issues: [{ repo: "acme/orderhub", n: 34, title: "refunds.py 충돌", updated: "2026-12-20T09:00:00Z", assignee: "seoyeon" }] });
    const { hub, db } = newHub();
    ensureWorkSchema(db);
    const nowIso = "2026-12-20T00:00:00Z";
    const put = db.prepare("INSERT INTO work_items (id, root_id, kind, text, owner, due, status, flow, project, flags, first_seen_at, updated_at) VALUES (?, 'r1', 'todo', ?, NULL, NULL, 'open', '기타', NULL, '[]', ?, ?)");
    put.run("w1", "환불 API 구현 완료", nowIso, nowIso);
    put.run("w2", "충돌 해결 후 병합", nowIso, nowIso);
    put.run("w3", "무관한 일", nowIso, nowIso);
    const src = db.prepare("INSERT INTO work_item_sources (item_id, root_id, rel_path, loc, anchor, content_hash, state, mention_status) VALUES (?, 'r1', 'a.md', NULL, ?, 'h', 'verified', 'open')");
    src.run("w1", "- [ ] ORD-12 환불 API 구현 완료");
    src.run("w2", "https://github.com/acme/orderhub/issues/34 충돌 해결");
    src.run("w3", "ORD-123 은 다른 이슈");
    for (const [k, srv, cfg, tok] of [["jira", jira, { flavor: "cloud" as const, email: "seoyeon@example.com" }, "t"], ["github", gh, {}, "t"]] as const) {
      const c = await hub.connect({ kind: k, config: { baseUrl: srv.origin, ...cfg }, token: tok });
      if (!c.ok) throw new Error(c.error);
      await hub.sync(c.connection.id);
    }
    // 시험 서버 주소 대신 실제 주소 형태를 일감에 적었으므로, GitHub 항목의 url 을 그 형태로 맞춘다
    db.prepare("UPDATE ext_items SET url = 'https://github.com/acme/orderhub/issues/34' WHERE key = 'acme/orderhub#34'").run();
    hub.link();
    // 같은 글에 더 긴 번호가 먼저 나와도 뒤의 정확한 번호를 찾는다
    put.run("w4", "ORD-123 과 별개로 ORD-1 도 확인", nowIso, nowIso);
    hub.link();
    expect(hub.linkedWorkItems(db.prepare("SELECT conn_id c FROM ext_items WHERE key = 'ORD-1'").get()!.c as string, "jira:ORD-1")).toEqual(["w4"]);
    db.prepare("DELETE FROM work_items WHERE id = 'w4'").run();
    hub.link();
    const links = db.prepare("SELECT ext_id, work_item_id, via FROM ext_links ORDER BY ext_id, work_item_id").all() as { ext_id: string; work_item_id: string; via: string }[];
    expect(links).toEqual([{ ext_id: "github:acme/orderhub#34", work_item_id: "w2", via: "주소" }, { ext_id: "jira:ORD-12", work_item_id: "w1", via: "번호" }]);
    // ORD-1 은 w3 의 "ORD-123" 에 연결되지 않는다
    const entries = hub.externalEntries(12, "2026-12-21");
    expect(entries.map((e) => e.linkLabel).sort()).toEqual(["GitHub acme/orderhub#34", "Jira ORD-1", "Jira ORD-12"].sort());
    expect(entries.find((e) => e.linkLabel === "Jira ORD-1")!.linkedItemIds).toEqual([]);
    const e12 = entries.find((e) => e.linkLabel === "Jira ORD-12")!;
    expect(e12.linkedItemIds).toEqual(["w1"]);
    expect(e12.reason).toContain("일 모델 연결: 환불 API 구현 완료");
    expect(e12.reason).toContain("기한 2026-12-20 지남");
    // 브리핑: 외부 구역이 나오고 항목마다 도구 주소가 붙는다(AI 없음)
    const b = buildBriefing(db, { today: "2026-12-21", external: entries });
    const sec = b.sections.find((x) => x.id === "external")!;
    expect(sec.title).toBe("외부 도구에서 챙길 일");
    expect(sec.entries.length).toBe(3);
    for (const e of sec.entries) expect(e.links?.[0]?.url).toMatch(/^http/);
    expect(buildBriefing(db, { today: "2026-12-21" }).sections.some((x) => x.id === "external")).toBe(false);
  });
});
