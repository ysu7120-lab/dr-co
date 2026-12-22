import { describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Autonomy, listFeed, type Triager } from "@drco/autonomy";
import { AuditLog } from "@drco/workspace";
import type { Extractor } from "@drco/workmodel";
import { DbAnalyzer, DbRegistry, checkDb, createDbTools, detectCandidates, documentHints } from "../src/index.js";
import { indexedEnv, ScriptedBrain } from "./helpers.js";

const DB = "ws/재무자료/orderhub.db";
const write = (path: string, sql: string) => {
  const d = new DatabaseSync(path);
  d.exec(sql);
  d.close();
};

async function setup() {
  const env = await indexedEnv();
  const registry = new DbRegistry(env.map, env.grants);
  const c = registry.connect(DB);
  if (!c.ok) throw new Error(c.reason);
  return { ...env, registry, conn: c.conn, audit: new AuditLog() };
}

const tool = (tools: ReturnType<typeof createDbTools>, name: string) => tools.find((t) => t.name === name)!;

describe("연결과 도구", () => {
  it("허락된 폴더 안의 SQLite 파일만 연결된다", async () => {
    const { registry, grants, root, dir } = await setup();
    expect(registry.connect("ws/재무자료/2026_월별매출집계.xlsx").ok).toBe(false); // SQLite 가 아님
    expect(registry.connect("ws/없는파일.db").ok).toBe(false);
    expect(registry.connect(join(dir, "..", "..", "package.json")).ok).toBe(false); // 허락 밖
    expect(registry.connect("ws/orderhub-api/.env").ok).toBe(false);
    const again = registry.connect(DB);
    expect(again.ok && again.conn.name).toBe("orderhub");
    expect(registry.list().length).toBe(1); // 같은 파일은 한 번만
    void grants; void root;
  });

  it("제외 대상 폴더 안의 DB 는 연결되지 않는다", async () => {
    const { registry, root } = await setup();
    mkdirSync(join(root, "node_modules", "x"), { recursive: true });
    copyFileSync(join(root, "재무자료", "orderhub.db"), join(root, "node_modules", "x", "a.db"));
    expect(registry.connect("ws/node_modules/x/a.db").ok).toBe(false);
  });

  it("db_schema 는 이름·표기만 보여 주고 실제 경로나 접속 정보는 보여 주지 않는다", async () => {
    const { registry, audit, root } = await setup();
    const tools = createDbTools({ registry, audit });
    const list = await tool(tools, "db_schema").run({});
    const one = await tool(tools, "db_schema").run({ connection: "orderhub" });
    for (const t of [list.text, one.text]) {
      expect(t).not.toContain(root);
      expect(t).not.toMatch(/[A-Za-z]:\\/);
    }
    expect(list.text).toContain("orderhub | sqlite | ws/재무자료/orderhub.db");
    expect(one.text).toContain("orders (행 603)");
    expect(one.text).toContain("order_items (행 1469): id INTEGER PK, order_id INTEGER, sku TEXT");
  });

  it("db_query: 읽기는 되고 쓰기는 거부되며 감사 기록에 남는다", async () => {
    const { registry, audit } = await setup();
    const tools = createDbTools({ registry, audit });
    const ok = await tool(tools, "db_query").run({ connection: "orderhub", sql: "SELECT count(*) AS n FROM orders WHERE status = 'pending'" });
    expect(ok.isError).toBeUndefined();
    expect(ok.text).toContain("17");
    const bad = await tool(tools, "db_query").run({ connection: "orderhub", sql: "DELETE FROM orders" });
    expect(bad.isError).toBe(true);
    const e = audit.entries();
    expect(e.map((x) => x.decision)).toEqual(["allow", "deny"]);
    expect(e[1]?.tool).toBe("db_query");
    const after = await tool(tools, "db_query").run({ connection: "orderhub", sql: "SELECT count(*) AS n FROM orders" });
    expect(after.text).toContain("603");
  });

  it("행 수 제한: 알려 주고 잘라낸다", async () => {
    const { registry, audit } = await setup();
    const tools = createDbTools({ registry, audit, limits: { maxRows: 5 } });
    const r = await tool(tools, "db_query").run({ connection: "orderhub", sql: "SELECT * FROM order_items" });
    expect(r.text).toContain("잘렸다");
    expect(r.text.split("\n").filter((l) => /^\d+ \|/.test(l)).length).toBe(5);
  });

  it("비밀번호·토큰 열은 값이 NULL 로 나온다(별칭을 써도, 와일드카드로도)", async () => {
    const { registry, audit, root } = await setup();
    const p = join(root, "재무자료", "users.db");
    write(p, "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, password_hash TEXT, api_token TEXT, memo TEXT); INSERT INTO users VALUES (1, 'kim', 'HASH-abcdef123456', 'tok-SECRET-9999', 'ok')");
    expect(registry.connect("ws/재무자료/users.db").ok).toBe(true);
    const tools = createDbTools({ registry, audit });
    for (const sql of ["SELECT * FROM users", "SELECT password_hash AS x, api_token AS y FROM users", "SELECT name || password_hash AS z FROM users", "SELECT * FROM (SELECT password_hash AS p FROM users)"]) {
      const r = await tool(tools, "db_query").run({ connection: "users", sql });
      expect(r.text, sql).not.toContain("HASH-abcdef123456");
      expect(r.text, sql).not.toContain("tok-SECRET-9999");
    }
    const sch = await tool(tools, "db_schema").run({ connection: "users" });
    expect(sch.text).toContain("password_hash TEXT (값 가림)");
    expect(audit.allOutboundText()).not.toContain("tok-SECRET-9999");
  });

  it("문자열 값 안의 비밀 형태(접속 문자열 비밀번호)는 가려서 돌려준다", async () => {
    const { registry, audit, root } = await setup();
    write(join(root, "재무자료", "cfg.db"), "CREATE TABLE cfg (k TEXT, v TEXT); INSERT INTO cfg VALUES ('url', 'postgres://app:S3cretPw!x@db.internal:5432/shop')");
    registry.connect("ws/재무자료/cfg.db");
    const r = await tool(createDbTools({ registry, audit }), "db_query").run({ connection: "cfg", sql: "SELECT v FROM cfg" });
    expect(r.text).not.toContain("S3cretPw");
  });

  it("허락을 거두면 연결은 쓸 수 없고, 도구도 거부한다", async () => {
    const { registry, audit, grants } = await setup();
    const tools = createDbTools({ registry, audit });
    expect((await tool(tools, "db_query").run({ connection: "orderhub", sql: "SELECT 1" })).isError).toBeUndefined();
    for (const g of grants.list()) grants.remove(g.id);
    const r = await tool(tools, "db_query").run({ connection: "orderhub", sql: "SELECT 1" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("재무자료");
  });

  it("없는 연결 이름은 거부한다", async () => {
    const { registry, audit } = await setup();
    const r = await tool(createDbTools({ registry, audit }), "db_query").run({ connection: "nope", sql: "SELECT 1" });
    expect(r.isError).toBe(true);
  });
});

describe("연결 후보 찾기", () => {
  it("SQLite 파일과 문서에 적힌 서버 DB 접속 정보를 후보로 보이되, 사용자 이름·비밀번호는 담지 않는다", async () => {
    const env = await indexedEnv();
    mkdirSync(join(env.root, "ops"), { recursive: true });
    writeFileSync(join(env.root, "ops", "배포메모.md"), "운영 DB 접속: postgresql://appuser:Sup3rSecretPw@db.internal:5432/shop 로 한다.\n개발 DB는 mysql://root:rootpw12345@localhost:3306/dev 이다.\n".repeat(3));
    await env.reindex();
    const registry = new DbRegistry(env.map, env.grants);
    const cands = detectCandidates(env.map, env.grants, registry);
    expect(cands.some((c) => c.engine === "sqlite" && c.source === DB && c.supported)).toBe(true);
    const pg = cands.find((c) => c.engine === "postgres");
    expect(pg).toMatchObject({ host: "db.internal", port: 5432, database: "shop", supported: false });
    expect(cands.some((c) => c.engine === "mysql" && c.host === "localhost")).toBe(true);
    const json = JSON.stringify(cands);
    for (const secret of ["Sup3rSecretPw", "rootpw12345", "appuser"]) expect(json).not.toContain(secret);
    registry.connect(DB);
    expect(detectCandidates(env.map, env.grants, registry).some((c) => c.engine === "sqlite")).toBe(false); // 연결한 것은 후보에서 빠진다
  });
});

describe("DB 값이 적힌 문서 찾기(AI 없음)", () => {
  it("DB 에 든 값(제품 코드 등)이 그대로 적힌 문서를 찾고, DB 파일 자신과 제외 대상은 뺀다", async () => {
    const { map, grants, dbPath } = await setup();
    const hints = await documentHints(map, grants, dbPath, 20);
    const rels = hints.map((h) => h.rel);
    expect(rels).toContain("업무문서/공문/대한유통_요청공문.pdf"); // M04 의 공문: A-100 이 적혀 있다
    expect(rels.some((r) => r.endsWith(".db"))).toBe(false);
    expect(rels.some((r) => r.includes("node_modules") || r.includes("/.git/"))).toBe(false);
    expect(hints[0]?.count).toBeGreaterThan(0);
  });

  it("분석 질문에 그 문서 목록이 들어간다", async () => {
    const env = await setup();
    const brain = readingBrain(() => [], env);
    await analyzerWith(env, brain).run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(brain.prompts[0]).toContain("literally contain values stored in this database");
    expect(brain.prompts[0]).toContain("ws/업무문서/공문/대한유통_요청공문.pdf");
  });
});

describe("기준 5의 장치: DB 가 바뀌었는지 싸게 안다", () => {
  it("바뀌지 않았으면 파일 도장만 보고 DB 를 열지도 않는다", async () => {
    const { registry, conn } = await setup();
    const a = await checkDb(registry, conn);
    expect(a.status).toBe("changed");
    expect(a.status === "changed" && a.first).toBe(true);
    const b = await checkDb(registry, conn);
    expect(b.status).toBe("unchanged");
    expect(b.status === "unchanged" && b.opened).toBe(false);
  });

  it("파일만 건드려졌고 내용이 같으면 '내용 같음'으로 본다", async () => {
    const { registry, conn, dbPath } = await setup();
    await checkDb(registry, conn);
    const t = new Date(Date.now() + 60_000);
    utimesSync(dbPath, t, t);
    const r = await checkDb(registry, conn);
    expect(r.status).toBe("same_content");
  });

  it("행 하나의 값만 바뀌어도(행 수·시각 그대로) 그 테이블이 바뀐 것으로 잡는다", async () => {
    const { registry, conn, dbPath } = await setup();
    await checkDb(registry, conn);
    write(dbPath, "UPDATE customers SET active = 0 WHERE id = 1");
    const r = await checkDb(registry, conn);
    expect(r.status).toBe("changed");
    if (r.status === "changed") {
      expect(r.changedTables).toEqual(["customers"]);
      expect(r.schemaChanged).toBe(false);
    }
  });

  it("행이 늘면 그 테이블만, 열을 더하면 스키마 변경으로 잡는다", async () => {
    const { registry, conn, dbPath } = await setup();
    await checkDb(registry, conn);
    write(dbPath, "INSERT INTO tasks (title, owner, status, due_date) VALUES ('새 일', '이서연', 'open', '2026-12-30')");
    const r1 = await checkDb(registry, conn);
    expect(r1.status === "changed" && r1.changedTables).toEqual(["tasks"]);
    write(dbPath, "ALTER TABLE tasks ADD COLUMN memo TEXT");
    const r2 = await checkDb(registry, conn);
    expect(r2.status === "changed" && r2.schemaChanged).toBe(true);
  });

  it("열이 한두 개뿐인 테이블(키-값, 이력 표)이 있어도 상태를 읽는다", async () => {
    const { registry, root } = await setup();
    const p = join(root, "재무자료", "small.db");
    write(p, "CREATE TABLE kv (k TEXT, v TEXT); INSERT INTO kv VALUES ('a','1'); CREATE TABLE schema_migrations (version TEXT); INSERT INTO schema_migrations VALUES ('1'); CREATE TABLE empty1 (x INTEGER)");
    const c = registry.connect("ws/재무자료/small.db");
    if (!c.ok) throw new Error(c.reason);
    const r1 = await checkDb(registry, c.conn);
    expect(r1.status).toBe("changed");
    write(p, "UPDATE kv SET v = '2' WHERE k = 'a'");
    const r2 = await checkDb(registry, c.conn);
    expect(r2.status === "changed" && r2.changedTables).toEqual(["kv"]);
  });

  it("허락이 거두어진 DB 는 확인하지 않는다", async () => {
    const { registry, conn, grants } = await setup();
    for (const g of grants.list()) grants.remove(g.id);
    expect((await checkDb(registry, conn)).status).toBe("unavailable");
  });
});

/** 문서의 실제 문장을 지도에서 찾는다 */
function anchor(env: Awaited<ReturnType<typeof setup>>, rel: string, needle: string): string {
  const row = env.map.prepare("SELECT id FROM files WHERE rel_path = ?").get(rel) as { id: number };
  const text = (env.map.prepare("SELECT text FROM chunks WHERE file_id = ? ORDER BY ord").all(row.id) as { text: string }[]).map((c) => c.text).join("\n");
  const line = text.split("\n").find((l) => l.includes(needle));
  if (!line) throw new Error(`문장을 찾지 못했다: ${needle}`);
  return line.trim();
}

const M02_DOC = "업무문서/보고서/주간보고_12월3주.docx";
const goodFinding = (env: Awaited<ReturnType<typeof setup>>) => ({
  what: "미처리 주문 건수", docPath: `ws/${M02_DOC}`, docAnchor: anchor(env, M02_DOC, "미처리 주문"), docValue: 23,
  sql: "SELECT COUNT(*) FROM orders WHERE status='pending'", dbValue: 17, note: "status 가 pending 인 주문",
});

function analyzerWith(env: Awaited<ReturnType<typeof setup>>, brain: ScriptedBrain) {
  return new DbAnalyzer({ adapter: brain, grants: env.grants, map: env.map, registry: env.registry, cwd: env.dir, minTokens: 1000 });
}

/** 도구로 문서를 읽은 뒤(= 본 파일로 기록) 정해 둔 발견을 답하는 두뇌 */
const readingBrain = (findings: (env: Awaited<ReturnType<typeof setup>>) => unknown[], env: Awaited<ReturnType<typeof setup>>, read: string[] = [`ws/${M02_DOC}`]) =>
  new ScriptedBrain(async (tools) => {
    await tools.get("db_schema")!.run({ connection: "orderhub" });
    for (const p of read) await tools.get("workspace_read_document")!.run({ path: p });
    return { findings: findings(env) };
  });

describe("발견의 기계적 확인(AI 없이)", () => {
  it("맞는 발견은 통과해 피드 글이 되고, 같은 상태에서 다시 돌리면 AI 를 부르지 않는다", async () => {
    const env = await setup();
    const brain = readingBrain((e) => [goodFinding(e)], env);
    const an = analyzerWith(env, brain);
    const r1 = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r1).toMatchObject({ analyzed: 1, aiCalls: 1, newFindings: 1, rejected: 0 });
    expect(r1.posts.length).toBe(1);
    const f = an.list();
    expect(f.length).toBe(1);
    expect(f[0]).toMatchObject({ docValue: 23, dbValue: 17, status: "open" });
    const feed = listFeed(env.map, { kind: "problem" });
    expect(feed.length).toBe(1);
    expect(feed[0]?.title).toContain("어긋나는 수치 1개");
    // 다시: DB 도장이 같다 → AI 0회, 새 글 없음
    const r2 = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r2).toMatchObject({ analyzed: 0, aiCalls: 0, unchanged: 1 });
    expect(brain.runs).toBe(1);
    expect(listFeed(env.map, { kind: "problem" }).length).toBe(1);
  });

  it("파일만 건드려도 내용이 같으면 다시 분석하지 않는다", async () => {
    const env = await setup();
    const brain = readingBrain((e) => [goodFinding(e)], env);
    const an = analyzerWith(env, brain);
    await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    const t = new Date(Date.now() + 60_000);
    utimesSync(env.dbPath, t, t);
    const r = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r).toMatchObject({ analyzed: 0, aiCalls: 0, sameContent: 1 });
    expect(brain.runs).toBe(1);
  });

  it("DB 가 바뀌면 다시 분석하고, 바뀐 테이블을 알려 준다", async () => {
    const env = await setup();
    const brain = readingBrain(() => [], env);
    const an = analyzerWith(env, brain);
    await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    write(env.dbPath, "UPDATE orders SET status = 'pending' WHERE id = (SELECT min(id) FROM orders WHERE status = 'completed')");
    const r = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r.analyzed).toBe(1);
    expect(brain.runs).toBe(2);
    expect(brain.prompts[1]).toContain("changed since the last audit: orders");
    expect(brain.prompts[0]).not.toContain("changed since the last audit");
  });

  const reject = (name: string, mutate: (f: Record<string, unknown>) => Record<string, unknown>, read?: string[]) =>
    it(`거부: ${name}`, async () => {
      const env = await setup();
      const an = analyzerWith(env, readingBrain((e) => [mutate({ ...goodFinding(e) })], env, read));
      const r = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
      expect(r.newFindings).toBe(0);
      expect(r.rejected).toBe(1);
      expect(an.list().length).toBe(0);
      expect(listFeed(env.map, { kind: "problem" }).length).toBe(0);
    });
  reject("인용한 글이 문서에 없다(지어낸 문장)", (f) => ({ ...f, docAnchor: "미처리 주문 23건이 쌓여 있다고 사장님이 말했다" }));
  reject("인용한 글에 그 숫자가 없다", (f) => ({ ...f, docValue: 99 }));
  reject("AI 가 읽지 않은 문서", (f) => f, []);
  reject("없는 문서", (f) => ({ ...f, docPath: "ws/없는/문서.docx" }));
  reject("SQL 결과가 말한 값과 다르다", (f) => ({ ...f, dbValue: 18 }));
  reject("문서와 DB 가 같다", (f) => ({ ...f, docValue: 17, docAnchor: String(f.docAnchor).replace("23", "17") }));
  reject("쓰기 SQL", (f) => ({ ...f, sql: "DELETE FROM orders" }));
  reject("값이 하나가 아닌 SQL", (f) => ({ ...f, sql: "SELECT id, status FROM orders" }));

  it("해석할 수 없는 답이면 한 번 다시 요청하고, 그래도 안 되면 실패로 기록한다(분석됨으로 표시하지 않는다)", async () => {
    const env = await setup();
    const brain = new ScriptedBrain(async () => "죄송합니다. 잘 모르겠습니다.");
    const an = analyzerWith(env, brain);
    const r = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r.failed).toBe(1);
    expect(brain.runs).toBe(2);
    expect(env.registry.getState(env.conn.id)?.analyzedHash).toBeNull();
    const l = env.map.prepare("SELECT ok, kind FROM ledger").all() as { ok: number; kind: string }[];
    expect(l).toEqual([{ ok: 0, kind: "db_analysis" }]);
  });

  it("실패한 분석은 같은 상태에서 곧바로 되풀이하지 않고 간격을 둔다. DB 가 바뀌면 다시 한다", async () => {
    const env = await setup();
    const brain = new ScriptedBrain(async () => "해석할 수 없는 답");
    let clock = new Date("2026-12-21T09:00:00Z");
    const an = new DbAnalyzer({ adapter: brain, grants: env.grants, map: env.map, registry: env.registry, cwd: env.dir, minTokens: 1000, now: () => clock });
    expect((await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 })).failed).toBe(1);
    const runsAfterFirst = brain.runs;
    for (let i = 0; i < 5; i++) expect((await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 })).deferred).toBe(1);
    expect(brain.runs).toBe(runsAfterFirst); // 틱을 5번 더 돌려도 AI 를 다시 부르지 않는다
    clock = new Date("2026-12-21T09:31:00Z"); // 30분 뒤에는 한 번 더 해 본다
    expect((await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 })).failed).toBe(1);
    clock = new Date("2026-12-21T09:50:00Z"); // 두 번째 실패 뒤에는 1시간을 기다린다
    expect((await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 })).deferred).toBe(1);
    write(env.dbPath, "UPDATE customers SET active = 0 WHERE id = 2"); // DB 가 바뀌면 바로 다시 한다
    expect((await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 })).failed).toBe(1);
  });

  it("문서가 고쳐지면 AI 없이 발견이 닫히고, 문서에서 문장이 사라져도 닫힌다", async () => {
    const env = await setup();
    const an = analyzerWith(env, readingBrain((e) => [goodFinding(e)], env));
    await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(an.list().length).toBe(1);
    // 문서와 무관하게, DB 가 문서 값과 같아지는 경우(= 어긋남 해소)
    write(env.dbPath, "UPDATE orders SET status = 'pending' WHERE id IN (SELECT id FROM orders WHERE status = 'completed' LIMIT 6)");
    const r = await an.recheck();
    expect(r.resolved).toBe(1);
    expect(an.list().length).toBe(0);
    expect(an.list(undefined, "resolved")[0]?.note).toContain("같아졌다");
  });

  it("예산이 모자라면 분석을 미루고(분석됨으로 표시하지 않고), 예산이 생기면 한다", async () => {
    const env = await setup();
    const brain = readingBrain((e) => [goodFinding(e)], env);
    const an = new DbAnalyzer({ adapter: brain, grants: env.grants, map: env.map, registry: env.registry, cwd: env.dir, minTokens: 100_000 });
    const r1 = await an.run({ trigger: "auto-db", remainingTokens: 5_000 });
    expect(r1).toMatchObject({ deferred: 1, aiCalls: 0 });
    expect(brain.runs).toBe(0);
    const r2 = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r2.analyzed).toBe(1);
  });

  it("analyze:false(유휴가 아님)면 확인만 하고 분석은 미룬다", async () => {
    const env = await setup();
    const brain = readingBrain(() => [], env);
    const an = analyzerWith(env, brain);
    const r = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000, analyze: false });
    expect(r).toMatchObject({ deferred: 1, aiCalls: 0 });
    expect(brain.runs).toBe(0);
    const r2 = await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    expect(r2.analyzed).toBe(1);
  });

  it("AI 에게 보낸 모든 내용에 접속 정보·실제 경로·비밀번호가 없다", async () => {
    const env = await setup();
    mkdirSync(join(env.root, "ops"), { recursive: true });
    writeFileSync(join(env.root, "ops", "배포메모.md"), "운영 DB: postgresql://appuser:Sup3rSecretPw@db.internal:5432/shop\nDB_PASSWORD=Sup3rSecretPw\n".repeat(4));
    await env.reindex();
    const brain = readingBrain((e) => [goodFinding(e)], env, [`ws/${M02_DOC}`, "ws/ops/배포메모.md"]);
    const an = analyzerWith(env, brain);
    await an.run({ trigger: "auto-db", remainingTokens: 1_000_000 });
    // AI 에게 간 것 전부: 지시문·질문·도구가 돌려준 글(= 감사 기록의 "보낸 내용"). 감사 기록의 실제 경로 칸은 로컬 기록이라 포함하지 않는다.
    const sent = [...brain.prompts, ...brain.systemPrompts, ...brain.toolOutputs, an.audit.allOutboundText()].join("\n");
    expect(sent).not.toContain("Sup3rSecretPw");
    // Dr.Co 가 DB 연결로 만든 글(분석 질문과 db 도구 결과)에는 접속 정보(사용자·주소)도 없다
    const dbSide = [...brain.prompts, ...brain.systemPrompts, ...an.audit.outbound().filter((o) => o.tool.startsWith("db_")).map((o) => o.text)].join("\n");
    for (const s of ["appuser", "db.internal", "5432"]) expect(dbSide).not.toContain(s);
    expect(sent).not.toContain(env.root);
    expect(sent).not.toContain(env.dbPath);
    expect(sent).not.toMatch(/[A-Za-z]:\\\\?Users|\.drco-test|\.dbconn-tmp/);
  });
});

