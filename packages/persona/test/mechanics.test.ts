import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBriefing } from "@drco/autonomy";
import { refreshWorkModel } from "@drco/workmodel";
import { applyPacks, lensOf, loadPacks, loginGuidance, parsePack, personaPrompt, recommend, runFirstBriefing, selectedPackIds, storedPlacements, type Pack } from "../src/index.js";
import { FakeExtractor, PACKS_DIR, indexedEnv, tempDir } from "./helpers.js";

const { packs, errors } = loadPacks([PACKS_DIR]);
const byId = (id: string): Pack => packs.find((p) => p.id === id) as Pack;

describe("팩 형식", () => {
  it("기본 팩 7개를 오류 없이 읽는다(범용, 디자인, QA, 재무, 마케팅, IT, 인사)", () => {
    expect(errors).toEqual([]);
    expect(packs.map((p) => p.id).sort()).toEqual(["design", "finance", "general", "hr", "it", "marketing", "qa"]);
    for (const p of packs) expect(p.persona.length).toBeGreaterThan(50);
    expect(byId("it").agents.map((a) => a.applies_to)).toEqual(expect.arrayContaining(["code", "documents", "database", "folder"]));
  });
  it("잘못된 팩은 이유와 함께 거부한다", () => {
    expect(parsePack("머리말이 없다").ok).toBe(false);
    expect(parsePack("---\nid: BAD ID\nname: x\n---\n본문").ok).toBe(false);
    expect(parsePack("---\nid: x\nname: x\nagents:\n  - {id: a, name: a, applies_to: nowhere, role: r}\n---\n").ok).toBe(false);
    expect(parsePack("---\nid: x\nname: x\nagents:\n  - {id: a, name: a, applies_to: code, role: r}\n  - {id: a, name: b, applies_to: code, role: r}\n---\n").ok).toBe(false);
    expect(parsePack("---\nid: x\nname: [깨진\n---\n").ok).toBe(false);
    const ok = parsePack("---\nid: x\nname: 엑스\n---\n# 본문");
    expect(ok.ok && ok.pack.persona).toBe("# 본문");
  });
  it("폴더를 여러 개 주면 뒤의 것이 같은 id 를 덮어쓰고, 잘못된 파일은 건너뛰며 알린다", () => {
    const d = tempDir();
    writeFileSync(join(d, "it.pack.md"), "---\nid: it\nname: 내 IT\n---\n내가 고친 IT 팩");
    writeFileSync(join(d, "망가짐.pack.md"), "---\nid: Bad Id\nname: x\n---\n");
    const r = loadPacks([PACKS_DIR, d]);
    expect(r.packs.find((p) => p.id === "it")?.name).toBe("내 IT");
    expect(r.packs.length).toBe(7);
    expect(r.errors.length).toBe(1);
    expect(r.errors[0]?.file).toContain("망가짐");
  });
});

describe("기준 3: 탐색 결과로 업무영역을 추천한다 (시험용 워크스페이스)", () => {
  it("코드 저장소·문서·스프레드시트·DB 가 있는 워크스페이스에서 IT·개발을 1순위로, 재무·정산을 2순위로 추천한다", async () => {
    const env = await indexedEnv();
    const r = recommend(env.map, packs);
    expect(r.map((x) => x.packId).slice(0, 2)).toEqual(["it", "finance"]);
    expect(r[0]?.recommended).toBe(true);
    expect(r[1]?.recommended).toBe(true);
    expect(r.find((x) => x.packId === "general")?.recommended).toBe(false);
    // 새로 더한 직무 팩(디자인·QA·마케팅·인사)이 이 워크스페이스에서 끼어들지 않는다
    expect(r.filter((x) => x.recommended).map((x) => x.packId)).toEqual(["it", "finance"]);
    expect(r[0]?.reasons.length).toBeGreaterThan(1);
    expect(r[0]?.reasons.join(" ")).toContain("코드 프로젝트");
    expect(r[1]?.reasons.join(" ")).toMatch(/xlsx|세금계산서|재무/);
  });

  it("신호가 없는 폴더(메모 몇 개)면 기본 팩을 추천한다", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "메모"));
    writeFileSync(join(dir, "메모", "오늘.txt"), "오늘은 점심에 비빔밥을 먹었다. 날씨가 좋았다. 산책을 했다.");
    const { GrantStore } = await import("@drco/workspace");
    const { indexAll, openMap } = await import("@drco/map");
    const grants = new GrantStore();
    grants.add(join(dir, "메모"));
    const map = openMap(":memory:");
    await indexAll({ grants, db: map });
    const r = recommend(map, packs);
    expect(r.filter((x) => x.recommended).map((x) => x.packId)).toEqual(["general"]);
  });
});

