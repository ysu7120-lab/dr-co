export interface Segment {
  /** 원문에서의 위치 (예: "줄 12-30", "시트 12월", "슬라이드 3", "쪽 1", "테이블 orders") */
  loc: string;
  text: string;
}

/** 건너뛴 이유. 기록으로 남기고 색인은 계속한다. */
export type SkipReason =
  | "too_large" // 너무 큼
  | "encrypted" // 암호가 걸려 있음
  | "corrupt" // 깨져서 열 수 없음
  | "binary" // 글자가 아닌 파일
  | "legacy_office" // 옛 Office 형식(.doc/.xls/.ppt)
  | "hwp5_unsupported" // HWP 5 (바이너리) — 아직 추출하지 않음
  | "empty" // 내용이 없음
  | "read_error" // 읽다가 오류(권한, 다른 프로그램이 잠금 등)
  | "timeout" // 시간 초과
  | "changed_while_reading"; // 읽는 사이에 바뀜

export type ExtractOutcome =
  | { ok: true; segments: Segment[]; truncated: boolean; note?: string; redactions?: number }
  | { ok: false; status: "skipped" | "metadata"; reason: SkipReason | "image" | "archive" | "executable" | "media" | "other" };

export const fail = (status: "skipped" | "metadata", reason: Extract<ExtractOutcome, { ok: false }>["reason"]): ExtractOutcome => ({
  ok: false,
  status,
  reason,
});
