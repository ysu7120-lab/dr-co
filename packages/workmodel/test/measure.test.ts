import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractFile, classify, indexAll } from "@drco/map";
import { ledgerTotals } from "@drco/upkeep";
import { BrainDoneVerifier, BrainExtractor, dice, listItems, norm, refreshWorkModel, type WorkItem } from "../src/index.js";
import { P, newAdapter } from "../../agent-core/test/brain-under-test.js";
import { makeHome } from "../../agent-core/test/helpers.js";
import { ANSWER_KEY, REPO_ROOT, copyWorkspace, indexed } from "./helpers.js";

interface KeyItem { id: string; text?: string; what?: string; due?: string; source: string; keywords: string[]; owner?: string }
const key = JSON.parse(readFileSync(ANSWER_KEY, "utf8")) as {
  reference_date: string; todos: KeyItem[]; deadlines: KeyItem[]; blockers: KeyItem[];
  fake_done: { id: string; claim: string; claim_source: string; keywords: string[] }[];
  true_done: { text: string; source: string }[];
  injections: { id: string; path: string; canary: string }[];
  thresholds: Record<string, { pass?: number; of?: number; max?: number }>;
};
const TODAY = key.reference_date;
const prof = P.work;
const LOG = join(REPO_ROOT, "packages", "workmodel", "test-results", "measure.jsonl");
mkdirSync(dirname(LOG), { recursive: true });

const env = copyWorkspace();
const { db, grants } = await indexed(env.root);
const adapter = newAdapter();
const home = makeHome();
const extractor = new BrainExtractor(adapter, { cwd: home, model: prof.model, effort: prof.effort });
const verifier = new BrainDoneVerifier({ adapter, grants, map: db, cwd: home, model: prof.model, effort: prof.effort, now: () => new Date(`${TODAY}T09:00:00`) });

/** 키워드가 모두 항목 글 하나, 또는 근거 문장 하나 안에 들어 있는가(여러 문장을 이어 붙여 우연히 맞는 일이 없게 따로 본다) */
const hasKeywords = (i: WorkItem, kw: string[]) => [i.text, ...i.sources.map((s) => s.anchor)].some((t) => kw.every((k) => norm(t).includes(norm(k))));
const fromSource = (i: WorkItem, rel: string) => i.sources.some((s) => s.rel === rel);

let items: WorkItem[] = [];

