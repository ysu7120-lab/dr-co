/**
 * 영어로 된 DB 스키마 이름(테이블·열·상태 값)에 한국어 별칭을 붙이는 용어집.
 * 한국어 질문("미처리 주문")과 영어 스키마(`orders.status = 'pending'`)를 어휘 검색으로 잇기 위한 것이다.
 * 일반 업무 용어만 다룬다. 용어집에 없는 이름은 별칭 없이 그대로 색인된다(그래서 어휘 검색의 한계가 남는다).
 *
 * 이 용어집은 질문 20개의 DB 질문들이 실패하는 것을 본 뒤에 만들었다(6단계 결과 문서에 밝혀 두었다).
 */
const ENTRIES: Record<string, string> = {
  order: "주문", customer: "거래처 고객", client: "고객", product: "제품 상품", item: "항목 품목", invoice: "세금계산서 청구서 송장",
  payment: "결제 지급", pay: "결제", paid: "결제완료 지급완료", unpaid: "미결제 미지급", price: "가격 단가", unit: "단위", amount: "금액",
  total: "합계 총액", sum: "합계", revenue: "매출", sale: "판매 매출", cost: "비용 원가", expense: "지출", income: "수입", quantity: "수량",
  qty: "수량", stock: "재고", inventory: "재고", warehouse: "창고", status: "상태", state: "상태", pending: "대기 미처리 보류", processing: "처리중 진행중",
  completed: "완료 처리완료", complete: "완료", done: "완료", closed: "종료 마감", open: "열림 진행중", cancelled: "취소", canceled: "취소", cancel: "취소",
  refunded: "환불", refund: "환불", returned: "반품", shipped: "배송 출고", delivered: "배송완료", failed: "실패", missing: "누락 빠짐 없음",
  issued: "발행", draft: "초안 임시", approved: "승인", rejected: "반려 거절", active: "활성", inactive: "비활성", enabled: "사용", disabled: "중지",
  region: "지역", city: "도시", address: "주소", phone: "전화", email: "이메일", date: "날짜 일자", time: "시간", created: "생성 등록", updated: "수정 갱신",
  deleted: "삭제", due: "마감 기한", deadline: "마감", start: "시작", end: "종료", owner: "담당자 소유자", assignee: "담당자", manager: "관리자 팀장",
  author: "작성자", title: "제목", name: "이름", description: "설명 내용", note: "메모 비고", memo: "메모", comment: "의견 댓글", category: "분류 범주",
  type: "유형 종류", kind: "종류", count: "건수 개수", number: "번호 수", balance: "잔액", tax: "세금", discount: "할인", shipping: "배송",
  delivery: "배송", supplier: "공급사 협력사", vendor: "협력사 공급업체", contract: "계약", budget: "예산", task: "작업 할일 업무", todo: "할일",
  issue: "이슈 문제", ticket: "티켓 문의", bug: "결함 버그", project: "프로젝트", employee: "직원 사원", staff: "직원", user: "사용자", member: "회원 구성원",
  department: "부서", dept: "부서", team: "팀", role: "역할 직책", salary: "급여", wage: "임금", attendance: "근태 출근", leave: "휴가", vacation: "휴가",
  report: "보고서 리포트", log: "기록 로그", history: "이력", version: "버전", year: "연도", month: "월", quarter: "분기", week: "주", day: "일",
  level: "수준 등급", priority: "우선순위", rate: "비율 요율", percent: "퍼센트 비율", score: "점수", rating: "평점", currency: "통화", file: "파일",
};

const KEYS = new Set(Object.keys(ENTRIES));

function singular(w: string): string {
  if (KEYS.has(w)) return w;
  const cands = [w.replace(/ies$/, "y"), w.replace(/es$/, ""), w.replace(/s$/, ""), w.replace(/ed$/, ""), w.replace(/ing$/, "")];
  return cands.find((c) => KEYS.has(c)) ?? w;
}

/** 식별자나 값에서 영어 낱말을 뽑아 한국어 별칭 목록을 만든다 */
export function aliasesFor(...names: string[]): string[] {
  const out = new Set<string>();
  for (const n of names) {
    const words = n
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length >= 2);
    for (const w of words) {
      const k = singular(w);
      const a = ENTRIES[k];
      if (a) a.split(" ").forEach((x) => out.add(x));
    }
  }
  return [...out];
}
