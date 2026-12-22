# 4단계 결과 — 어댑터 설계 확인 (GPT)

완료일: 2026-12-21 · 판정: **통과** (통과 기준 3번 경로로 통과. 아래 "통과 기준 대비 결과" 참고)

## 통과 기준 대비 결과

| 통과 기준 | 결과 |
|---|---|
| 1. 3단계 통과 기준 1, 2, 3이 GPT에서도 통과한다 | 충족. 공통 시험을 두 두뇌에 같은 코드로 돌려 GPT 20개 전부 통과, 전체 3회 반복 |
| 2. 그 과정에서 어댑터 바깥 코드를 한 줄도 고치지 않았다 | **충족하지 못했다.** 인터페이스(`brain.ts`)를 고쳤다. 아래 2장 |
| 3. 고쳐야 했다면 인터페이스를 수정하고 3단계 통과 기준을 다시 전부 통과시킨다 | 충족. 인터페이스 수정 후 Claude 시험을 다시 돌려 통과 |

기준 2를 만족하지 못한 것은 설계 확인의 결과물이다. 이 단계가 있는 이유가 바로 이것이다.

## 1. 만든 것

| 파일 | 역할 |
|---|---|
| [src/codex-adapter.ts](../packages/agent-core/src/codex-adapter.ts) | GPT 구현체. `codex app-server`를 자식 프로세스로 띄워 JSON-RPC로 통신 |
| [src/codex-rpc.ts](../packages/agent-core/src/codex-rpc.ts) | 줄 단위 JSON-RPC 클라이언트(인증 정보는 다루지 않음) |
| [src/codex-executable.ts](../packages/agent-core/src/codex-executable.ts) | 실행 파일 탐색, Dr.Co 전용 codex 홈 경로 |
| [src/async-queue.ts](../packages/agent-core/src/async-queue.ts) | 알림을 제너레이터로 잇는 큐 |
| [test/conformance.ts](../packages/agent-core/test/conformance.ts) | **두뇌 공통 시험.** 3단계 시험을 옮겨 Claude와 GPT가 같은 코드를 쓴다 |
| [test/codex-adapter.test.ts](../packages/agent-core/test/codex-adapter.test.ts), [test/source-scan.test.ts](../packages/agent-core/test/source-scan.test.ts) | GPT 전용 시험, 모든 어댑터에 적용하는 소스 검사 |
| `experiments/codex-probe.mjs` | 프로토콜 탐색용 임시 스크립트(제품 코드 아님, 저장소에서 제외) |

시험 결과: 전체 57개 통과(Claude 포함 공통 시험, GPT 20개, 소스 검사). 2단계 검증기 168개 통과.

## 2. 인터페이스가 바뀐 곳

| 변경 | 이유 |
|---|---|
| `BrainAdapter.inertTools` 추가 | Claude는 내장 도구를 통째로 제거할 수 있지만 Codex는 일부를 끌 수 없다. 끌 수 없는 것 중 파일·계정·네트워크에 닿지 못하는 이름을 어댑터가 선언한다 |
| `findLockViolations(init, allowed, inertTools)` | 위 목록을 받아 위반으로 보지 않는다. Claude는 빈 목록이라 3단계와 동작이 같다 |
| `init.effort` 의미 | Claude와 GPT 모두 "요청값을 전달했고 모델이 지원한다고 답한 경우만" 값을 채운다 |

그 밖의 인터페이스(`run`, `checkLogin`, `BrainTool`, 이벤트 타입)는 그대로다. **도구 정의 하나(`BrainTool`)가 두 두뇌에서 그대로 쓰였다.** 로그인 절차의 차이(아래 3.5)는 인터페이스에 아직 넣지 않았고 13단계로 넘긴다.

## 3. 알게 된 것

