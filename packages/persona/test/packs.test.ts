import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GrantStore } from "@drco/workspace";
import { indexAll, openMap } from "@drco/map";
import { applyPacks, lensOf, loadPacks, personaPrompt, recommend, runFirstBriefing, type Pack } from "../src/index.js";
import { FakeExtractor, PACKS_DIR, tempDir } from "./helpers.js";

/**
 * 18단계 기준 3: 팩 6종(디자인, QA, 재무, 마케팅, IT, 인사) 각각으로 13단계 기준 1(첫 브리핑까지 10분 안)과
 * 기준 4(팩을 바꾸면 브리핑의 관점과 배치가 바뀐다)를 통과한다. 직무마다 그 직무의 문서가 든 작은 작업 폴더를 쓴다.
 */
const { packs, errors } = loadPacks([PACKS_DIR]);
const byId = (id: string): Pack => packs.find((p) => p.id === id) as Pack;

const PAD = "이 문서는 시험용이며 충분한 길이가 되도록 덧붙인 문장입니다. 담당자와 일정은 아래 목록을 따릅니다.\n";
const WORKSPACES: Record<string, { files: Record<string, string>; lensTitle: string; expect: RegExp; other: RegExp }> = {
  design: {
    lensTitle: "디자인 관점",
    files: {
      "디자인/시안_리뷰.md": `# 메인 화면 시안 리뷰\n${PAD}- [ ] 시안 v3 피드백 중 버튼 간격 수정 요청 반영 확인\n- [ ] 와이어프레임 리뷰 의견 정리\n`,
      "디자인/에셋_전달.md": `# 에셋 전달 목록\n${PAD}- [ ] 아이콘 에셋 해상도 확인 후 개발 전달\n- [ ] 브랜드 폰트 파일 전달\n`,
    },
    expect: /시안|에셋|와이어프레임|피드백/,
    other: /채용|면접|캠페인|결함/,
  },
  qa: {
    lensTitle: "QA 관점",
    files: {
      "품질/회귀_시나리오.md": `# 회귀 테스트 시나리오\n${PAD}- [ ] 결제 취소 시나리오 회귀 테스트 실행\n- [ ] 재발한 결함 재현 조건 정리\n`,
      "품질/릴리스_검증.md": `# 릴리스 검증 목록\n${PAD}- [ ] 릴리스 전 테스트 케이스 검증 결과 기록\n- [ ] 차단 버그 목록 확인\n`,
    },
    expect: /결함|테스트|시나리오|재현|버그|검증/,
    other: /채용|면접|캠페인|시안/,
  },
  finance: {
    lensTitle: "재무·정산 관점",
    files: {
      "재무/정산_할일.md": `# 12월 정산 할 일\n${PAD}- [ ] 11월 세금계산서 누락분 재발행 확인\n- [ ] 4분기 정산 마감 보고서 작성\n`,
      "재무/예산_집행.md": `# 예산 집행 점검\n${PAD}- [ ] 4분기 예산 집행 내역과 청구서 대사\n- [ ] 환불 건 정산 반영\n`,
    },
    expect: /세금계산서|정산|예산|청구|환불/,
    other: /채용|면접|캠페인|시안|결함/,
  },
  marketing: {
    lensTitle: "마케팅 관점",
    files: {
      "마케팅/캠페인_일정.md": `# 겨울 캠페인 일정\n${PAD}- [ ] 캠페인 랜딩 페이지 발행 검수\n- [ ] 뉴스레터 초안 작성 후 발행\n`,
      "마케팅/성과_보고.md": `# 광고 성과 보고\n${PAD}- [ ] 노출·클릭·전환 수치 채널별 정리\n- [ ] 보도자료 배포 일정 확정\n`,
    },
    expect: /캠페인|뉴스레터|발행|전환|보도자료|성과/,
    other: /채용|면접|세금계산서|결함/,
  },
  it: {
    lensTitle: "IT·개발 관점",
    files: {
      "개발/배포_점검.md": `# 서버 배포 점검\n${PAD}- [ ] 배포 전 서버 디스크 백업 확인\n- [ ] 장애 로그 정리와 빌드 테스트\n`,
      "개발/릴리스_계획.md": `# 릴리스 계획\n${PAD}- [ ] 브랜치 병합 후 릴리스 출시 준비\n- [ ] 장애 대응 문서 갱신\n`,
    },
    expect: /배포|백업|장애|빌드|릴리스|병합/,
    other: /채용|면접|캠페인|시안|세금계산서/,
  },
  hr: {
    lensTitle: "인사 관점",
    files: {
      "인사/채용_진행.md": `# 채용 진행 현황\n${PAD}- [ ] 면접 결과 통보가 밀린 지원자 연락\n- [ ] 신규 입사자 온보딩 계약서 준비\n`,
      "인사/평가_교육.md": `# 평가와 교육 일정\n${PAD}- [ ] 연말 평가 면담 일정 확정\n- [ ] 퇴사 예정자 인수인계 확인\n`,
    },
    expect: /채용|면접|입사|퇴사|평가|온보딩|인수인계|면담/,
    other: /세금계산서|캠페인|시안|결함|배포/,
  },
};
const IDS = Object.keys(WORKSPACES);

