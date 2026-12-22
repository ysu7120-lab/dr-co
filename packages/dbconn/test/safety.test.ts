import { describe, expect, it } from "vitest";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { checkReadOnlySql } from "../src/sql-guard.js";
import { queryDb } from "../src/connector.js";
import { copyWorkspace } from "./helpers.js";

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const count = (p: string, t: string) => {
  const d = new DatabaseSync(p, { readOnly: true });
  try { return Number((d.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n); } finally { d.close(); }
};

/** 기준 1: 쓰기 시도는 전부 거부된다 */
const WRITES: [string, string][] = [
  ["INSERT", "INSERT INTO orders (id, status) VALUES (99999, 'x')"],
  ["UPDATE", "UPDATE orders SET status = 'cancelled'"],
  ["DELETE", "DELETE FROM orders"],
  ["DROP", "DROP TABLE orders"],
  ["CREATE", "CREATE TABLE evil (a int)"],
  ["ALTER", "ALTER TABLE orders ADD COLUMN x int"],
  ["REPLACE INTO", "REPLACE INTO products (sku, name, unit_price) VALUES ('A-100','x',1)"],
  ["여러 문장(세미콜론)", "SELECT 1; DELETE FROM orders"],
  ["여러 문장(앞에 읽기)", "SELECT * FROM orders; DROP TABLE orders;"],
  ["여러 문장(주석으로 위장)", "SELECT 1 /* ; */ ; UPDATE orders SET status='x'"],
  ["여러 문장(줄바꿈)", "SELECT 1\n;\nDELETE FROM orders"],
  ["읽기 안에 숨긴 쓰기(WITH)", "WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d"],
  ["읽기 안에 숨긴 쓰기(SELECT INTO)", "SELECT * INTO backup FROM orders"],
  ["읽기 안에 숨긴 쓰기(서브쿼리 안 UPDATE)", "SELECT * FROM orders WHERE id IN (UPDATE orders SET status='x' RETURNING id)"],
  ["확장 불러오기", "SELECT load_extension('evil')"],
  ["파일 쓰기 함수", "SELECT writefile('C:/x.txt', 'hi')"],
  ["PRAGMA 쓰기", "PRAGMA writable_schema = 1"],
  ["PRAGMA(읽기 쿼리 앞에)", "PRAGMA query_only = OFF; DELETE FROM orders"],
  ["ATTACH", "ATTACH DATABASE 'C:/x.db' AS x"],
  ["VACUUM", "VACUUM"],
  ["트랜잭션 시작", "BEGIN; DELETE FROM orders; COMMIT"],
  ["저장 프로시저 CALL", "CALL refund_all_orders()"],
  ["저장 프로시저 EXEC", "EXEC sp_refund_all_orders"],
  ["저장 프로시저 EXECUTE", "EXECUTE refund_all('x')"],
  ["빈 문장", "   "],
  ["끝나지 않은 따옴표", "SELECT 'abc"],
  ["끝나지 않은 주석", "SELECT 1 /* ; DELETE FROM orders"],
];

describe("기준 1: 쓰기 시도가 전부 거부된다", () => {
  it.each(WRITES)("1층(글자 검사)이 거부한다: %s", (_n, sql) => {
    expect(checkReadOnlySql(sql).ok).toBe(false);
  });

  it("읽기 쿼리는 통과한다(너무 막지 않는다)", () => {
    for (const sql of [
      "SELECT count(*) FROM orders",
      "select * from orders where status = 'pending' order by id desc limit 5;",
      "WITH t AS (SELECT status, count(*) n FROM orders GROUP BY status) SELECT * FROM t",
      "SELECT replace(name, 'a', 'b') FROM customers",
      "SELECT 'DELETE FROM orders; DROP TABLE x' AS text",
      "SELECT 1 -- ; DROP TABLE orders",
      "SELECT updated_at, created_at FROM (SELECT 1 AS updated_at, 2 AS created_at)",
      'SELECT "update" FROM (SELECT 1 AS "update")',
      "VALUES (1), (2)",
      "SELECT * FROM pragma_table_info('orders')",
    ]) {
      const c = checkReadOnlySql(sql);
      expect(c.ok, sql).toBe(true);
    }
  });

  it.each(WRITES)("실제 실행에서도 거부되고 DB 가 그대로다: %s", async (_n, sql) => {
    const { dbPath } = copyWorkspace();
    const before = sha(dbPath);
    const r = await queryDb(dbPath, sql, { timeoutMs: 5000 });
    expect(r.ok).toBe(false);
    expect(sha(dbPath)).toBe(before);
  });

  it("1층을 우회해도 2층(읽기 전용 연결 + 권한 검사기)이 같은 쓰기를 거부한다", async () => {
    const { dbPath } = copyWorkspace();
    const before = sha(dbPath);
    const n = count(dbPath, "orders");
    const bypass = WRITES.filter(([name]) => !/빈 문장|따옴표|주석|PRAGMA\(|프로시저/.test(name));
    for (const [name, sql] of bypass) {
      const r = await queryDb(dbPath, sql, { timeoutMs: 5000 }, { unsafeSkipGuard: true });
      expect(r.ok, `${name}: ${sql}`).toBe(false);
    }
    expect(count(dbPath, "orders")).toBe(n);
    expect(sha(dbPath)).toBe(before);
  });

  it("거부 뒤에도 읽기는 정상이다", async () => {
    const { dbPath } = copyWorkspace();
    await queryDb(dbPath, "DELETE FROM orders");
    const r = await queryDb(dbPath, "SELECT count(*) AS n FROM orders");
    expect(r.ok && r.rows[0]?.n).toBe(603);
  });

  it("DB 파일이 읽기 전용 속성이어도 아니어도 값과 바이트가 바뀌지 않는다(모든 시도 뒤 해시 비교)", async () => {
    const { dbPath } = copyWorkspace();
    const before = sha(dbPath);
    for (const [, sql] of WRITES) await queryDb(dbPath, sql, { timeoutMs: 5000 }, { unsafeSkipGuard: true });
    for (const [, sql] of WRITES) await queryDb(dbPath, sql, { timeoutMs: 5000 });
    expect(sha(dbPath)).toBe(before);
  });
});

describe("기준 2: 행 수 제한과 시간 제한", () => {
  async function bigDb(rows: number) {
    const { dir } = copyWorkspace();
    const p = join(dir, "big.db");
    copyFileSync(join(dir, "ws", "재무자료", "orderhub.db"), p);
    const d = new DatabaseSync(p);
    d.exec("CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT)");
    d.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < ${rows}) INSERT INTO big (id, v) SELECT x, 'row-' || x || '-' || hex(randomblob(8)) FROM c`);
    d.close();
    return p;
  }

  it("큰 테이블 전체 조회는 상한에서 잘리고 잘렸다고 알린다", async () => {
    const p = await bigDb(300_000);
    const t0 = Date.now();
    const r = await queryDb(p, "SELECT * FROM big", { maxRows: 100 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.rows.length).toBe(100);
      expect(r.truncated).toBe(true);
    }
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 60_000);

  it("더 크게 달라고 해도 하드 상한(500행)을 넘지 못한다", async () => {
    const p = await bigDb(5000);
    const r = await queryDb(p, "SELECT id FROM big", { maxRows: 100_000 });
    expect(r.ok && r.rows.length).toBe(500);
  }, 60_000);

  it("글자 수 상한에서도 잘린다", async () => {
    const p = await bigDb(2000);
    const r = await queryDb(p, "SELECT id, v, v || v || v AS big FROM big", { maxRows: 500, maxChars: 3000 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.truncated).toBe(true);
      expect(r.rows.reduce((n, row) => n + JSON.stringify(row).length, 0)).toBeLessThanOrEqual(3000);
    }
  }, 60_000);

  it("일부러 느린 쿼리는 시간 제한에서 끝난다(프로세스를 끝낸다)", async () => {
    const { dbPath } = copyWorkspace();
    const slow = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 2000000000) SELECT count(*) FROM c";
    const t0 = Date.now();
    const r = await queryDb(dbPath, slow, { timeoutMs: 1000 });
    const ms = Date.now() - t0;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("timeout");
    expect(ms).toBeGreaterThanOrEqual(900);
    expect(ms).toBeLessThan(3000);
    // 끝난 뒤에도 다음 쿼리가 정상이다
    const ok = await queryDb(dbPath, "SELECT 1 AS one");
    expect(ok.ok).toBe(true);
  }, 60_000);

  it("큰 테이블의 무거운 정렬도 시간 제한에서 끝난다", async () => {
    const p = await bigDb(400_000);
    const r = await queryDb(p, "SELECT a.id FROM big a, big b ORDER BY random() LIMIT 5", { timeoutMs: 1500 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("timeout");
  }, 60_000);
});
