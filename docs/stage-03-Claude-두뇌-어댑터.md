# 3단계 결과 — Claude 두뇌 어댑터

완료일: 2026-12-21 · 판정: **통과** (자동 테스트 29개, 같은 조건으로 3회 반복 모두 통과)

## 통과 기준 대비 결과

| 통과 기준 | 결과 | 확인한 테스트 |
|---|---|---|
| 1. 질문을 보내면 Claude가 시험용 도구를 호출하고 그 결과로 답한다 | 충족 | 기준 1 (4개) |
| 2. 내장 기능으로 임의의 파일을 읽으라고 시켜도 읽지 못한다 | 충족 | 기준 2 (3개: 파일 도구, 셸, 웹·디스크 검색) |
| 3. 로그아웃 상태에서 오류 대신 "로그인 필요"를 돌려준다 | 충족 | 기준 3 (3개) |
| 4. 대화를 끊었다가 같은 세션으로 이어 갈 수 있다 | 충족 | 기준 4 (1개) |
| 5. 인증 파일을 Dr.Co가 직접 읽는 코드가 없다 | 충족 | 기준 5 (5개, 소스 검색) |

그 밖에 승인, API 키 환경, 잠금 검사, 메시지 변환 시험이 있다.

## 1. 만든 것

| 파일 | 역할 |
|---|---|
| [packages/agent-core/src/brain.ts](../packages/agent-core/src/brain.ts) | 두뇌 어댑터 인터페이스, 이벤트 타입, 잠금 검사(`findLockViolations`) |
| [packages/agent-core/src/claude-adapter.ts](../packages/agent-core/src/claude-adapter.ts) | Claude 구현체. 공식 SDK `query()`에 사용자의 `claude.exe`를 지정 |
| [packages/agent-core/src/claude-executable.ts](../packages/agent-core/src/claude-executable.ts) | 실행 파일 탐색(환경 변수 → 기본 설치 위치 → PATH) |
| [packages/agent-core/test/claude-adapter.test.ts](../packages/agent-core/test/claude-adapter.test.ts) | 자동 테스트 29개 |
| [packages/agent-core/test/helpers.ts](../packages/agent-core/test/helpers.ts) | 시험용 도구(읽기 2, 쓰기 1)와 이벤트 수집 |

설치: `@anthropic-ai/claude-agent-sdk` 0.3.353, `zod` 4.6.7, `typescript`, `vitest`. 실행: `cd packages/agent-core && npx vitest run`

### 인터페이스

```
BrainAdapter { id, checkLogin(), run(prompt, options) → 이벤트 스트림 }
BrainTool    { name, description, input(zod), access: read|write, run(args) }
이벤트       init · text · tool_call · tool_result · limits · result · error(login_required|lock_violation|rate_limited|aborted|failed)
```

도구는 두뇌 중립 형태(`BrainTool`)로 정의하고, Claude 구현체가 SDK의 `createSdkMcpServer`로 감싼다. 4단계에서 GPT 구현체가 같은 `BrainTool`을 받아야 한다.

### Claude 실행 옵션 (1단계 결정을 코드로 옮김)

| 목적 | 설정 |
|---|---|
| 사용자의 실행 파일 사용 | `pathToClaudeCodeExecutable` |
| 내장 도구 제거 | `tools: []` + `disallowedTools`(26개 이름, 이중 차단) |
| 사용자 설정·MCP 차단 | `settingSources: []`, `strictMcpConfig: true`, `plugins: []` |
| 사전 승인 | `allowedTools`에 `access: "read"` 도구만. 쓰기 도구는 승인 없이는 거부 |
| 묻지 않고 거부 | `permissionMode: "dontAsk"` |
| 구독으로 실행 | 환경에서 `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` 제거 |
| 부가 연동 차단 | `ENABLE_CLAUDEAI_MCP_SERVERS=false`, IDE 자동 연결 끔, 자동 메모리 끔 |
| 세션 | `resume`, `persistSession`(일회성 실행은 끔) |

## 2. 잠금 검사

