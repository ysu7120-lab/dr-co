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
  /** 요청한 이름이 별칭이라 실제 이름과 달라야 하는가 */
  aliased: boolean;
}

type ProfileSet = Record<TestProfile["name"], TestProfile>;

export const PROFILES: Record<BrainId, ProfileSet> = {
  claude: {
    mechanic: { name: "mechanic", model: "haiku", effort: "low", expectModel: "haiku", aliased: true },
    triage: { name: "triage", model: "haiku", effort: "low", expectModel: "haiku", aliased: true },
    work: { name: "work", model: "sonnet", effort: "medium", expectModel: "sonnet", aliased: true },
  },
};