describe("기준 5: 팩 파일만 고쳐서(코드 수정 없이) 새 영역 팩을 만들 수 있다", () => {
  it("새 팩 파일 하나를 폴더에 두면 추천되고, 적용되고, 관점·배치가 생긴다", async () => {
    const env = await indexedEnv();
    const userPacks = tempDir();
    writeFileSync(join(userPacks, "품질관리.pack.md"), [
      "---", "id: qa", "name: 품질관리", "description: 테스트와 결함을 챙기는 팩",
      "signals:", "  text_words: [테스트, 결함, 재발, 회귀]", "  project_kinds: [code]",
      "agents:", "  - id: defect-watch", "    name: 결함 추적", "    applies_to: code", "    role: 저장소의 실패하는 테스트와 재발한 결함을 정리한다.",
      "  - id: regression-docs", "    name: 회귀 문서", "    applies_to: documents", "    when: {text_words: [회귀, 재발], min_files: 1}", "    role: 회귀 테스트 시나리오 문서를 점검한다.",
      "lens:", "  title: 품질 관점", "  groups:", "    - title: 결함·재발", "      match: [버그, 재발, 결함, 회귀]",
      "---", "# 품질관리 도우미", "결함과 재발을 먼저 본다."].join("\n"));
    const all = loadPacks([PACKS_DIR, userPacks]);
    expect(all.errors).toEqual([]);
    const rec = recommend(env.map, all.packs);
    const qa = rec.find((x) => x.packId === "qa");
    expect(qa && qa.score).toBeGreaterThan(30);
    const applied = applyPacks(env.map, env.grants, all.packs, ["qa"]);
    expect(applied.placements.some((p) => p.agentId === "defect-watch" && p.unitType === "code")).toBe(true);
    expect(applied.placements.some((p) => p.agentId === "regression-docs" && p.unitType === "documents")).toBe(true);
    expect(lensOf(applied.applied)?.groups[0]?.title).toBe("품질 관점: 결함·재발");
    expect(personaPrompt(applied.applied, applied.placements)).toContain("결함과 재발을 먼저 본다");
  });
});

