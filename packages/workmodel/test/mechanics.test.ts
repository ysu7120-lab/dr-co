import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCandidates, checkSource, dice, findDates, listItems, parseExtraction, parseVerdict, refreshWorkModel, workTree, deadlines, type Candidate, type DoneVerifier, type ExtractedItem } from "../src/index.js";
import { FakeExtractor, copyWorkspace, indexed } from "./helpers.js";

const chunks = [{ loc: "줄 1-6", text: "# 12월 할 일\n\n- [ ] 거래처 대한유통 계약 갱신 초안 검토 (12/23까지)\n- [x] 운영 DB 백업 스케줄 등록\n담당: 이서연\n" }];
const base: ExtractedItem = { kind: "todo", text: "계약 갱신 초안 검토", owner: "이서연", due: "2026-12-23", status: "open", flow: "계약", anchor: "- [ ] 거래처 대한유통 계약 갱신 초안 검토 (12/23까지)", dueAnchor: null };

describe("근거 재확인 (checkSource)", () => {
  it("원문에 그대로 있는 근거는 verified 이고 줄 번호가 붙는다", () => {
    const r = checkSource(base, chunks, 2026);
    expect(r.state).toBe("verified");
    expect(r.loc).toBe("줄 3");
    expect(r.due).toBe("2026-12-23");
    expect(r.owner).toBe("이서연");
  });
  it("원문에 없는 근거는 버린다", () => {
    expect(checkSource({ ...base, anchor: "- [ ] 서버 임대료 품의서 올리기" }, chunks, 2026).state).toBe("rejected");
  });
  it("서식·공백만 다른 근거는 같은 것으로 본다", () => {
    expect(checkSource({ ...base, anchor: "거래처 대한유통   계약 갱신 초안 검토 (12/23까지)" }, chunks, 2026).state).toBe("verified");
  });
  it("비슷하지만 같지 않은 근거는 추정으로 표시한다", () => {
    const r = checkSource({ ...base, anchor: "거래처 대한유통 계약 갱신 초안 검토 (12/23까지) 필요" }, chunks, 2026);
    expect(r.state).toBe("estimate");
    expect(r.flags.join()).toContain("추정");
  });
  it("근거 주변에 없는 기한과 글에 없는 담당자는 뺀다", () => {
    const r = checkSource({ ...base, due: "2026-12-30", owner: "김도윤" }, chunks, 2026);
    expect(r.state).toBe("verified");
    expect(r.due).toBeNull();
    expect(r.owner).toBeNull();
    expect(r.flags.length).toBe(2);
  });
  it("기한이 근거와 다른 줄에 있어도, 그 문장이 원문에 그대로 있으면 인정한다", () => {
    const ch = [{ loc: "줄 1-9", text: "# 회의\n\n회귀 테스트 시나리오는 12/24까지 작성한다.\n\n## 담당\n\n\n\n- 정민재: 회귀 테스트 시나리오 40건 작성\n- 김도윤: 공지문 승인\n- 박지호: 매뉴얼 교정\n" }];
    const it = { ...base, text: "회귀 테스트 시나리오 40건 작성", owner: "정민재", due: "2026-12-24", anchor: "- 정민재: 회귀 테스트 시나리오 40건 작성" };
    expect(checkSource(it, ch, 2026).due).toBeNull();
    expect(checkSource({ ...it, dueAnchor: "회귀 테스트 시나리오는 12/24까지 작성한다." }, ch, 2026).due).toBe("2026-12-24");
    expect(checkSource({ ...it, dueAnchor: "회귀 테스트는 12/24까지 작성한다 (지어낸 문장)" }, ch, 2026).due).toBeNull();
  });
  it("날짜 표기를 여러 형식으로 읽는다", () => {
    expect(findDates("2026년 12월 26일까지 회신, 12/23까지, 2026-12-29, 1월 5일", 2026).sort()).toEqual(["2026-01-05", "2026-12-23", "2026-12-26", "2026-12-29"]);
  });
});