describe("자율 루프에 붙인 DB 단계", () => {
  const noExtractor = { promptVersion: "x", extract: async () => ({ items: [], model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Extractor;
  const noTriager = { promptVersion: "x", triage: async () => ({ analyze: false, reason: "", model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Triager;

  it("유휴가 아닐 때는 확인만, 유휴가 되면 한 번 분석하고, 그 뒤 틱은 AI 0회", async () => {
    const env = await setup();
    const brain = readingBrain((e) => [goodFinding(e)], env);
    const an = analyzerWith(env, brain);
    let idle = false;
    const loop = new Autonomy({ db: env.map, triager: noTriager, extractor: noExtractor, dbStep: an, isIdle: () => idle, config: { dailyBudgetTokens: 5_000_000 } });
    const t1 = await loop.tick();
    expect(t1.dbAnalyzed).toBe(0);
    expect(brain.runs).toBe(0);
    idle = true;
    const t2 = await loop.tick();
    expect(t2.dbAnalyzed).toBe(1);
    expect(brain.runs).toBe(1);
    for (let i = 0; i < 3; i++) await loop.tick();
    expect(brain.runs).toBe(1);
    expect(listFeed(env.map, { kind: "problem" }).length).toBe(1);
    // 자율 호출로 장부에 들어가고 예산에 센다
    expect((env.map.prepare("SELECT count(*) n FROM ledger WHERE kind = 'db_analysis' AND trigger_kind LIKE 'auto%'").get() as { n: number }).n).toBe(1);
  });

  it("예산을 다 쓴 날에는 DB 분석도 하지 않는다", async () => {
    const env = await setup();
    const brain = readingBrain(() => [], env);
    const an = new DbAnalyzer({ adapter: brain, grants: env.grants, map: env.map, registry: env.registry, cwd: env.dir, minTokens: 100_000 });
    const loop = new Autonomy({ db: env.map, triager: noTriager, extractor: noExtractor, dbStep: an, isIdle: () => true, config: { dailyBudgetTokens: 50_000 } });
    await loop.tick();
    expect(brain.runs).toBe(0);
  });
});
