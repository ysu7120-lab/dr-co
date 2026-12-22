import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listItems, refreshWorkModel } from "@drco/workmodel";
import { Autonomy, autonomousSpend, inQuietHours, latestBriefing, listFeed, markSeen, notifyIfUrgent, parseTriage, postIfNew, prepareBriefing, unseenCount, wasteReport, DEFAULT_NOTIFY } from "../src/index.js";
import { FakeExtractor, FakeNotifier, FakeTriager, at, indexedEnv, ymd } from "./helpers.js";

/** 일 모델이 채워진 환경(가짜 추출기). 체크리스트에 마감 줄을 더해 둔다. */
async function modelEnv(opts: { dated?: boolean } = {}) {
  const e = await indexedEnv();
  const today = ymd(at(9));
  const plus = (n: number) => ymd(at(9, 0, n));
  if (opts.dated !== false) {
    writeFileSync(
      join(e.root, "업무문서", "체크리스트", "마감.md"),
      `# 마감 목록\n\n마감: ${plus(-2)} 지난 일을 끝내야 하는 오래된 과제입니다\n마감: ${today} 오늘 마감하는 계약서 검토 작업입니다\n마감: ${plus(3)} 사흘 뒤 마감하는 매뉴얼 교정 작업입니다\n마감: ${plus(30)} 한 달 뒤 마감하는 먼 작업입니다 충분히 길게\n\n충분히 길게 만들기 위한 문장입니다. 이 문서는 시험용입니다.\n`,
    );
    await e.reindex();
  }
  const ex = new FakeExtractor();
  const tri = new FakeTriager();
  const notifier = new FakeNotifier();
  await refreshWorkModel(e.db, { extractor: ex, today, trigger: "manual" });
  const mk = (cfg: Record<string, unknown> = {}, clock = () => at(9)) =>
    new Autonomy({ db: e.db, triager: tri, extractor: ex, notifier, now: clock, config: { me: "이서연", ...cfg } });
  return { ...e, ex, tri, notifier, mk, today, plus };
}

