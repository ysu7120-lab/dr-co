import type { BrainId, EffortLevel } from "../src/brain.js";

/**
 * 시험에 쓰는 모델·추론 강도 배정. 테스트마다 따로 정하지 않고 여기 한 곳에서 고른다.
 * 근거와 단계별 배정은 docs/PLAN.md 6.5 절.
 *
 * - mechanic: 잠금·허락·승인·세션처럼 모델 능력과 무관한 동작. 가장 싼 조합.
 * - triage:   자율 루프의 "볼 가치가 있나" 선별.
 * - work:     질문 답변, 할 일 추출, 분석. 제품의 기본 작업 조합이며 정확도 합격선은 이 조합으로 잰다.
 */
export interface TestProfile {
  name: "mechanic" | "triage" | "work";
  model: string;
  effort: EffortLevel;
  /** 실제 실행된 모델 이름에 들어 있어야 하는 문자열 */
  expectModel: string;
  /** 요청한 이름이 별칭이라 실제 이름과 달라야 하는가 (Claude 는 별칭을 쓰고 GPT 는 정식 이름을 쓴다) */
  aliased: boolean;
}

type ProfileSet = Record<TestProfile["name"], TestProfile>;

export const PROFILES: Record<BrainId, ProfileSet> = {
  claude: {
    mechanic: { name: "mechanic", model: "haiku", effort: "low", expectModel: "haiku", aliased: true },
    triage: { name: "triage", model: "haiku", effort: "low", expectModel: "haiku", aliased: true },
    work: { name: "work", model: "sonnet", effort: "medium", expectModel: "sonnet", aliased: true },
  },
  // GPT: mechanic·triage 는 가장 작은 등급(Luna) low, work 는 Claude 의 sonnet 과 같은 등급인 Sol medium(16단계에서 정했다).
  // 비교 측정용으로 DRCO_TEST_WORK_MODEL 로 work 의 모델을 바꿀 수 있다(예: gpt-6-luna). 기본값은 제품이 쓰는 값이다.
  gpt: {
    mechanic: { name: "mechanic", model: "gpt-5.6-luna", effort: "low", expectModel: "luna", aliased: false },
    triage: { name: "triage", model: "gpt-5.6-luna", effort: "low", expectModel: "luna", aliased: false },
    work: {
      name: "work",
      model: process.env.DRCO_TEST_WORK_MODEL ?? "gpt-6.2-sol",
      effort: "medium",
      expectModel: (process.env.DRCO_TEST_WORK_MODEL ?? "gpt-6.2-sol").replace(/^gpt-[\d.]+-/, ""),
      aliased: false,
    },
  },
  // Gemini(Antigravity): 이 계정(무료·Plus)에서 쓸 수 있는 계열은 Helium 과 Hydrogen 이다(`agy models`).
  // mechanic·triage 는 가장 빠른 Helium low, work 는 Hydrogen medium. 비교 측정용으로 DRCO_TEST_WORK_MODEL 로 바꿀 수 있다.
  gemini: {
    mechanic: { name: "mechanic", model: "gemini-helium", effort: "low", expectModel: "helium", aliased: false },
    triage: { name: "triage", model: "gemini-helium", effort: "low", expectModel: "helium", aliased: false },
    work: {
      name: "work",
      model: process.env.DRCO_TEST_WORK_MODEL ?? "gemini-4-hydrogen",
      effort: "medium",
      expectModel: (process.env.DRCO_TEST_WORK_MODEL ?? "gemini-4-hydrogen").replace(/^gemini-(\d+-)?/, ""),
      aliased: false,
    },
  },
};