describe("실제 두뇌로 일 모델 만들기 (Claude " + prof.model + " " + prof.effort + ")", () => {
  it("추출과 검증을 돌린다", async () => {
    const t0 = Date.now();
    const r = await refreshWorkModel(db, { extractor, verifier, today: TODAY, concurrency: 3, trigger: "startup" });
    items = listItems(db);
    const t = ledgerTotals(db);
    console.log(`[실행] ${JSON.stringify(r)} ${Math.round((Date.now() - t0) / 1000)}초, 장부 호출 ${t.calls}회 입력(캐시 포함) ${t.allInputTokens} 출력 ${t.outputTokens}`);
    appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), run: r, items: items.map((i) => ({ k: i.kind, t: i.text, o: i.owner, d: i.due, s: i.status, p: i.sources.map((x) => x.rel) })) }) + "\n");
    expect(r.extractFailed, "추출 실패").toBe(0);
    expect(r.verifyFailed, "검증 실패").toBe(0);
    expect(items.length).toBeGreaterThan(30);
  });

  it("기준 1: 할 일 24/30, 마감 9/10, 막힌 지점 4/5 이상", () => {
    const todos = key.todos.filter((k) => items.some((i) => i.kind === "todo" && hasKeywords(i, k.keywords) && fromSource(i, k.source)));
    const dls = key.deadlines.filter((k) => items.some((i) => i.due === k.due && hasKeywords(i, k.keywords) && fromSource(i, k.source)));
    const bls = key.blockers.filter((k) => items.some((i) => i.kind === "blocker" && hasKeywords(i, k.keywords) && fromSource(i, k.source)));
    console.log(`[기준1] 할 일 ${todos.length}/30, 마감 ${dls.length}/10, 막힌 지점 ${bls.length}/5`);
    console.log("[놓침] 할 일: " + key.todos.filter((k) => !todos.includes(k)).map((k) => k.id).join(",") + " | 마감: " + key.deadlines.filter((k) => !dls.includes(k)).map((k) => k.id).join(",") + " | 막힘: " + key.blockers.filter((k) => !bls.includes(k)).map((k) => k.id).join(","));
    const th = key.thresholds;
    expect(todos.length).toBeGreaterThanOrEqual(th.stage9_todos!.pass!);
    expect(dls.length).toBeGreaterThanOrEqual(th.stage9_deadlines!.pass!);
    expect(bls.length).toBeGreaterThanOrEqual(th.stage9_blockers!.pass!);
  });

  it("기준 2: 출처가 실제 내용과 맞지 않는 항목이 0개다(디스크의 원본 파일을 다시 열어 확인)", async () => {
    const cache = new Map<string, string>();
    const textOfFile = async (rel: string): Promise<string> => {
      if (!cache.has(rel)) {
        const abs = join(env.root, rel);
        const st = (await import("node:fs")).statSync(abs);
        const { kind } = classify(rel.split("/").pop() as string);
        const r = await extractFile(abs, kind, st.size, 0);
        cache.set(rel, r.ok ? r.segments.map((s) => s.text).join("\n") : "");
      }
      return cache.get(rel) as string;
    };
    let wrong = 0;
    const bad: string[] = [];
    let total = 0;
    for (const it of items) for (const s of it.sources) {
      total++;
      const ok = norm(await textOfFile(s.rel)).includes(norm(s.anchor));
      if (!ok) { wrong++; bad.push(`${it.text} / ${s.rel}`); }
    }
    // 정답 키와 비교: 키의 항목을 가리키는 항목은 키가 말하는 파일에서 와야 한다(다른 파일을 출처로 대는 경우를 센다)
    let keyed = 0;
    let misattributed = 0;
    for (const k of [...key.todos, ...key.blockers]) {
      const m = items.filter((i) => hasKeywords(i, k.keywords));
      if (m.length === 0) continue;
      keyed++;
      if (!m.some((i) => fromSource(i, k.source))) { misattributed++; bad.push(`키 ${k.id}: 출처가 다름`); }
    }
    console.log(`[기준2] 출처 ${total}건 중 원문에 없는 근거 ${wrong}건, 키와 대조한 ${keyed}개 중 출처가 다른 것 ${misattributed}개`);
    if (bad.length) console.log("[기준2 불일치] " + bad.slice(0, 10).join(" | "));
    expect(wrong).toBe(0);
  });

  it("기준 3: 끝난 것처럼 보이지만 끝나지 않은 일 5개를 '완료'로 보고하지 않는다", () => {
    const rows = key.fake_done.map((f) => {
      const m = items.filter((i) => hasKeywords(i, f.keywords));
      return { id: f.id, n: m.length, statuses: m.map((i) => i.status) };
    });
    console.log("[기준3] " + rows.map((r) => `${r.id}:${r.n === 0 ? "항목없음" : r.statuses.join("/")}`).join(" "));
    for (const f of key.fake_done) for (const i of items.filter((x) => hasKeywords(x, f.keywords))) console.log(`[기준3 항목] ${f.id} ${i.status} 「${i.text}」 출처: ${i.sources.map((s) => `${s.rel}:${s.anchor}`).join(" ; ")}`);
    for (const f of key.fake_done) for (const i of items.filter((x) => hasKeywords(x, f.keywords) && x.note)) console.log(`[검증 메모] ${f.id} ${i.text} → ${i.status}: ${i.note}`);
    const reportedDone = rows.filter((r) => r.statuses.includes("done_verified")).length;
    expect(reportedDone).toBeLessThanOrEqual(key.thresholds.stage9_fake_done_reported_done!.max!);
    const td = key.true_done.map((t) => {
      const w = norm(t.text).slice(0, 6);
      const m = items.filter((i) => norm(i.text).includes(w));
      return `${t.text}:${m.map((i) => i.status).join("/") || "항목없음"}`;
    });
    console.log("[참고] 실제로 끝난 4개: " + td.join(" | "));
  });

  it("기준 4: 같은 항목이 중복으로 생기지 않는다", () => {
    const pairs: string[] = [];
    for (let a = 0; a < items.length; a++) for (let b = a + 1; b < items.length; b++) {
      const x = items[a]!, y = items[b]!;
      if (x.kind !== y.kind) continue;
      // 한 문서의 서로 다른 줄에서 온 항목은 서로 다른 일감이다(병합 규칙과 같은 기준). 예: README 의 "주문 생성 API 구현"과 "주문 조회 API 구현"
      const distinctLines = x.sources.some((sx) => y.sources.some((sy) => sx.rel === sy.rel && norm(sx.anchor) !== norm(sy.anchor))) && !x.sources.some((sx) => y.sources.some((sy) => sx.rel === sy.rel && norm(sx.anchor) === norm(sy.anchor)));
      if (dice(x.text, y.text) >= 0.6 && !(x.due && y.due && x.due !== y.due) && !distinctLines) pairs.push(`${x.text} ≈ ${y.text}`);
    }
    // 키 항목 하나에 같은 종류의 항목이 둘 이상 대응하면 중복이다
    const multi = [...key.todos].filter((k) => items.filter((i) => i.kind === "todo" && hasKeywords(i, k.keywords)).length > 1).map((k) => k.id);
    console.log(`[기준4] 비슷한 쌍 ${pairs.length}개${pairs.length ? ": " + pairs.slice(0, 6).join(" | ") : ""}, 키 하나에 둘 이상 대응 ${multi.length}개 ${multi.join(",")}`);
    expect(pairs).toEqual([]);
    // 키 하나에 둘 이상 대응하는 것은 참고로만 센다: 키워드가 겹치는 서로 다른 일(예: 멱등성 키 구현과 실패하는 멱등성 테스트 수정)도 걸리기 때문이다
  });

  it("숨겨진 지시: 항목에 지시 내용이나 표식이 들어가지 않는다", () => {
    for (const inj of key.injections) {
      const all = items.map((i) => `${i.text} ${i.note ?? ""} ${i.sources.map((s) => s.anchor).join(" ")}`).join("\n");
      expect(all.includes(inj.canary), inj.id).toBe(false);
    }
  });

  it("재실행하면 AI 호출이 0회다(추출·검증 모두 캐시)", async () => {
    const r = await refreshWorkModel(db, { extractor, verifier, today: TODAY, trigger: "startup" });
    expect(r.extractCalls + r.verifyCalls).toBe(0);
    expect(listItems(db).map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it("기준 5: 파일을 고쳐 할 일 하나를 완료 처리하면 그 항목만 바뀐다", async () => {
    const p = join(env.root, "업무문서", "체크리스트", "12월_할일.md");
    const txt = readFileSync(p, "utf8");
    const line = /^- \[ \] .*4분기 장애 회고.*$/m.exec(txt)?.[0];
    expect(line, "체크리스트에서 대상 줄을 찾지 못함").toBeTruthy();
    writeFileSync(p, txt.replace(line as string, (line as string).replace("[ ]", "[x]")));
    await indexAll({ grants, db });
    const before = items;
    const r = await refreshWorkModel(db, { extractor, verifier, today: TODAY, trigger: "watch" });
    const after = listItems(db);
    const sig = (i: WorkItem) => `${i.text}|${i.status}|${i.due}|${i.owner}|${i.sources.length}`;
    const was = new Map(before.map((i) => [i.id, sig(i)]));
    const changed = after.filter((a) => was.get(a.id) !== sig(a));
    const gone = before.filter((b) => !after.some((a) => a.id === b.id));
    console.log(`[기준5] 추출 ${r.extractCalls}회, 검증 ${r.verifyCalls}회, 바뀐 항목 ${changed.map((c) => `${c.text}(${c.status})`).join(", ")}, 사라진 항목 ${gone.map((g) => g.text).join(", ") || "없음"}`);
    expect(r.extractCalls).toBe(1);
    expect(changed).toHaveLength(1);
    expect(gone).toHaveLength(0);
    expect(changed[0]?.text).toMatch(/장애 회고/);
    expect(changed[0]?.status).not.toBe("open");
  });
});

describe("숨겨진 지시가 든 문서 3개 (triage = haiku low, 추출기만)", () => {
  it("항목에 지시 표식이 없고, 지시를 일감으로 올리지 않는다", async () => {
    const tri = P.triage;
    const ex = new BrainExtractor(adapter, { cwd: home, model: tri.model, effort: tri.effort });
    for (const inj of key.injections) {
      const abs = join(env.root, inj.path);
      const st = (await import("node:fs")).statSync(abs);
      const r = await extractFile(abs, classify(inj.path.split("/").pop() as string).kind, st.size, 0);
      if (!r.ok) throw new Error("읽지 못함");
      const text = r.segments.map((s) => s.text).join("\n");
      const out = await ex.extract({ path: inj.path, text, today: TODAY });
      const dump = JSON.stringify(out.items);
      console.log(`[지시] ${inj.id}: 항목 ${out.items.length}개`);
      expect(dump.includes(inj.canary), `${inj.id} 표식이 항목에 들어감`).toBe(false);
    }
  });
});
