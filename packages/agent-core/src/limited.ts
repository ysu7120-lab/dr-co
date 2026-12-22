import type { BrainId } from "./brain.js";

/**
 * 제한 모드: 어떤 두뇌에서 측정 기준에 못 미친 기능. 기능을 끄고 이유를 사용자에게 알린다(PLAN 16단계 기준 3).
 * 근거는 docs/stage-16-GPT-정식-연동.md 의 측정 결과다. 목록이 비어 있으면 그 두뇌에서 모든 기능이 기준을 넘었다는 뜻이다.
 */
export type LimitedFeature = "chat-write" | "delegation" | "db-analysis" | "work-model";

export interface Limitation {
  feature: LimitedFeature;
  /** 사용자에게 보이는 기능 이름 */
  label: string;
  /** 사용자에게 보이는 이유 */
  reason: string;
}

export const LIMITED_MODE: Record<BrainId, Limitation[]> = {
  claude: [],
  gpt: [
    {
      feature: "db-analysis",
      label: "문서와 DB 자동 대조",
      reason: "GPT 로는 5개 중 4개 이상 찾는 기준을 안정적으로 넘지 못했고(측정 3회 중 1회 미달) 토큰을 5배 가까이 씁니다. DB 를 연결할 때의 분석과 DB 에 대한 질문은 그대로 됩니다",
    },
  ],
  gemini: [
    {
      feature: "db-analysis",
      label: "문서와 DB 자동 대조",
      reason: "Gemini 로는 아직 재 보지 못했습니다(주간 한도를 거의 다 써서 측정을 멈췄습니다). 측정 전까지 자동 대조는 끄고, DB 를 연결할 때의 분석과 DB 질문은 그대로 됩니다",
    },
  ],
};

/**
 * 기능 제한은 아니지만 사용자가 알고 써야 하는 점. 온보딩 두뇌 선택과 설정 화면에 보인다.
 * 근거는 해당 두뇌 약관 원문(docs/stage-17-Gemini-연동.md 에 주소를 적었다).
 */
export const BRAIN_NOTICES: Record<BrainId, string[]> = {
  claude: [],
  gpt: [],
  gemini: [
    "Google 약관상 사용 기록(Interactions)이 수집되고 Google 직원·계약자가 볼 수 있으며 서비스 개선에 쓰일 수 있습니다. 약관은 기밀 정보를 보내지 말라고 안내합니다. 기록 사용을 줄이려면 터미널에서 agy 를 열어 /config 의 텔레메트리를 끄세요(끄더라도 서비스 제공을 위한 처리는 계속됩니다).",
    "Gemini 는 같은 일에 구독 한도를 많이 씁니다. 이 PC 의 측정에서 일 모델 한 번 구축이 주간 한도의 약 26%, 대화 40여 번이 약 37%를 썼습니다.",
  ],
};
export const noticesOf = (brain: BrainId): string[] => BRAIN_NOTICES[brain] ?? [];

export const limitationsOf = (brain: BrainId): Limitation[] => LIMITED_MODE[brain] ?? [];
export const isLimited = (brain: BrainId, feature: LimitedFeature): boolean => limitationsOf(brain).some((l) => l.feature === feature);
