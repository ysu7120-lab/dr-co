import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { MockServer } from "../../../packages/connectors/test/mock.js";
import { chatServer, figmaServer, githubServer, gitlabServer, jiraServer } from "../../../packages/connectors/test/fixtures.js";

const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ELECTRON = join(REPO, "node_modules", "electron", "dist", "electron.exe");
const tmpParent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(tmpParent, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(tmpParent, "cn-")));
const workspace = join(dir, "workspace");
cpSync(join(REPO, "tests", "workspace"), workspace, { recursive: true });
const prefix = `DrCoE2E${Date.now()}:`;
const servers: MockServer[] = [];
afterAll(() => {
  servers.forEach((s) => s.close());
  // 시험이 만든 자격 증명을 지운다(하나가 실패해도 나머지를 계속 지운다)
  let list = "";
  try { list = execFileSync("cmdkey", ["/list"], { encoding: "utf8" }); } catch { /* 없다 */ }
  for (const m of list.matchAll(/target=(DrCoE2E\d+:\S+)/g)) {
    if (!m[1]!.startsWith(prefix)) continue;
    try { execFileSync("cmdkey", [`/delete:${m[1]}`], { stdio: "ignore" }); } catch { /* 이미 없다 */ }
  }
});

describe("데스크톱 앱: 외부 도구 연결 (실제 Electron 창, 가짜 외부 서버)", () => {
  it("화면에서 연결 → 브리핑에 외부 구역과 주소 → 주소 열기 → 승인함 카드 승인 → 댓글이 정확히 한 번 나간다. 토큰은 디스크에 없다", async () => {
    const mk = async (h: any) => { const s = await new MockServer().start(); s.handler = h; servers.push(s); return s; };
    const jiraPosts: unknown[] = [];
    const jiraH = jiraServer({ issues: [
      { key: "ORD-12", summary: "환불 API 구현", updated: "2026-12-20T10:00:00Z", status: "In Progress", cat: "indeterminate", assignee: "이서연", due: "2026-12-19" },
    ] });
    const jira = await mk((r: any) => { if (r.path === "/__posts") return { json: jiraPosts }; if (r.method === "POST") jiraPosts.push({ path: r.path, body: JSON.parse(r.body) }); return jiraH(r); });
    const gh = await mk(githubServer({ issues: [{ repo: "acme/orderhub", n: 34, title: "refunds.py 충돌", updated: "2026-12-20T09:00:00Z", assignee: "seoyeon" }] }));
    const gl = await mk(gitlabServer({ issues: [{ id: 1, iid: 5, proj: "team/api", title: "정산 API 버그", updated: "2026-12-20T09:00:00Z", due: "2026-12-23", assignee: "seoyeon" }] }));
    const ch = await mk(chatServer({ spaces: [{ name: "spaces/AAA", displayName: "결제팀" }], messages: [{ space: "spaces/AAA", name: "spaces/AAA/messages/1", text: "@서연 환불 검토 부탁", created: "2026-12-20T02:00:00Z", sender: "지호", mention: true }] }));
    const fg = await mk(figmaServer({ comments: [{ file: "F1", id: "c1", msg: "버튼 간격 수정 필요 @seoyeon", created: "2026-12-20T01:00:00Z" }] }));
    const out = join(dir, "connect.json");
    const userData = join(dir, "userData");
    const r = await new Promise<Record<string, any>>((resolve, reject) => {
      const p = spawn(ELECTRON, [APP], {
        env: { ...process.env, DRCO_USER_DATA: userData, DRCO_SELFTEST: "connect", DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: join(dir, "shots"), DRCO_SELFTEST_GRANT: workspace, DRCO_VAULT_PREFIX: prefix, ELECTRON_ENABLE_LOGGING: "1",
          DRCO_SELFTEST_SERVERS: JSON.stringify({ jira: jira.origin, github: gh.origin, gitlab: gl.origin, gchat: ch.origin, figma: fg.origin }) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      p.stdout.on("data", (d) => (log += d));
      p.stderr.on("data", (d) => (log += d));
      const timer = setTimeout(() => { p.kill(); reject(new Error("시간 초과\n" + log.slice(-1500))); }, 240_000);
      p.on("exit", () => {
        clearTimeout(timer);
        if (!existsSync(out)) return reject(new Error("결과 파일이 없다\n" + log.slice(-1500)));
        resolve(JSON.parse(readFileSync(out, "utf8")));
      });
    });
    expect(r.error, JSON.stringify(r.snapshot)).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.msgs).toEqual(["연결했습니다", "연결했습니다", "연결했습니다", "연결했습니다"]);
    expect(r.gchat).toBe(true);
    expect(r.connList.length).toBe(5);
    expect(r.connList.every((t: string) => t.includes("연결됨"))).toBe(true);
    // 브리핑: 외부 구역, 도구 주소가 붙은 항목
    expect(r.extEntries.some((t: string) => t.includes("환불 API 구현"))).toBe(true);
    expect(r.extEntries.some((t: string) => t.includes("정산 API 버그"))).toBe(true);
    expect(r.extEntries.some((t: string) => t.includes("환불 검토 부탁") || t.includes("누군가") || t.includes("지호"))).toBe(true);
    expect(r.linkLabels.some((t: string) => t.includes("Jira ORD-12"))).toBe(true);
    expect(r.opened.length).toBe(1);
    expect(r.opened[0]).toMatch(/^http/);
    // 외부 쓰기: 카드를 누르기 전에는 0, 누른 뒤 정확히 1
    expect(r.proposed).toBe(true);
    expect(r.card).toContain("보내면 되돌릴 수 없습니다");
    expect(r.postsBefore).toEqual([]);
    expect(r.postsAfter).toHaveLength(1);
    expect((r.postsAfter as any[])[0].path).toBe("/rest/api/3/issue/ORD-12/comment");
    expect(r.console).toEqual([]);
    // 토큰: 자격 증명 관리자에는 있고, 앱 데이터·시험 폴더 어디에도 평문이 없다
    const list = execFileSync("cmdkey", ["/list"], { encoding: "utf8" });
    expect(list).toContain(`${prefix}conn:`);
    const tokens = ["JIRA-E2E-TOKEN-1111", "GH-E2E-TOKEN-2222", "GL-E2E-TOKEN-3333", "FIG-E2E-TOKEN-4444", "ya29.E2E"];
    const hits: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else { const b = readFileSync(p); if (tokens.some((t) => b.includes(t))) hits.push(p); } } };
    walk(dir);
    expect(hits).toEqual([]);
    for (const f of ["18-connectors.png", "19-briefing-external.png", "20-ext-card.png"]) expect(existsSync(join(dir, "shots", f))).toBe(true);
  }, 300_000);
});
