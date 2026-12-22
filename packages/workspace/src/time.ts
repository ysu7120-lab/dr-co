/**
 * 사용자의 시간대 기준 날짜(YYYY-MM-DD). `toISOString()` 은 UTC 라서 한국에서는 오전 9시 전까지 어제 날짜가 된다.
 * "오늘"·기한·브리핑 날짜처럼 사람이 보는 날짜는 모두 이것을 쓴다.
 */
export const localDate = (d: Date = new Date()): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