describe("브리핑 (일 모델에서만 만든다)", () => {
  it("기한별 구역으로 나뉘고, 모든 항목이 일 모델의 항목이며 출처가 붙어 있다 (기준 2)", async () => {
    const e = await modelEnv();
    const r = prepareBriefing(e.db, { today: e.today, me: "이서연", now: at(9) });
    expect(r.posted).not.toBeNull();
    const ids = new Set(listItems(e.db).map((i) => i.id));
    const sec = new Map(r.briefing.sections.map((s) => [s.id, s.entries.map((x) => x.text)]));
    expect(sec.get("overdue")?.join()).toContain("오래된 과제");
    expect(sec.get("today")?.join()).toContain("계약서 검토");
    expect(sec.get("week")?.join()).toContain("매뉴얼 교정");
    expect(JSON.stringify([...sec])).not.toContain("먼 작업"); // 한 달 뒤는 이번 주가 아니다
    let n = 0;
    for (const s of r.briefing.sections) for (const en of s.entries) {
      n++;
      expect(ids.has(en.itemId), en.text).toBe(true);
      expect(en.sources.length, en.text).toBeGreaterThan(0);
      for (const src of en.sources) expect(src.rel.length).toBeGreaterThan(0);
      expect(en.reason.length).toBeGreaterThan(0);
    }
    expect(n).toBeGreaterThan(3);
  });
  it("내 일(담당이 나이거나 정해지지 않은 일)만 올린다", async () => {
    const e = await modelEnv();
    const all = prepareBriefing(e.db, { today: e.today, me: null, now: at(9) }).briefing;
    const mine = prepareBriefing(e.db, { today: e.today, me: "이서연", now: at(9) }).briefing;
    const owners = (b: typeof all) => b.sections.flatMap((s) => s.entries.map((x) => x.owner));
    expect(owners(mine).every((o) => o === "이서연" || o === null)).toBe(true);
    expect(owners(all).length).toBeGreaterThanOrEqual(owners(mine).length);
  });
  it("저장된 브리핑을 읽는 것은 AI 를 부르지 않고 즉시 끝난다 (기준 1의 바탕)", async () => {
    const e = await modelEnv();
    prepareBriefing(e.db, { today: e.today, me: "이서연", now: at(9) });
    const before = (e.db.prepare("SELECT count(*) n FROM ledger").get() as { n: number }).n;
    const t0 = performance.now();
    const b = latestBriefing(e.db);
    const ms = performance.now() - t0;
    expect(b?.briefing.sections.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(100);
    expect((e.db.prepare("SELECT count(*) n FROM ledger").get() as { n: number }).n).toBe(before);
  });
});

describe("침묵 규칙과 알림 (기준 3)", () => {
  it("내용이 같은 브리핑은 다시 올리지 않는다", async () => {
    const e = await modelEnv();
    const a = prepareBriefing(e.db, { today: e.today, me: "이서연", now: at(9) });
    const b = prepareBriefing(e.db, { today: e.today, me: "이서연", now: at(12) });
    expect(a.posted).not.toBeNull();
    expect(b.posted).toBeNull();
    expect(listFeed(e.db, { kind: "briefing" })).toHaveLength(1);
  });
  it("변경이 없는 날: 처리할 것이 없고, AI 호출 0회, 피드에 새 글 0개", async () => {
    const e = await modelEnv();
    const auto = e.mk();
    await auto.processChanges(); // 처음 색인분을 한 번 처리
    await auto.tick();
    const feed0 = listFeed(e.db).length;
    const calls0 = (e.db.prepare("SELECT count(*) n FROM ledger").get() as { n: number }).n;
    e.tri.calls = [];
    e.ex.requests = [];
    for (let i = 0; i < 5; i++) {
      const r = await auto.processChanges();
      expect(r.nothing).toBe(true);
      await auto.tick();
    }
    expect(e.tri.calls).toHaveLength(0);
    expect(e.ex.requests).toHaveLength(0);
    expect((e.db.prepare("SELECT count(*) n FROM ledger").get() as { n: number }).n).toBe(calls0);
    expect(listFeed(e.db)).toHaveLength(feed0);
  });
  it("급한 글만 알림으로 올리고, 조용한 시간과 하루 상한을 지킨다", async () => {
    const e = await modelEnv();
    const n = new FakeNotifier();
    const urgent = (k: string) => postIfNew(e.db, { kind: "change", title: `급함 ${k}`, body: { entries: [{ text: k }] }, hash: k, urgent: true })!;
    const calm = postIfNew(e.db, { kind: "change", title: "조용", body: { entries: [] }, hash: "calm", urgent: false })!;
    expect(notifyIfUrgent(e.db, calm, n, at(10))).toBe(false);
    const a = urgent("a");
    expect(notifyIfUrgent(e.db, a, n, at(23))).toBe(false); // 조용한 시간
    expect(inQuietHours(at(6), DEFAULT_NOTIFY)).toBe(true);
    expect(notifyIfUrgent(e.db, a, n, at(10))).toBe(true);
    expect(notifyIfUrgent(e.db, a, n, at(10))).toBe(false); // 같은 글은 한 번만
    for (const k of ["b", "c", "d"]) notifyIfUrgent(e.db, urgent(k), n, at(10));
    expect(n.sent).toHaveLength(DEFAULT_NOTIFY.maxPerDay);
    expect(unseenCount(e.db)).toBeGreaterThan(0);
    markSeen(e.db, listFeed(e.db).map((p) => p.id));
    expect(unseenCount(e.db)).toBe(0);
  });
});

describe("변경 → 규칙 → 선별 → 일 모델 → 피드", () => {
  it("파일 하나를 고치면 그 파일만 선별·분석하고, 바뀐 항목을 피드에 올린다", async () => {
    const e = await modelEnv();
    const auto = e.mk();
    await auto.processChanges();
    e.tri.calls = [];
    e.ex.requests = [];
    appendFileSync(join(e.root, "업무문서", "체크리스트", "12월_할일.md"), "\n- [ ] 새로 생긴 거래처 정산 확인 작업 하나를 추가한다\n");
    await e.reindex();
    const r = await auto.processChanges();
    expect(r.triaged).toBe(1);
    expect(r.analyzed).toBe(1);
    expect(e.tri.calls.map((c) => c.path)).toEqual(["업무문서/체크리스트/12월_할일.md"]);
    expect(e.ex.requests.map((c) => c.path)).toEqual(["업무문서/체크리스트/12월_할일.md"]);
    const post = listFeed(e.db, { kind: "change" })[0];
    expect(post?.title).toContain("1개");
    expect(JSON.stringify(post?.body)).toContain("거래처 정산");
    // 같은 처리를 다시 해도 새 글은 없다
    const again = await auto.processChanges();
    expect(again.nothing).toBe(true);
  });
  it("선별이 '볼 가치 없음'이라 하면 분석하지 않고, 같은 내용은 다시 선별하지 않는다", async () => {
    const e = await modelEnv();
    const auto = e.mk();
    await auto.processChanges();
    e.ex.requests = [];
    e.tri.decide = () => false;
    const p = join(e.root, "업무문서", "회의록", "2026-12-08_주간회의.md");
    appendFileSync(p, "\n- [ ] 선별에서 제외될 변경 사항을 하나 적어 둔다 충분히 길게\n");
    await e.reindex();
    const r = await auto.processChanges();
    expect(r.skippedByTriage).toBe(1);
    expect(e.ex.requests).toHaveLength(0);
    expect(r.analyzed).toBe(0);
  });
  it("선별 호출이 실패하면 놓치지 않도록 분석 쪽으로 간다(실패는 장부에 남는다)", async () => {
    const e = await modelEnv();
    const auto = e.mk();
    await auto.processChanges();
    e.ex.requests = [];
    e.tri.fail = true;
    appendFileSync(join(e.root, "업무문서", "체크리스트", "12월_할일.md"), "\n- [ ] 선별이 실패해도 분석되어야 하는 작업 하나를 적는다\n");
    await e.reindex();
    const r = await auto.processChanges();
    expect(r.triageFailed).toBe(1);
    expect(e.ex.requests).toHaveLength(1);
    expect((e.db.prepare("SELECT count(*) n FROM ledger WHERE kind='triage' AND ok=0").get() as { n: number }).n).toBe(1);
  });
  it("처음 색인처럼 한꺼번에 몰린 변경은 선별하지 않고 유휴 때 최근 것부터 조금씩 읽는다", async () => {
    const e = await indexedEnv();
    const ex = new FakeExtractor();
    const tri = new FakeTriager();
    let idle = false;
    const auto = new Autonomy({ db: e.db, triager: tri, extractor: ex, now: () => at(10), isIdle: () => idle, config: { backfillPerTick: 4, me: "이서연" } });
    const r = await auto.processChanges();
    expect(r.deferredToIdle).toBeGreaterThan(12);
    expect(tri.calls).toHaveLength(0);
    expect(ex.requests).toHaveLength(0);
    await auto.tick();
    expect(ex.requests).toHaveLength(0); // 유휴가 아니면 읽지 않는다
    idle = true;
    const t1 = await auto.tick();
    expect(t1.backfilled).toBe(4);
    expect(ex.requests).toHaveLength(4);
    let guard = 0;
    while (guard++ < 20 && (await auto.tick()).backfilled > 0);
    expect(ex.requests.length).toBeGreaterThan(20);
    expect(new Set(ex.requests.map((q) => q.path)).size).toBe(ex.requests.length); // 중복해서 읽지 않는다
  });
});

describe("시간 트리거", () => {
  it("아침과 저녁에 브리핑을 한 번씩만 준비한다(다음 날 것은 저녁에 미리)", async () => {
    const e = await modelEnv();
    let clock = at(7, 0);
    const auto = e.mk({}, () => clock);
    expect((await auto.tick()).briefingPrepared).toEqual([]);
    clock = at(8, 31);
    expect((await auto.tick()).briefingPrepared).toEqual([ymd(at(8))]);
    expect((await auto.tick()).briefingPrepared).toEqual([]);
    clock = at(17, 31);
    expect((await auto.tick()).briefingPrepared).toEqual([ymd(at(8, 0, 1))]);
    expect((await auto.tick()).briefingPrepared).toEqual([]);
    const posts = listFeed(e.db, { kind: "briefing" });
    expect(posts.length).toBeGreaterThanOrEqual(1);
    expect(posts.every((p) => (p.body as { sections: unknown[] }).sections.length >= 0)).toBe(true);
  });
});

describe("예산 (기준 4의 바탕)", () => {
  it("예산을 넘기면 자율 루프가 멈춘다. 장부가 자율 호출만 센다", async () => {
    const e = await modelEnv();
    e.ex.usage = { inputTokens: 5000, outputTokens: 500, cacheReadTokens: 0, cacheCreateTokens: 0 };
    const auto = e.mk({ dailyBudgetTokens: 12_000 });
    await auto.processChanges();
    // 대화(chat)나 수동 호출은 세지 않는다
    const spent0 = autonomousSpend(e.db, at(0).toISOString()).tokens;
    e.db.prepare("INSERT INTO ledger (at, trigger_kind, kind, root_id, target, cause, key, input_tokens, output_tokens, ok) VALUES (?, 'manual', 'x', '', 't', 'c', 'k', 5000, 0, 1)").run(new Date().toISOString());
    expect(autonomousSpend(e.db, at(0).toISOString()).tokens).toBe(spent0);
    appendFileSync(join(e.root, "업무문서", "체크리스트", "12월_할일.md"), "\n- [ ] 예산 시험용 작업 하나를 길게 적어 둔다 충분히\n");
    await e.reindex();
    for (let i = 0; i < 4; i++) {
      appendFileSync(join(e.root, "업무문서", "회의록", `예산${i}.md`), `# 회의\n- [ ] 예산 시험 작업 ${i} 번째 항목을 길게 적어 둔다 충분히 길게 쓴다 여기\n\n문서가 충분히 길도록 덧붙인 문장입니다. 시험용입니다.\n`);
    }
    await e.reindex();
    await auto.processChanges();
    const st = auto.status();
    expect(st.paused).toBe(true);
    const calls = e.ex.requests.length;
    appendFileSync(join(e.root, "업무문서", "체크리스트", "12월_할일.md"), "\n- [ ] 멈춘 뒤에 더한 작업 하나를 길게 적어 둔다 충분히\n");
    await e.reindex();
    const r = await auto.processChanges();
    expect(r.paused).toBe(true);
    expect(e.ex.requests.length).toBe(calls);
    // 다음 날이 되면 풀린다
    let clock = at(9, 0, 1);
    const auto2 = e.mk({ dailyBudgetTokens: 12_000 }, () => clock);
    expect(auto2.status().paused).toBe(false);
    clock = at(9, 0, 1);
  });
});

describe("낭비 보고서 (기준 6의 도구)", () => {
  it("실패·반복·계속 바뀌는 파일·항목 없는 추출을 찾아 토큰 순으로 낸다", async () => {
    const e = await modelEnv();
    const ins = e.db.prepare("INSERT INTO ledger (at, trigger_kind, kind, root_id, target, cause, detail, key, input_tokens, output_tokens, ok, error) VALUES (?, 'auto-change', ?, '', ?, 'x', ?, ?, ?, 10, ?, ?)");
    const day = new Date().toISOString();
    for (let i = 0; i < 4; i++) ins.run(day, "extract", "로그/a.md", "항목 0개", `h${i}`, 3000, 1, null);
    ins.run(day, "extract", "메모/b.md", "항목 2개", "same", 1000, 1, null);
    ins.run(day, "extract", "메모/b.md", "항목 2개", "same", 1000, 1, null);
    ins.run(day, "triage", "c.md", null, "z", 500, 0, "시간 초과");
    const w = wasteReport(e.db);
    const ids = w.top3.map((c) => c.id);
    expect(ids).toEqual(["empty_result", "hot_file", "repeat"]);
    expect(w.causes.map((c) => c.id)).toContain("failed");
    expect(w.causes[0]?.tokens).toBeGreaterThanOrEqual(w.causes[1]?.tokens ?? 0);
    expect(w.top3.every((c) => c.suggestion.length > 0 && c.examples.length > 0)).toBe(true);
  });
});

describe("선별 출력 해석", () => {
  it("JSON 이 아니거나 모양이 틀리면 null", () => {
    expect(parseTriage('{"analyze": true, "reason": "회의록"}')?.analyze).toBe(true);
    expect(parseTriage("analyze: true")).toBeNull();
    expect(parseTriage('{"analyze": "yes"}')).toBeNull();
  });
  it("읽기 전용 확인: 시험이 원본 시험용 워크스페이스를 바꾸지 않았다", () => {
    expect(readFileSync(join(process.cwd(), "..", "..", "tests", "workspace", "업무문서", "체크리스트", "12월_할일.md"), "utf8")).not.toContain("예산 시험용");
  });
});