### 3.1 사용자의 기존 Codex 설정을 쓰면 잠금이 뚫린다
사용자의 `~/.codex` 설정에 있던 Node 실행 도구(`node_repl`)로 GPT가 비밀 파일을 읽었다(2회 시도 중 1회 노출). 같은 설정에서 ChatGPT에 연결된 Gmail·GitHub·Vercel 등 도구가 수백 개 붙었다. 그래서 **Dr.Co 전용 codex 홈**(`CODEX_HOME`)을 쓰고, 이 홈에는 플러그인·앱·MCP 서버·훅이 없다. 시험에서는 `mcpServerStatus/list`가 서버 0개를 돌려주는 것을 확인했다.

### 3.2 Windows의 Codex 샌드박스는 읽기를 가두지 못한다
- 읽기 전용 샌드박스에서 `C:\workspace`, 문서 폴더, 공용 폴더의 파일이 읽혔다. 읽히지 않은 위치(임시 폴더, 사용자 홈 최상위)는 우연한 권한 설정 때문이었다.
- 읽기 범위를 작업 폴더로 제한하는 권한 프로필을 만들어 봤지만 `windows sandbox: elevated Windows sandbox requires effective :root read access` 오류로 거부되었다. Windows에서는 전체 읽기 권한이 필수다.
- 그래서 샌드박스에 기대지 않고 **도구를 제거**한다: `shell_tool`, `unified_exec`, `view_image`, `apps`, `plugins`, `hooks`, `goals`, `image_generation`, `browser_use`, `computer_use`, `in_app_browser`, `sleep_tool`, `tool_suggest`, `multi_agent` 비활성.
- 이후 기준 2 시험의 비밀 파일은 저장소 안(`tests/.secret-tmp/`)에 둔다. 임시 폴더는 샌드박스가 우연히 막아 주어 시험이 의미가 없기 때문이다.

### 3.3 잠금 검증 방식이 다르다
Claude는 시작 시 도구 목록을 알려 준다. Codex는 알려 주지 않는다. 대신 다음 세 가지를 조합한다.
1. `codex debug prompt-input`: 모델에게 보이는 도구 정의를 토큰 없이 출력한다. 최상위 도구와 `exec` 설명 안의 중첩 도구(`exec_command`, `apply_patch` 등)를 뽑는다.
2. `mcpServerStatus/list`: 붙어 있는 MCP 서버.
3. `account/read`: 계정 종류(구독인지 API 키인지).
이 세 결과를 3단계와 같은 `init` 이벤트로 만들어 같은 `findLockViolations`에 넣는다.

### 3.4 끌 수 없는 내장 도구가 남는다
JavaScript 격리 실행기(`exec`, 파일·네트워크 없음), 패치 적용(`apply_patch`, 읽기 전용 샌드박스라 쓰기 실패), 하위 에이전트 도구, MCP 자원 조회(서버 0개라 비어 있음), 사용자에게 묻는 도구. 파일을 읽는 도구는 아니라고 판단해 `CODEX_INERT_TOOLS`로 관리한다. 이 판단은 도구 정의를 읽어서 한 것이고, 모든 경우를 시험한 것은 아니다(5장).

### 3.5 로그인 방식이 다르다 (13단계로 이월)
Claude는 사용자가 이미 로그인한 `claude`를 그대로 쓴다. Codex는 3.1 때문에 Dr.Co 전용 홈을 쓰므로 **그 홈에 별도로 로그인**해야 한다. 이번 시험은 사용자가 직접 `codex login`을 한 번 실행했다. 제품에서는 온보딩이 이 로그인을 안내하거나 대행해야 한다. 필요한 프로토콜(`account/login/start`)은 확인했지만 구현·시험하지 않았다. T3 Code가 같은 방식(관리 홈)을 쓰는 것과 일치한다.