describe("기준 4: 팩을 바꾸면 브리핑의 관점과 배치된 에이전트가 바뀐다", () => {
  async function withWorkModel() {
    const env = await indexedEnv();
    writeFileSync(join(env.root, "업무문서", "체크리스트", "정산_할일.md"), "# 12월 정산 할 일\n\n- [ ] 11월 세금계산서 누락분 재발행 확인\n- [ ] 4분기 정산 마감 보고서 작성\n- [ ] 월말 청구서 발송 준비\n\n충분히 긴 문서가 되도록 덧붙인 문장입니다. 이 문서는 시험용입니다.\n");
    await env.reindex();
    await refreshWorkModel(env.map, { extractor: new FakeExtractor(), today: "2026-12-21" });
    return env;
  }

  it("IT 팩과 재무 팩은 서로 다른 관점 구역과 서로 다른 에이전트 배치를 만든다", async () => {
    const env = await withWorkModel();
    const it = applyPacks(env.map, env.grants, packs, ["it"]);
    const bIt = buildBriefing(env.map, { today: "2026-12-21", lens: lensOf(it.applied) });
    const itPlace = storedPlacements(env.map);
    const fin = applyPacks(env.map, env.grants, packs, ["finance"]);
    const bFin = buildBriefing(env.map, { today: "2026-12-21", lens: lensOf(fin.applied) });
    const finPlace = storedPlacements(env.map);
    const titles = (b: typeof bIt) => b.sections.filter((s) => s.id === "lens").map((s) => s.title);
    expect(titles(bIt).length).toBeGreaterThan(0);
    expect(titles(bFin).length).toBeGreaterThan(0);
    expect(titles(bIt).every((t) => t.startsWith("IT·개발 관점"))).toBe(true);
    expect(titles(bFin).every((t) => t.startsWith("재무·정산 관점"))).toBe(true);
    expect(titles(bIt)).not.toEqual(titles(bFin));
    const ent = (b: typeof bIt) => b.sections.filter((s) => s.id === "lens").flatMap((s) => s.entries.map((e) => e.text));
    expect(ent(bFin).some((t) => /세금계산서|정산|청구/.test(t))).toBe(true);
    expect(ent(bFin).some((t) => /백업|테스트|배포/.test(t))).toBe(false);
    expect(ent(bIt).some((t) => /백업|테스트|환불|배포|출시/.test(t))).toBe(true);
    expect(bIt.sections.filter((s) => s.id === "lens").flatMap((s) => s.entries.map((e) => `${e.text} <- ${e.reason}`)).filter((t) => /세금계산서 누락분|정산 마감/.test(t))).toEqual([]);
    // 관점은 같은 일 모델에서 온다: 모든 항목에 출처가 있다
    for (const s of bIt.sections) for (const e of s.entries) expect(e.sources.length).toBeGreaterThan(0);
    // 배치: 팩에 따라 다르다
    expect(new Set(itPlace.map((p) => p.packId))).toEqual(new Set(["it"]));
    expect(new Set(finPlace.map((p) => p.packId))).toEqual(new Set(["finance"]));
    expect(itPlace.map((p) => p.agentId)).toContain("repo-watch");
    expect(finPlace.map((p) => p.agentId)).not.toContain("repo-watch");
    expect(itPlace.find((p) => p.agentId === "repo-watch")?.unitName).toBe("workspace/orderhub-api");
    expect(selectedPackIds(env.map)).toEqual(["finance"]);
    // 대화 지시문도 달라진다
    expect(personaPrompt(it.applied, itPlace)).toContain("IT·개발");
    expect(personaPrompt(fin.applied, finPlace)).toContain("재무·정산");
    expect(personaPrompt(fin.applied, finPlace)).not.toContain("repo-watch");
  });

  it("복수 선택: 두 팩의 관점과 배치가 함께 적용되고, 선택을 비우면 사라진다", async () => {
    const env = await withWorkModel();
    const both = applyPacks(env.map, env.grants, packs, ["it", "finance"]);
    expect(new Set(both.placements.map((p) => p.packId))).toEqual(new Set(["it", "finance"]));
    const b = buildBriefing(env.map, { today: "2026-12-21", lens: lensOf(both.applied) });
    expect(new Set(b.sections.filter((s) => s.id === "lens").map((s) => s.title.split(":")[0]))).toEqual(new Set(["IT·개발 관점", "재무·정산 관점"]));
    const none = applyPacks(env.map, env.grants, packs, []);
    expect(none.placements).toEqual([]);
    expect(buildBriefing(env.map, { today: "2026-12-21", lens: lensOf(none.applied) }).sections.some((s) => s.id === "lens")).toBe(false);
  });

  it("DB 에이전트는 연결한 DB 에 배치된다", async () => {
    const env = await withWorkModel();
    const r = applyPacks(env.map, env.grants, packs, ["finance"], [{ id: "db-1", name: "orderhub", shown: "workspace/재무자료/orderhub.db", rootId: env.grants.list()[0]!.id, rel: "재무자료/orderhub.db" }]);
    const p = r.placements.find((x) => x.agentId === "ledger-reconcile");
    expect(p?.unitName).toBe("workspace/재무자료/orderhub.db");
    // when 조건: 예산·집행이 적힌 문서가 있는 문서 묶음에만 예산 점검이 배치된다
    const budget = r.placements.filter((x) => x.agentId === "budget-watch");
    expect(budget.length).toBeGreaterThan(0);
    expect(budget.every((x) => x.unitType === "documents")).toBe(true);
  });

  it("관점 구역은 같은 팩·같은 일 모델이면 항상 같다(AI 를 부르지 않는다)", async () => {
    const env = await withWorkModel();
    const a = applyPacks(env.map, env.grants, packs, ["it"]);
    const b1 = buildBriefing(env.map, { today: "2026-12-21", lens: lensOf(a.applied) });
    const b2 = buildBriefing(env.map, { today: "2026-12-21", lens: lensOf(a.applied) });
    expect(b2.sections).toEqual(b1.sections);
  });
});