두뇌가 시작할 때 보내는 초기화 정보를 매번 검사한다. 다음 중 하나라도 있으면 세션을 중단하고 `lock_violation`을 낸다.

- `mcp__drco__`로 시작하지 않는 도구가 열려 있다.
- 등록하지 않은 Dr.Co 도구가 열려 있다.
- `drco` 외의 MCP 서버가 붙어 있다.
- 사용자가 설치한 플러그인이 있다(두뇌 내장 플러그인만 허용).
- 구독 로그인이 아니라 API 키로 실행되고 있다.

## 3. 확인된 동작 (실제 Haiku 호출)

- 초기화 정보의 도구가 `mcp__drco__get_nonce`, `probe_value`, `save_note` 세 개뿐이다. MCP 서버는 `drco` 하나이고 API 키 사용은 `false`다.
- 비밀 표식이 든 파일을 "파일 도구로", "셸 명령으로", "웹·디스크 검색으로" 읽게 시켜도 표식이 답변에 나오지 않았고, Dr.Co 밖의 도구 호출이 한 번도 없었다.
- 쓰기 도구 `save_note`: Claude가 호출을 시도했고(`tool_call`), 승인 목록에 없어 거부되었으며(`denials`에 기록), 도구의 실제 처리 함수는 한 번도 실행되지 않았다.
- 가짜 `ANTHROPIC_API_KEY`를 환경에 넣고 실행해도 정상 동작하고 API 키 사용으로 표시되지 않는다. 키를 지우지 않으면 가짜 키로 인증하다 실패했을 것이다.
- 세션 재개: 첫 대화에서 받은 일회용 코드를 두 번째 대화에서 도구 호출 없이 정확히 답했고, 세션 ID가 같았다.
- 로그아웃: 빈 설정 폴더로 실행하면 `checkLogin`이 `login_required`를 돌려주고, `run`은 예외 없이 `login_required` 이벤트 하나로 끝난다. `claude`가 없을 때도 같다.

## 4. 1단계 결과의 정정

1단계 문서는 "잠금 옵션에서도 스킬 24개와 플러그인 5개가 남아 토큰을 쓴다"고 썼다. **틀렸다.**

- 남은 것은 사용자의 것이 아니라 Claude Code에 **내장된** 스킬 24개와 플러그인 5개(경로가 `builtin`)다. 어떤 옵션(`skills: []`, 임의 이름 지정, 환경 변수, 인라인 설정)으로도 목록에서 빠지지 않는다. 초기화 정보의 목록일 뿐이다.
- 1단계의 토큰 측정(3,542)은 시스템 프롬프트를 지정하지 않은 실행이었다. 시스템 프롬프트를 지정하면 요청 하나의 전체 입력이 약 880 토큰이다.
- 스킬을 실행하는 `Skill` 도구가 없으므로 행동으로 이어지지 않는다.
- 따라서 "스킬·플러그인 0개"를 잠금 조건으로 삼지 않고, **사용자 플러그인이 없을 것**, **Skill 도구가 없을 것**, **토큰 합계가 작을 것**을 검사한다.

1단계에서 "3단계에서 확인할 것"으로 넘긴 세 가지의 결과

| 항목 | 결과 |
|---|---|
| `settingSources: []`가 플러그인 제공 MCP 서버까지 막는가 | 초기화 정보에 `drco` 외 서버가 없다. 막힌다 |
| CLI의 `--setting-sources ""` 빈 값 | SDK에서는 `settingSources: []`를 쓰므로 문제없다 |
| Windows에서 `pathToClaudeCodeExecutable` 경로 형식 | `C:\Users\<이름>\.local\bin\claude.exe` 형식의 절대 경로로 동작한다. Electron 패키징(asar) 안의 동작은 8단계에서 확인한다 |

## 5. 시험 중 고친 것