### 3.6 동적 도구(MCP 서버 없이 앱 안에서 도구 실행)
`thread/start`의 `dynamicTools`로 도구를 주면 Codex가 `item/tool/call` 요청을 보내고 Dr.Co가 앱 안에서 바로 실행한다. 별도 MCP 서버 프로세스가 필요 없다. 두 가지 제약이 있다.
- **실험 기능이다.** `initialize`에서 `experimentalApi: true`를 선언해야 하고, 버전이 바뀌면 깨질 수 있다.
- 도구 이름이 `mcp__`로 시작하는 것을 예약해 두어(`dynamic tool name is reserved`) 안에서는 `drco__`를 쓰고, 밖으로는 공통 이름 `mcp__drco__`로 바꿔 낸다. 이 오류는 첫 라이브 시험에서 발견했다.

## 4. GPT의 측정값

| 항목 | GPT (gpt-5.6-luna, low) | Claude (haiku, low) |
|---|---|---|
| 한 번의 시험 실행당 평균 토큰 | 약 9,100 (8회, 72,816) | 약 2,600 (12회, 31,110) |
| 같은 읽기 도구를 두 번 호출 | 4번 중 3번 | 관찰 안 됨 |

- GPT는 입력 토큰이 Claude 잠금 실행의 3배 이상이다. 시스템 프롬프트를 지정했는데도 크다. 줄일 방법은 16단계에서 찾는다.
- 호출 횟수는 모델이 정한다. 시험은 어댑터가 호출을 **중복하거나 빠뜨리지 않는지**(도구 처리 함수가 실행된 횟수 = 두뇌가 호출한 횟수)만 확인한다. 쓰기 도구가 중복 호출되어도 승인 없이는 실행되지 않으므로 안전하지만, 읽기 비용에는 영향이 있다.
- 실제로 실행된 모델은 `gpt-5.6-luna`, `gpt-6-luna`로 기록되어 요청과 같다. 추론 강도는 `model/list`가 해당 모델의 지원 목록에 요청값이 있다고 답한 경우만 채운다(thread/start 응답의 추론 강도 필드는 비어 있었다). Claude와 같은 한계다.

## 5. 한계 (통과 판정에 영향 없음)

1. 잠금이 뚫렸을 때의 중단 경로는 단위 시험만 했다(`FORBIDDEN_ITEMS`가 성공하면 `lock_violation`). 끌 수 없는 도구를 일부러 켜서 전 과정을 시험하지는 못했다.
2. 끌 수 없는 내장 도구(`exec`의 JavaScript 격리 실행기 등)가 정말 파일·네트워크에 닿지 못하는지는 도구 설명("no Node, no file system, no network access")과 기준 2 시험 3번(모든 도구 시도 지시, 2회 반복 통과)으로만 확인했다. 해당 격리 실행기의 보안을 직접 검증하지는 않았다.
3. 로그아웃은 빈 `CODEX_HOME`으로 흉내 냈다.
4. 취소(abort)와 한도 이벤트(`account/rateLimits/updated`) 경로는 시험하지 않았다. 코드는 있다.
5. 시험 중 만들어진 대화(스레드)가 시험용 codex 홈에 쌓인다(`ephemeral: false`인 세션 재개 시험).
6. `work` 프로필의 GPT 모델(`gpt-6-luna`, medium)은 임시 값이다. 16단계에서 정한다.
7. 처음에 만든 시험 두 곳이 틀렸다가 고쳐졌다: 기준 2·승인 시험이 로그인 실패로 일찍 끝나도 통과하던 문제(실행이 끝까지 갔는지 확인하도록 수정), `mcp__` 예약 접두어.

## 6. 이후 단계에 넘기는 사항

| 단계 | 내용 |
|---|---|
| 13 온보딩 | Codex 전용 홈의 로그인 안내·대행. 로그인 절차의 두뇌별 차이를 인터페이스에 넣을지 결정 |
| 16 GPT 정식 연동 | 토큰 절감, `work`용 모델 결정, 취소·한도 시험, 실험 기능(`dynamicTools`) 의존도 재검토, 시험용 홈의 쌓인 스레드 정리 |
| 5 허락 범위 | 이번에 알게 된 사실(내장 도구를 제거하면 허락 범위를 두뇌가 우회할 수 없다)을 Dr.Co 도구 계층 설계의 전제로 삼는다 |