describe("출력 해석", () => {
  it("JSON 앞뒤 군더더기를 걷어 내고, 모양이 틀린 항목은 버린다", () => {
    const r = parseExtraction('설명입니다\n{"items":[{"kind":"todo","text":"가나다라","anchor":"가나다라마","status":"open"},{"kind":"x","text":"?"}]}\n끝');
    expect(r.items).toHaveLength(1);
    expect(r.dropped).toBe(1);
    expect(parseVerdict('{"verdict":"done","evidence":["a/b.md"],"reason":"ok"}')?.verdict).toBe("done");
    expect(parseVerdict('{"verdict":"maybe"}')).toBeNull();
  });
});

describe("일 모델 만들기 (가짜 추출기·검증기)", () => {
  const verifierOf = (v: (c: Candidate) => "done" | "not_done" | "unknown"): DoneVerifier & { calls: string[] } => {
    const calls: string[] = [];
    return {
      promptVersion: "fv1", calls,
      async verify(c) {
        calls.push(c.text);
        return { verdict: v(c), evidence: [], reason: "시험", model: "fake", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 } };
      },
    };
  };

  it("파일 근거가 원문과 맞고, 같은 항목은 합쳐지고, 두 번 돌려도 같다(중복 없음)", async () => {
    const env = copyWorkspace();
    const { db } = await indexed(env.root);
    const ex = new FakeExtractor();
    // 같은 할 일이 다른 문서에도 적혀 있다
    writeFileSync(join(env.root, "업무문서", "체크리스트", "사본.md"), "# 사본\n\n- [ ] 거래처 대한유통 계약 갱신 초안 검토 (12/23까지)\n- [ ] 완전히 다른 새 일감 하나를 추가한다 여기 길게\n\n충분히 긴 문서가 되도록 덧붙인 문장입니다. 이 문서는 시험용입니다.\n");
    const { db: db2 } = await indexed(env.root);
    const r1 = await refreshWorkModel(db2, { extractor: ex, today: "2026-12-21" });
    const items1 = listItems(db2);
    const r2 = await refreshWorkModel(db2, { extractor: ex, today: "2026-12-21" });
    const items2 = listItems(db2);
    expect(r1.extractCalls).toBeGreaterThan(0);
    expect(r2.extractCalls).toBe(0);
    expect(items2.map((i) => i.id)).toEqual(items1.map((i) => i.id));
    const dup = items1.filter((i) => /계약 갱신 초안 검토/.test(i.text));
    expect(dup).toHaveLength(1);
    expect(dup[0]?.sources.map((s) => s.rel).sort()).toEqual(["업무문서/체크리스트/12월_할일.md", "업무문서/체크리스트/사본.md"]);
    // 모든 항목의 근거 문장이 실제 파일에 있다
    for (const it of items1) for (const s of it.sources) {
      const text = readFileSync(join(env.root, s.rel), "utf8").replace(/\s+/g, "");
      expect(text.includes(s.anchor.replace(/\s+/g, "")), `${it.text} / ${s.rel}`).toBe(true);
    }
    void db;
  });

  it("한 문서의 비슷한 제목의 다른 줄은 한 항목으로 합치지 않는다(끝난 일에 안 끝난 일이 딸려 들어가면 안 된다)", async () => {
    const env = copyWorkspace();
    writeFileSync(join(env.root, "업무문서", "체크리스트", "구현현황.md"), "# 구현 현황\n\n- [x] 주문 생성 API 구현\n- [x] 주문 조회 API 구현\n- [x] 환불 API 구현 완료\n\n충분히 긴 문서가 되도록 덧붙인 문장입니다. 이 문서는 시험용입니다.\n");
    const { db } = await indexed(env.root);
    await refreshWorkModel(db, { extractor: new FakeExtractor(), today: "2026-12-21" });
    const own = listItems(db).filter((i) => i.sources.some((s) => s.rel === "업무문서/체크리스트/구현현황.md"));
    expect(own.map((i) => i.text).sort()).toEqual(["주문 생성 API 구현", "주문 조회 API 구현", "환불 API 구현 완료"].sort());
    for (const i of own) expect(i.sources.filter((s) => s.rel === "업무문서/체크리스트/구현현황.md")).toHaveLength(1);
  });

  it("완료 주장은 검증기를 거치고, 확인된 것만 '완료'가 된다", async () => {
    const env = copyWorkspace();
    const { db } = await indexed(env.root);
    const ex = new FakeExtractor();
    const v = verifierOf((c) => (/백업/.test(c.text) ? "not_done" : /채널|리포트/.test(c.text) ? "done" : "unknown"));
    const r = await refreshWorkModel(db, { extractor: ex, verifier: v, today: "2026-12-21" });
    const items = listItems(db);
    const st = (re: RegExp) => items.find((i) => re.test(i.text))?.status;
    expect(st(/백업 스케줄/)).toBe("reopened"); // README 에는 미체크, 체크리스트에는 [x] → 합쳐져 검증 → 반증
    expect(items.filter((i) => i.status === "done_verified").length).toBeGreaterThan(0);
    expect(items.filter((i) => i.status === "claimed_unverified").every((i) => i.flags.some((f) => f.includes("추정") || f.includes("확인")))).toBe(true);
    expect(r.verifyCalls).toBe(v.calls.length);
    // 다시 돌리면 검증도 캐시에서 나온다
    const r2 = await refreshWorkModel(db, { extractor: ex, verifier: v, today: "2026-12-21" });
    expect(r2.verifyCalls).toBe(0);
    expect(r2.verifyHits).toBe(r.verifyCalls);
  });

  it("검증기가 없으면 완료 주장은 '확인 못 함'이고 완료로 보고하지 않는다", async () => {
    const env = copyWorkspace();
    const { db } = await indexed(env.root);
    await refreshWorkModel(db, { extractor: new FakeExtractor(), today: "2026-12-21" });
    const items = listItems(db);
    expect(items.some((i) => i.status === "done_verified")).toBe(false);
    expect(items.some((i) => i.status === "claimed_unverified")).toBe(true);
  });

  it("기준 5: 파일을 고쳐 할 일 하나를 완료 처리하면 그 파일만 다시 뽑고 그 항목만 바뀐다", async () => {
    const env = copyWorkspace();
    const { db, grants } = await indexed(env.root);
    const ex = new FakeExtractor();
    await refreshWorkModel(db, { extractor: ex, today: "2026-12-21" });
    const before = listItems(db);
    ex.requests = [];
    const p = join(env.root, "업무문서", "체크리스트", "12월_할일.md");
    const txt = readFileSync(p, "utf8");
    expect(txt).toContain("- [ ] 신규 입사자 정민재 계정 권한 신청");
    writeFileSync(p, txt.replace("- [ ] 신규 입사자 정민재 계정 권한 신청", "- [x] 신규 입사자 정민재 계정 권한 신청"));
    const { indexAll } = await import("@drco/map");
    await indexAll({ grants, db });
    const r = await refreshWorkModel(db, { extractor: ex, today: "2026-12-21" });
    expect(ex.requests.map((q) => q.path)).toEqual(["업무문서/체크리스트/12월_할일.md"]);
    expect(r.extractCalls).toBe(1);
    const after = listItems(db);
    const changed = after.filter((a) => {
      const b = before.find((x) => x.id === a.id);
      return !b || b.status !== a.status || b.text !== a.text || b.due !== a.due || b.owner !== a.owner;
    });
    expect(changed.map((c) => c.text)).toEqual([expect.stringContaining("정민재 계정 권한")]);
    expect(changed[0]?.status).toBe("claimed_unverified");
    expect(after.length).toBe(before.length);
  });

  it("프로젝트 → 흐름 → 항목 구조와 마감 목록을 낸다", async () => {
    const env = copyWorkspace();
    const { db } = await indexed(env.root);
    const ex = new FakeExtractor();
    ex.extra = (req) => (req.path.endsWith("12월_할일.md") ? [{ kind: "milestone", text: "4분기 장애 회고 마감", owner: null, due: "2026-12-31", status: "open", flow: "회고", anchor: "4분기 장애 회고 문서 작성" } as ExtractedItem] : []);
    await refreshWorkModel(db, { extractor: ex, today: "2026-12-21" });
    const tree = workTree(db);
    expect(tree.projects.length).toBeGreaterThan(0);
    expect(tree.projects.every((p) => p.flows.every((f) => f.items.length > 0))).toBe(true);
    expect(deadlines(db).every((d) => d.due)).toBe(true);
  });

  it("유사도 도구", () => {
    expect(dice("환불 API 출시", "환불 API 출시일")).toBeGreaterThan(0.8);
    expect(dice("환불 API 출시", "서버 임대료 품의")).toBeLessThan(0.2);
    void buildCandidates;
  });
});