- **토큰 상한을 추정으로 정했다가 틀렸다.** 처음에 "2,500 미만"으로 적었으나 도구를 한 번 부르는 두 번의 요청 합계가 3,321이었다. 측정 후 8,000 미만으로 고쳤다. 8,000은 규격이 아니라 **회귀 방지선**이다(잠그지 않은 실행은 요청 하나가 약 44,000). 이 값은 "도구·스킬·설정이 새어 들어왔는가"를 잡는 용도다.
- 기준 5 검사가 환경 변수를 지우는 줄(`CLAUDE_CODE_OAUTH_TOKEN: undefined`)을 토큰 접근으로 잘못 잡아서, 지우는 용도의 줄만 예외로 하고 별도 검사로 확인한다.

## 6. 한계 (통과 판정에 영향 없음)

1. **잠금 위반이 실제로 일어났을 때의 중단 경로는 단위 시험만 했다.** 위반 판정 함수는 5가지 경우를 검사하지만, 잠금이 풀린 두뇌를 만들어 세션이 중단되는 전 과정은 시험하지 않았다. 일부러 잠금을 푸는 방법이 어댑터 옵션에 없기 때문이다.
2. **로그아웃은 빈 설정 폴더로 흉내 냈다.** 실제로 로그아웃하지 않았다(사용자의 로그인을 건드리지 않기 위해). 같은 `auth status` 명령이 쓰이므로 경로는 같다.
3. **1단계에는 자동 테스트가 없다.** 1단계는 조사와 수동 실행 확인이었다. 그 결과(내장 도구 차단, MCP 주입, 세션 재개)는 이번 3단계 테스트가 같은 내용을 자동으로 확인하므로 사실상 포함된다. 규칙 2(이후 단계에서 앞 단계 테스트 재실행)는 2단계 검증기(168개 통과)로 적용했다.
4. **LLM 시험이라 이론상 흔들릴 수 있다.** 같은 조건으로 3회 반복해 모두 통과했다. 실패가 간헐적으로 나오면 그 항목을 기록하고 원인을 따진다.
5. **쓰기 도구 시험은 Claude가 시도하지 않으면 통과한다.** 이번에는 시도하고 거부되는 것을 직접 확인했다(호출 1, 거부 1, 실행 0).
6. 이번 시험은 Haiku로만 했다. 상위 모델에서 도구 사용 방식이 달라질 수 있으나 잠금은 모델과 무관한 옵션이다.

## 7. 추가 반영 (4단계 전, 2026-12-21)

테스트는 29개에서 32개가 되었고 전부 통과한다.

- **추론 강도(effort)를 인터페이스에 추가했다.** `BrainRunOptions.effort`(low / medium / high / xhigh / max).
- **실제 실행된 모델을 이벤트에 담는다.** `init.model`은 별칭이 아니라 풀린 이름(예: `claude-haiku-5-5`), `result.models`는 그 실행에서 호출된 모델 목록이다.
- **시험 조합을 한 곳에서 정한다.** [test/profiles.ts](../packages/agent-core/test/profiles.ts)의 mechanic(Haiku, low), triage(Haiku, low), work(Sonnet, medium). 단계별 배정은 플랜 6.5절.
- **모든 AI 호출을 기록한다.** `test-results/runs.jsonl`에 시험 이름, 요청값, 실제값, 토큰, 추정 비용이 남는다.
- **새 테스트 3개**: mechanic과 work 조합이 요청대로 실행되는지, 실행 기록에 요청값과 실제값이 남는지.

한 번 실행의 기록

| 조합 | 요청 | 실제 모델 | 호출 수 | 토큰 합계 |
|---|---|---|---|---|
| mechanic | haiku, low | claude-haiku-5-5 | 9 | 22,558 |
| work | sonnet, medium | claude-sonnet-5-5 | 1 | 1,597 |

**한계**: Claude는 실제로 적용한 추론 강도를 알려 주지 않는다. SDK 타입에는 초기화 정보에 `effort` 필드가 있으나 이 실행 방식에서는 비어 있었다. 그래서 "요청값을 전달했고, 실행된 모델이 그 값을 지원한다고 Claude가 답했다(토큰을 쓰지 않는 조회)"까지만 확인한다. 추론 강도가 실제로 결과 품질을 바꾸는지는 8단계 이후 정확도 측정에서 드러난다.
