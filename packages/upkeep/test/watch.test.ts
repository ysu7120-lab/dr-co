import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Coalescer, Upkeep, readLedger } from "../src/index.js";
import { FakeSummarizer, copyWorkspace, openAt } from "./helpers.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ORDERS = "orderhub-api/src/orders.py";

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("시간 안에 조건이 되지 않았다");
    await sleep(25);
  }
}

describe("연속 저장 묶기 (Coalescer)", () => {
  it("신호가 이어지는 동안은 알리지 않고, 조용해지면 한 번만 알린다", async () => {
    const fired: string[][] = [];
    const c = new Coalescer(100, 5000, (p) => fired.push(p));
    for (let i = 0; i < 20; i++) {
      c.push("a.txt");
      c.push(`b${i}.txt`);
      await sleep(10);
    }
    expect(fired).toHaveLength(0);
    await sleep(250);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("a.txt");
    expect(fired[0]?.length).toBe(21);
  });
  it("저장이 끝없이 이어져도 최대 대기 시간이 지나면 알린다", async () => {
    let fires = 0;
    const c = new Coalescer(100, 300, () => fires++);
    const t0 = Date.now();
    while (Date.now() - t0 < 900) {
      c.push("a");
      await sleep(30);
    }
    expect(fires).toBeGreaterThanOrEqual(2);
    c.dispose();
  });
});

describe("기준 4: 같은 파일을 20번 연속 저장해도 분석은 1번이다", () => {
  it("파일 감시 → 묶기 → 색인 → 요약 전체 경로에서 20번 저장이 AI 호출 1번으로 끝난다", async () => {
    const env = copyWorkspace();
    const { db, grants } = openAt(env.dbFile, env.root);
    const s = new FakeSummarizer();
    const up = new Upkeep({ db, grants, summarizer: s, quietMs: 600, maxWaitMs: 10_000 });
    await up.startupScan();
    const before = s.calls;
    s.reset();
    up.start();
    await sleep(200); // 감시가 자리 잡을 시간

    const p = join(env.root, ORDERS);
    for (let i = 1; i <= 20; i++) {
      appendFileSync(p, `\n# 저장 ${i}번째: 환불 한도 규칙을 조금씩 고치는 중입니다\n`);
      await sleep(15);
    }
    expect(up.signalsSeen, "감시가 저장을 보지 못했다").toBeGreaterThanOrEqual(20);
    await until(() => up.cycles.some((c) => c.trigger === "watch"));
    await sleep(900); // 뒤늦은 신호가 더 사이클을 만들지 않는지 본다
    await up.idle();
    up.stop();

    const watchCycles = up.cycles.filter((c) => c.trigger === "watch");
    expect(watchCycles).toHaveLength(1);
    expect(s.forTarget(ORDERS)).toHaveLength(1);
    expect(s.forTarget(ORDERS)[0]?.text).toContain("저장 20번째"); // 마지막 내용을 분석했다
    expect(s.requests.map((q) => `${q.kind}:${q.name}`).sort()).toEqual([`file:${ORDERS}`, "project:orderhub-api"].sort());
    const rows = readLedger(db).filter((r) => r.trigger === "watch");
    expect(rows.map((r) => r.target).sort()).toEqual([ORDERS, "orderhub-api"].sort());
    expect(before).toBeGreaterThan(20);
    expect(up.errors).toEqual([]);
    db.close();
  });

  it("제외 폴더 안의 변화는 신호로 세지 않는다", async () => {
    const env = copyWorkspace();
    const { db, grants } = openAt(env.dbFile, env.root);
    const up = new Upkeep({ db, grants, summarizer: new FakeSummarizer(), quietMs: 200 });
    up.start();
    await sleep(200);
    mkdirSync(join(env.root, "orderhub-api", "node_modules", "x"), { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(env.root, "orderhub-api", "node_modules", "x", `a${i}.js`), "x".repeat(i + 1));
    await sleep(600);
    expect(up.signalsSeen).toBe(0);
    writeFileSync(join(env.root, "orderhub-api", "신규.md"), "신규 파일");
    await sleep(300);
    expect(up.signalsSeen).toBeGreaterThan(0);
    up.stop();
    db.close();
  });

  it("사이클이 도는 중에 또 저장하면 끝난 뒤 한 번 더 돌고, 마지막 내용까지 반영한다", async () => {
    const env = copyWorkspace();
    const { db, grants } = openAt(env.dbFile, env.root);
    const s = new FakeSummarizer();
    const up = new Upkeep({ db, grants, summarizer: s, quietMs: 150, maxWaitMs: 5000 });
    await up.startupScan();
    s.reset();
    up.start();
    await sleep(200);
    const p = join(env.root, ORDERS);
    appendFileSync(p, "\n# 첫 번째 수정 — 새로운 환불 규칙에 대한 설명입니다\n");
    await until(() => s.calls >= 1 || up.cycles.some((c) => c.trigger === "watch"), 5000).catch(() => undefined);
    appendFileSync(p, "\n# 두 번째 수정 — 사이클이 도는 동안 들어온 저장입니다\n");
    await sleep(800);
    await up.idle();
    up.stop();
    // 마지막 저장 내용이 요약 입력에 들어가야 한다(어떤 호출이든 마지막 것)
    const last = s.forTarget(ORDERS).at(-1);
    expect(last?.text).toContain("두 번째 수정");
    expect(s.forTarget(ORDERS).length).toBeLessThanOrEqual(2);
    db.close();
  });
});
