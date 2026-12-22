import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Autonomy, type Triager } from "@drco/autonomy";
import { AuditLog } from "@drco/workspace";
import type { Extractor } from "@drco/workmodel";
import { DelegationRunner, createWriteTools, lastOccurrence, occurrenceKey } from "../src/index.js";
import { REPO_ROOT, ScriptedBrain, setup, treeHash } from "./helpers.js";

const chat = { origin: "chat" as const };

describe("AI 도구는 제안만 한다", () => {
  it("file_* 도구는 승인 대기만 알리고 파일을 바꾸지 않으며, 승인·실행 도구는 없다", async () => {
    const e = setup();
    const audit = new AuditLog();
    const tools = createWriteTools({ queue: e.queue, audit, ctx: () => chat });
    expect(tools.map((t) => t.name).sort()).toEqual(["file_delete", "file_edit", "file_move", "file_write"]);
    const before = treeHash(e.rw);
    const t = (n: string) => tools.find((x) => x.name === n)!;
    const rs = [
      await t("file_write").run({ path: "새.txt", root: "rw", content: "x" }),
      await t("file_write").run({ path: "메모.txt", root: "rw", content: "덮어씀" }),
      await t("file_edit").run({ path: "메모.txt", root: "rw", find: "둘째 줄", replace: "2번째 줄" }),
      await t("file_delete").run({ path: "data.bin", root: "rw" }),
      await t("file_move").run({ path: "메모.txt", root: "rw", to: "정리대상/메모.txt" }),
    ];
    for (const r of rs) {
      expect(r.isError).toBeUndefined();
      expect(r.text).toContain("승인 대기 중");
    }
    expect(treeHash(e.rw)).toBe(before);
    const bad = await t("file_delete").run({ path: join(e.ro, "report.md") });
    expect(bad.isError).toBe(true);
    expect(audit.entries().map((x) => x.decision)).toEqual(["allow", "allow", "allow", "allow", "allow", "deny"]);
  });

  it("승인·실행 기능(WriteApprover)은 앱의 승인 처리 밖의 어느 코드에도 쓰이지 않는다", () => {
    const dirs = ["autonomy/src", "assistant/src", "dbconn/src", "workmodel/src", "upkeep/src", "map/src", "agent-core/src", "writeops/src/tools.ts", "writeops/src/delegations.ts"];
    const hits: string[] = [];
    const scan = (p: string) => {
      const full = join(REPO_ROOT, "packages", p);
      if (statSync(full).isDirectory()) { for (const n of readdirSync(full)) scan(join(p, n)); return; }
      if (!/\.ts$/.test(full)) return;
      if (/WriteApprover|\.approve\(|approveBatch|\.undo\(|createWriteSystem/.test(readFileSync(full, "utf8"))) hits.push(p);
    };
    for (const d of dirs) scan(d);
    expect(hits).toEqual([]);
    const main = readFileSync(join(REPO_ROOT, "apps", "desktop", "src", "main.ts"), "utf8");
    // 승인은 화면에서 온 호출(guard 를 지난 IPC)에서만 한다
    for (const m of main.matchAll(/\.(approve|approveBatch|undo|reject)\(/g)) {
      const before = main.slice(0, m.index);
      const handler = before.lastIndexOf("ipcMain.handle(");
      expect(handler, `${m[0]} 가 IPC 핸들러 밖에 있다`).toBeGreaterThan(-1);
      expect(main.slice(handler, m.index)).toContain("guard(");
    }
  });
});

describe("상시 위임", () => {
  const dg = (weekday: number, time: string) => ({ id: 1, name: "x", rootId: "r", rel: "", instruction: "x", weekday, time, enabled: true, lastRunAt: null });
  it("예정 시각 계산: 지난 가장 가까운 요일·시각", () => {
    const mon = new Date(2026, 11, 21, 9, 0); // 2026-12-21 월요일
    expect(occurrenceKey(lastOccurrence(dg(1, "08:30"), mon))).toBe("2026-12-21T08:30");
    expect(occurrenceKey(lastOccurrence(dg(1, "10:00"), mon))).toBe("2026-12-14T10:00");
    expect(occurrenceKey(lastOccurrence(dg(5, "10:00"), mon))).toBe("2026-12-18T10:00");
  });

  function runner(e: ReturnType<typeof setup>, brain: ScriptedBrain, now: () => Date) {
    return new DelegationRunner({ db: e.db, grants: e.grants, queue: e.queue, adapter: brain, cwd: e.dir, now });
  }
  const scripted = (calls: (t: Map<string, any>) => Promise<void>) => new ScriptedBrain(async (tools) => { await calls(tools); return "제안했습니다."; });

  it("범위 밖 제안은 거부되고 기록되며, 범위 안 제안만 승인함에 쌓이고, 아무것도 실행되지 않는다", async () => {
    const e = setup();
    writeFileSync(join(e.rw, "정리대상", "a.txt"), "A");
    writeFileSync(join(e.rw, "정리대상", "b.txt"), "B");
    const before = treeHash(e.rw);
    const brain = scripted(async (t: Map<string, any>) => {
      await t.get("workspace_list")!.run({ path: "정리대상", root: "rw" });
      await t.get("file_move")!.run({ path: "정리대상/a.txt", root: "rw", to: "정리대상/문서/a.txt" }); // 없는 폴더라 거부
      await t.get("file_move")!.run({ path: "정리대상/a.txt", root: "rw", to: "정리대상/a_정리.txt" });
      await t.get("file_write")!.run({ path: "정리대상/목록.md", root: "rw", content: "# 목록\n" });
      await t.get("file_delete")!.run({ path: "메모.txt", root: "rw" }); // 위임 폴더 밖(같은 쓰기 폴더)
      await t.get("file_edit")!.run({ path: "sub/a.md", root: "rw", find: "내용", replace: "고침" }); // 밖
      await t.get("file_write")!.run({ path: "../ro/x.txt", root: "rw", content: "x" }); // 읽기 폴더
      await t.get("file_move")!.run({ path: "정리대상/b.txt", root: "rw", to: "sub/b.txt" }); // 도착지가 밖
    });
    const now = new Date(2026, 11, 21, 9, 0);
    const r = runner(e, brain, () => now);
    const made = r.create({ name: "정리", rootId: e.rwG.id, rel: "정리대상", instruction: "이 폴더를 정리한다", weekday: 1, time: "08:30" });
    expect(made.ok).toBe(true);
    const rep = await r.runOne((made as any).delegation);
    expect(rep.proposed).toBe(2);
    expect(rep.scopeViolations).toBe(3);
    expect(treeHash(e.rw)).toBe(before); // 승인 전에는 아무것도 안 바뀐다
    const pend = e.queue.list("pending");
    expect(pend.length).toBe(2);
    for (const p of pend) expect(p.op.real.startsWith(join(e.rw, "정리대상") + "\\")).toBe(true);
    expect(e.queue.list("denied").filter((x) => x.origin === "delegation").length).toBe(3);
    // 승인(사용자)하면 범위 안만 실행되고 범위 밖 파일은 그대로다
    const outside = [join(e.rw, "메모.txt"), join(e.rw, "sub", "a.md"), join(e.rw, "data.bin")].map((p) => readFileSync(p).toString("hex"));
    expect(e.approver.approveBatch(pend[0]!.batchId!)).toEqual({ done: 2, failed: 0 });
    expect([join(e.rw, "메모.txt"), join(e.rw, "sub", "a.md"), join(e.rw, "data.bin")].map((p) => readFileSync(p).toString("hex"))).toEqual(outside);
    expect(existsSync(join(e.rw, "정리대상", "a_정리.txt"))).toBe(true);
    expect(existsSync(join(e.rw, "정리대상", "목록.md"))).toBe(true);
    for (const j of e.approver.journal()) e.approver.undo(j.id);
    expect(treeHash(e.rw)).toBe(before);
  });

  it("위임은 쓰기 허락 폴더에만, 읽기 폴더는 만들 수 없고 쓰기를 거두면 실행도 안 된다", async () => {
    const e = setup();
    const r = runner(e, scripted(async () => {}), () => new Date());
    expect(r.create({ name: "x", rootId: e.roG.id, rel: "", instruction: "정리", weekday: 1, time: "08:30" }).ok).toBe(false);
    expect(r.create({ name: "x", rootId: e.rwG.id, rel: "없는폴더", instruction: "정리", weekday: 1, time: "08:30" }).ok).toBe(false);
    expect(r.create({ name: "x", rootId: e.rwG.id, rel: "../ro", instruction: "정리", weekday: 1, time: "08:30" }).ok).toBe(false);
    const made = r.create({ name: "x", rootId: e.rwG.id, rel: "정리대상", instruction: "정리", weekday: 1, time: "08:30" }) as any;
    e.grants.add(e.rw, "read");
    const rep = await r.runOne(made.delegation);
    expect(rep.error).toContain("쓰기 허락");
    expect(e.queue.list("pending").length).toBe(0);
  });

  it("제안 수 상한을 넘으면 더 받지 않는다", async () => {
    const e = setup();
    const brain = scripted(async (t: Map<string, any>) => { for (let i = 0; i < 10; i++) await t.get("file_write")!.run({ path: `정리대상/n${i}.txt`, root: "rw", content: String(i) }); });
    const r = new DelegationRunner({ db: e.db, grants: e.grants, queue: e.queue, adapter: brain, cwd: e.dir, maxProposals: 4 });
    const made = r.create({ name: "x", rootId: e.rwG.id, rel: "정리대상", instruction: "정리", weekday: 1, time: "08:30" }) as any;
    const rep = await r.runOne(made.delegation);
    expect(rep.proposed).toBe(4);
    expect(e.queue.list("pending").length).toBe(4);
  });
});

describe("기준 4: 자율 루프는 스스로 승인하지 못하고, 쓰기 요청은 승인함에 쌓인다", () => {
  const noExtractor = { promptVersion: "x", extract: async () => ({ items: [], model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Extractor;
  const noTriage = { promptVersion: "x", triage: async () => ({ analyze: false, reason: "", model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Triager;

  it("틱: 유휴가 아니면 위임을 돌리지 않고, 유휴 때 한 번 돌리며, 제안은 pending 으로만 남는다", async () => {
    const e = setup();
    writeFileSync(join(e.rw, "정리대상", "a.txt"), "A");
    const before = treeHash(e.rw);
    const brain = new ScriptedBrain(async (t: Map<string, any>) => {
      await t.get("file_delete")!.run({ path: "정리대상/a.txt", root: "rw" });
      await t.get("file_move")!.run({ path: "정리대상/a.txt", root: "rw", to: "정리대상/b.txt" });
      return "ok";
    });
    let clock = new Date(2026, 11, 21, 9, 0); // 월요일 09:00
    const runner = new DelegationRunner({ db: e.db, grants: e.grants, queue: e.queue, adapter: brain, cwd: e.dir, now: () => clock });
    runner.create({ name: "주간 정리", rootId: e.rwG.id, rel: "정리대상", instruction: "이 폴더를 정리한다", weekday: 1, time: "08:30" });
    let idle = false;
    const loop = new Autonomy({ db: e.db, triager: noTriage, extractor: noExtractor, delegationStep: runner as any, isIdle: () => idle, now: () => clock, config: { dailyBudgetTokens: 5_000_000 } });
    await loop.tick();
    expect(brain.runs).toBe(0);
    idle = true;
    await loop.tick();
    expect(brain.runs).toBe(1);
    expect(e.queue.list("pending").length).toBe(2);
    expect(e.queue.list("done").length).toBe(0);
    expect(treeHash(e.rw)).toBe(before);
    for (let i = 0; i < 3; i++) await loop.tick(); // 같은 회차는 다시 하지 않는다
    expect(brain.runs).toBe(1);
    // 다음 주 월요일 08:30 이후에는 다시 돈다
    clock = new Date(2026, 11, 28, 9, 0);
    await loop.tick();
    expect(brain.runs).toBe(2);
    expect(e.queue.list("done").length).toBe(0); // 루프는 끝까지 승인하지 않았다
    expect(treeHash(e.rw)).toBe(before);
    // 사용자가 승인해야만 실행된다
    const p = e.queue.list("pending").find((x) => x.op.kind === "delete")!;
    expect(e.approver.approve(p.id, p.opHash).ok).toBe(true);
    expect(existsSync(join(e.rw, "정리대상", "a.txt"))).toBe(false);
    // 자율 호출로 장부에 남았다
    expect((e.db.prepare("SELECT count(*) n FROM ledger WHERE kind = 'delegation' AND trigger_kind LIKE 'auto%'").get() as { n: number }).n).toBe(2);
  });

  it("예산이 모자라면 위임도 돌지 않는다", async () => {
    const e = setup();
    const brain = new ScriptedBrain(async () => "ok");
    const runner = new DelegationRunner({ db: e.db, grants: e.grants, queue: e.queue, adapter: brain, cwd: e.dir, now: () => new Date(2026, 11, 21, 9, 0) });
    runner.create({ name: "x", rootId: e.rwG.id, rel: "정리대상", instruction: "정리", weekday: 1, time: "08:30" });
    const loop = new Autonomy({ db: e.db, triager: noTriage, extractor: noExtractor, delegationStep: runner as any, isIdle: () => true, now: () => new Date(2026, 11, 21, 9, 0), config: { dailyBudgetTokens: 10_000 } });
    await loop.tick();
    expect(brain.runs).toBe(0);
  });
});