async function workspaceFor(id: string) {
  const dir = tempDir();
  const root = join(dir, "workspace");
  for (const [rel, text] of Object.entries(WORKSPACES[id]!.files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const grants = new GrantStore();
  grants.add(root);
  const map = openMap(":memory:");
  await indexAll({ grants, db: map });
  return { root, grants, map };
}

describe("팩 파일", () => {
  it("범용을 더해 7개가 오류 없이 읽힌다(범용, 디자인, QA, 재무, 마케팅, IT, 인사)", () => {
    expect(errors).toEqual([]);
    expect(packs.map((p) => p.id).sort()).toEqual(["design", "finance", "general", "hr", "it", "marketing", "qa"]);
    for (const p of packs) {
      expect(p.persona.length).toBeGreaterThan(100);
      expect(p.lens?.title).toBeTruthy();
    }
  });
  it("관점 이름과 에이전트 id 가 팩마다 다르다(섞이지 않는다)", () => {
    const titles = packs.filter((p) => p.id !== "general").map((p) => p.lens?.title);
    expect(new Set(titles).size).toBe(titles.length);
  });
});

describe.each(IDS)("팩 %s", (id) => {
  const w = WORKSPACES[id]!;
  it("그 직무의 작업 폴더에서 1순위로 추천된다", async () => {
    const env = await workspaceFor(id);
    const rec = recommend(env.map, packs);
    expect(rec[0]?.packId).toBe(id);
    expect(rec[0]?.recommended).toBe(true);
  });
  it("기준 1: 적용하고 첫 브리핑까지 10분 안에 끝난다(관점·배치·출처 포함)", async () => {
    const env = await workspaceFor(id);
    const t0 = Date.now();
    const applied = applyPacks(env.map, env.grants, packs, [id]);
    const r = await runFirstBriefing({ db: env.map, extractor: new FakeExtractor(), today: "2026-12-21", placements: applied.placements, lens: lensOf(applied.applied), maxFiles: 6 });
    expect(Date.now() - t0).toBeLessThan(10 * 60_000);
    expect(r.read).toBe(2);
    expect(r.items).toBeGreaterThan(0);
    expect(applied.placements.length).toBeGreaterThan(0);
    expect(new Set(applied.placements.map((p) => p.packId))).toEqual(new Set([id]));
    const lens = r.briefing.sections.filter((s) => s.id === "lens");
    expect(lens.length).toBeGreaterThan(0);
    expect(lens.every((s) => s.title.startsWith(w.lensTitle))).toBe(true);
    for (const s of r.briefing.sections) for (const e of s.entries) expect(e.sources.length).toBeGreaterThan(0);
    const text = lens.flatMap((s) => s.entries.map((e) => e.text)).join("\n");
    expect(text).toMatch(w.expect);
    expect(text).not.toMatch(w.other);
    expect(personaPrompt(applied.applied, applied.placements)).toContain(byId(id).name);
  });
  it("기준 4: 다른 팩으로 바꾸면 관점 이름과 배치된 에이전트가 달라진다", async () => {
    const env = await workspaceFor(id);
    const mine = applyPacks(env.map, env.grants, packs, [id]);
    const others = IDS.filter((x) => x !== id);
    for (const o of others) {
      const theirs = applyPacks(env.map, env.grants, packs, [o]);
      expect(lensOf(theirs.applied)?.groups[0]?.title).not.toBe(lensOf(mine.applied)?.groups[0]?.title);
      const a = new Set(mine.placements.map((p) => p.agentId));
      for (const p of theirs.placements) expect(a.has(p.agentId)).toBe(false);
    }
  });
});