describe("기준 2: claude 가 없거나 로그아웃이면 무엇을 해야 하는지 안내한다", () => {
  it("상태마다 해야 할 일이 차례로 적혀 있다", () => {
    const na = loginGuidance({ state: "not_installed", reason: "x" });
    expect(na.level).toBe("action");
    expect(na.steps.join(" ")).toContain("설치");
    expect(na.steps.join(" ")).toContain("claude");
    expect(na.link).toContain("claude.com");
    const lo = loginGuidance({ state: "login_required", reason: "x" });
    expect(lo.steps.length).toBeGreaterThanOrEqual(3);
    expect(lo.steps.join(" ")).toContain("`claude`");
    expect(lo.steps.join(" ")).toContain("다시 확인");
    expect(loginGuidance({ state: "error", message: "x" }).level).toBe("action");
    expect(loginGuidance({ state: "ready", method: "claude.ai", plan: "max" })).toMatchObject({ level: "ok", steps: [] });
  });
});

describe("실제 Claude CLI 의 로그아웃 상태", () => {
  it("빈 설정 폴더로 로그아웃 상태를 만들면 안내가 '로그인' 단계를 말한다(토큰을 쓰지 않는다)", async () => {
    const { ClaudeAdapter } = await import("@drco/agent-core");
    const st = await new ClaudeAdapter().checkLogin({ CLAUDE_CONFIG_DIR: tempDir() });
    expect(["login_required", "not_installed"]).toContain(st.state);
    const g = loginGuidance(st);
    expect(g.level).toBe("action");
    expect(g.steps.length).toBeGreaterThanOrEqual(3);
  });
});

describe("첫 브리핑", () => {
  it("배치된 영역의 문서부터 상한만큼만 읽고, 검증 없이 브리핑을 만든다", async () => {
    const env = await indexedEnv();
    const ex = new FakeExtractor();
    const { placements } = applyPacks(env.map, env.grants, packs, ["it"]);
    const r = await runFirstBriefing({ db: env.map, extractor: ex, today: "2026-12-21", placements, maxFiles: 6 });
    expect(r.read).toBe(6);
    expect(ex.calls).toBe(6);
    expect(r.remaining).toBeGreaterThan(0);
    expect(r.items).toBeGreaterThan(0);
    expect(r.briefing.sections.length).toBeGreaterThan(0);
    for (const s of r.briefing.sections) for (const e of s.entries) expect(e.sources.length).toBeGreaterThan(0);
    // 같은 내용을 다시 읽지 않는다
    const r2 = await runFirstBriefing({ db: env.map, extractor: ex, today: "2026-12-21", placements, maxFiles: 6 });
    expect(r2.read).toBe(6); // 남은 파일을 이어서 읽는다
    expect(ex.calls).toBe(12);
  });
});
