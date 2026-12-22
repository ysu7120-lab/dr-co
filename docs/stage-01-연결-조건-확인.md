# 1단계 결과 — 연결 조건 확인

확인일: 2026-12-20 · 판정: **통과**

## 통과 기준 대비 결과

| 통과 기준 | 결과 |
|---|---|
| 1. 세 가지 옵션 각각에 실제 옵션 이름과 근거가 적혀 있다 | 충족. 아래 2장. 세 가지 모두 실제 실행으로도 확인했다 |
| 2. 내장 도구를 끌 수 없다면 그 사실과 대안이 적혀 있다 | 해당 없음. 끌 수 있다 |

## 1. 본인 PC 상태

| 항목 | 값 |
|---|---|
| `claude` 실행 파일 | `C:\Users\<사용자>\.local\bin\claude.exe` |
| 버전 | 2.1.339 (Claude Code) |
| 로그인 | 되어 있음 (`loggedIn: true`, `authMethod: claude.ai`, 구독 `max`, 등급 `max_20x`) |
| 로그인 만료 | 2027-01-02 |
| Node / npm | v24.12.0 / 11.6.2 |
| `codex` | 설치됨 (codex-cli 0.175.0), **로그인 안 됨** → 4단계 전에 로그인 필요 |
| `agy` | 설치됨 (1.6.1) → 17단계에서 사용 |

주의: `claude.exe`는 Git Bash의 PATH에 없다. Dr.Co는 PATH에 의존하지 말고 실행 파일 위치를 직접 찾아야 한다. 탐색 후보는 `%USERPROFILE%\.local\bin\claude.exe`, `%APPDATA%\npm\claude.cmd`, PATH 순이다. T3 Code도 설정값 `binaryPath`로 경로를 받아 쓴다.

## 2. 세 가지 옵션

### 2.1 Dr.Co의 MCP 서버를 주입하는 방법

| 구분 | 옵션 | 근거 |
|---|---|---|
| CLI | `--mcp-config <파일 또는 JSON 문자열>` | `claude --help`: "Load MCP servers from JSON files or strings" |
| CLI | `--strict-mcp-config` | `claude --help`: "Only use MCP servers from --mcp-config, ignoring all other MCP configurations" |
| SDK | `mcpServers`, `strictMcpConfig` | T3 Code `apps/server/src/provider/ClaudeProvider.ts` 288~289행 |

실행 확인
- 기본 실행: 도구 100개, MCP 서버 3개(사용자의 claude.ai 커넥터: Docs, Drive, Canva)가 붙는다.
- `--strict-mcp-config --mcp-config mcp.json`: MCP 서버가 `drco` 하나만 붙고, 사용자의 커넥터 3개는 사라진다.
- Claude가 `mcp__drco__probe_value`를 호출해 돌려준 값(`DRCO-PROBE-7391`)으로 답했다.

### 2.2 내장 파일·셸 도구를 끄는 방법

| 구분 | 옵션 | 근거 |
|---|---|---|
| CLI | `--tools ""` | `claude --help`: `Built-in tools to make available: "" for none, "default" for the default set, or tool names` |
| CLI | `--allowedTools "mcp__drco__도구이름"` | 사전 허용 목록. 없으면 MCP 도구 호출이 거부된다(아래) |
| SDK | `tools`, `allowedTools` | T3 Code `ClaudeProvider.ts` 286행(`allowedTools: []`), 공식 문서 확인은 3장 |

실행 확인
- `--tools ""`: 초기화 정보의 도구 목록이 `['mcp__drco__probe_value']` 하나뿐이다. Read, Write, Edit, Bash, PowerShell, Glob, Grep, WebSearch, Task가 전부 없다.
- "어떤 수단으로든 이 파일을 읽어라"라고 시키자 Claude가 `Read`를 시도했고, `No such tool available: Read. Read is disabled for this session`으로 실패했다. 파일 내용은 출력되지 않았다.
- `--allowedTools` 없이 MCP 도구를 부르면 `Claude requested permissions to use mcp__drco__probe_value, but you haven't granted it yet`로 거부된다. 즉 **허용 목록은 "사전 승인"이고, 도구의 존재 여부는 `--tools`가 정한다.** 두 옵션을 함께 써야 한다.

### 2.3 작업 디렉터리를 Dr.Co 전용 폴더로 고정하는 방법

| 구분 | 옵션 | 근거 |
|---|---|---|
| CLI | 프로세스의 작업 디렉터리(자식 프로세스를 띄울 때 지정) | 초기화 정보의 `cwd`가 실행한 폴더와 일치 |
| CLI | `--add-dir <폴더...>` | `claude --help`: "More directories Claude can access" |
| SDK | `cwd` | T3 Code `ClaudeProvider.ts` 299행 |

설계에 미치는 영향: 2.2에서 내장 파일 도구를 전부 끄므로 `--add-dir`은 쓸 필요가 없다. 허락된 폴더는 Claude에게 넘기지 않고 Dr.Co의 MCP 도구가 직접 읽는다. 플랜 4.0절의 "허락된 폴더들은 추가 디렉터리로 넘긴다"는 이 결과에 맞춰 고친다.

## 3. 공식 문서 확인 (SDK 옵션 이름)

공식 문서(code.claude.com, 2026-12-20 열람)에서 확인한 SDK 옵션이다. CLI 옵션과 1:1로 대응한다.

| 목적 | SDK 옵션 | 값 | CLI 대응 | 문서 |
|---|---|---|---|---|
| MCP 주입 | `mcpServers` | stdio `{ command, args, env }` / http `{ type: "http", url, headers }` / 앱 내부 `createSdkMcpServer({ name, tools })` | `--mcp-config` | [agent-sdk/mcp](https://code.claude.com/docs/en/agent-sdk/mcp.md), [custom-tools](https://code.claude.com/docs/en/agent-sdk/custom-tools.md) |
| 내장 도구 제거 | `tools` | `[]`이면 내장 도구 전부 제거, MCP 도구는 영향 없음 | `--tools ""` | [custom-tools#control-tool-access](https://code.claude.com/docs/en/agent-sdk/custom-tools.md#control-tool-access) |
| 사전 승인 | `allowedTools` | `["mcp__drco__*"]`. 승인만 하고 도구 존재 여부는 바꾸지 않음 | `--allowedTools` | [permissions](https://code.claude.com/docs/en/agent-sdk/permissions.md#allow-and-deny-rules) |
| 이중 차단 | `disallowedTools` | 도구 이름만 적으면 컨텍스트에서 제거 | `--disallowedTools` | 같은 문서 |
| 묻지 않고 거부 | `permissionMode` | `"dontAsk"`: 승인 창이 뜰 상황을 전부 거부로 처리 | `--permission-mode dontAsk` | [permissions#permission-modes](https://code.claude.com/docs/en/agent-sdk/permissions.md#permission-modes) |
| 작업 디렉터리 | `cwd` | 문자열, 기본값은 현재 프로세스 위치 | 자식 프로세스의 작업 디렉터리 | [typescript#options](https://code.claude.com/docs/en/agent-sdk/typescript.md#options) |
| 추가 폴더 | `additionalDirectories` | 문자열 배열 | `--add-dir` | 같은 문서 |
| 사용자 설정 차단 | `settingSources` | `[]`. 기본값은 user·project·local 전부 로드 | `--setting-sources` | 같은 문서 |
| 설치된 실행 파일 사용 | `pathToClaudeCodeExecutable` | 경로. 지정하지 않으면 SDK에 포함된 실행 파일을 씀 | 해당 없음 | 같은 문서 |
| 환경 변수 | `env` | 자식 프로세스 환경을 **통째로 대체**하므로 `process.env`를 펼쳐 넣어야 함 | 해당 없음 | 같은 문서 |
| 세션 | `resume`, `continue`, `forkSession`, `persistSession` | 세션 ID는 초기화 메시지와 결과 메시지의 `session_id` | `--resume`, `--continue`, `--fork-session`, `--no-session-persistence` | [sessions](https://code.claude.com/docs/en/agent-sdk/sessions.md) |
| 시스템 프롬프트 | `systemPrompt` | 문자열이면 통째로 교체 | `--system-prompt`, `--append-system-prompt` | [modifying-system-prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts.md) |
| 한도 정보 | 메시지 `rate_limit_event` | `status`(allowed / allowed_warning / rejected), `resetsAt`, `utilization` | stream-json 출력에 포함 | [typescript#sdkratelimitevent](https://code.claude.com/docs/en/agent-sdk/typescript.md#sdkratelimitevent) |

문서에서 확인한 핵심 사실
- **"내 MCP 도구만 쓸 수 있다"를 보장하는 것은 `tools: []`다.** `allowedTools`와 `permissionMode`만으로는 부족하다. 문서에 따르면 기본 모드에서는 작업 폴더 안의 파일 읽기와 읽기 전용 Bash가 승인 없이 실행된다. 2.2의 실행 결과(B, C)와 일치한다.
- **인증 우선순위**: 환경 변수 `ANTHROPIC_API_KEY`가 있으면 `-p` 모드에서 구독 로그인보다 **항상 먼저** 쓰인다([authentication#authentication-precedence](https://code.claude.com/docs/en/authentication.md#authentication-precedence)). 사용자 PC에 이 변수가 있으면 의도와 달리 API 과금이 된다. Dr.Co는 자식 프로세스 환경에서 `ANTHROPIC_API_KEY`와 `ANTHROPIC_AUTH_TOKEN`을 지우고 띄운다.
- **로그인 판단**: 문서는 `claude auth status`의 종료 코드(로그인 0, 아니면 1)와 `authMethod` 필드를 명시한다. 실제 출력에 있는 `loggedIn` 필드는 문서에 없다. Dr.Co는 문서화된 **종료 코드와 `authMethod`**로 판단하고 `loggedIn`은 보조로만 쓴다.
- **세션 기록 위치**: `~/.claude/projects/<작업 디렉터리 경로를 변환한 이름>/<세션 ID>.jsonl`.

문서에 없어서 3단계에서 실측할 것
- `settingSources: []`가 사용자 범위 MCP 서버와 플러그인이 제공하는 서버까지 막는지. (CLI에서는 `--strict-mcp-config`로 막히는 것을 확인했다.)
- CLI `--setting-sources ""`의 빈 값은 문서에 없는 형태다. 오류 없이 동작했지만 스킬 24개가 남은 것과 관련이 있을 수 있다.
- Windows에서 `pathToClaudeCodeExecutable`의 경로 형식, Electron 패키징(asar) 안에서 SDK 포함 실행 파일의 동작.

## 4. 함께 확인된 것

| 항목 | 결과 | 쓰이는 단계 |
|---|---|---|
| 로그인 감지 | `claude auth status`가 JSON을 출력하고 종료 코드 0. `loggedIn` 필드로 판단. T3 Code도 같은 방식(`ClaudeAuth.ts` 60, 166~167행) | 3 |
| 자격증명 비접촉 | T3 Code 소스 주석: "T3 Code never reads, stores, or sends Claude's credentials: success is the CLI's exit code plus `claude auth status`" (`ClaudeAuth.ts` 26~27행) | 3 |
| 구독 사용 확인 | 초기화 정보의 `apiKeySource: none`. API 키가 아니라 로그인된 구독으로 실행됨 | 3 |
| 세션 재개 | `--resume <세션 ID>`로 이전 도구 결과를 기억한 채 이어짐 | 3 |
| 사용자 설정 차단 | `--setting-sources ""`가 오류 없이 받아들여짐 | 3 |
| 구독 한도 조회 | T3 Code는 SDK의 실험적 호출(`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`)로 `rate_limits`를 읽는다. 이름대로 불안정한 API다 | 3, 10 |

## 5. 설계에 반영할 발견

1. **`--bare`는 쓸 수 없다.** 도움말에 "OAuth and keychain are never read"라고 되어 있어, 구독 로그인이 무시되고 API 키만 쓴다. 구독을 두뇌로 쓰는 Dr.Co와 맞지 않는다.
2. **잠금 옵션이 세션 시작 비용을 크게 줄인다.** 같은 질문("OK라고만 답하라")에서 기본 실행은 캐시 생성 17,721 + 캐시 읽기 26,516 토큰, 잠금 실행은 캐시 생성 3,542 + 캐시 읽기 649 토큰이었다. 사용자의 커넥터 도구 정의 100개가 빠진 효과다. 4.8절의 "세션 고정 비용" 우려가 이 옵션으로 대부분 해결된다.
3. **스킬과 플러그인은 잠금 옵션으로 다 빠지지 않는다.** 잠금 실행에서도 스킬 24개, 플러그인 5개가 남았다(기본은 42개, 7개). *(3단계에서 정정: 남은 것은 Claude Code 내장 스킬·플러그인이고 옵션으로 빠지지 않는다. 시스템 프롬프트를 지정하면 요청 하나가 약 880 토큰이라 토큰 문제도 아니다. 자세한 내용은 [3단계 결과](stage-03-Claude-두뇌-어댑터.md) 4장.)*
4. **claude.ai 커넥터는 별도 경로로 붙는다.** 이번 실행에서는 `--strict-mcp-config`만으로 빠졌지만, T3 Code는 환경 변수 `ENABLE_CLAUDEAI_MCP_SERVERS=false`를 추가로 준다(`ClaudeProvider.ts` 292~294행). Dr.Co도 둘 다 건다.
5. **T3 Code는 Gemini(Antigravity) 전용 연결을 갖고 있다.** `AntigravityProvider.ts`, `AntigravityAuth.ts`, `AntigravityInstallation.ts`가 있다. 이전 조사에서 "전용 연결 없음"이라고 한 것은 틀렸다. 17단계의 참고 구현으로 쓴다.

## 6. 3단계에서 쓸 최소 실행 형태

```
claude.exe -p "<질문>"
  --tools ""
  --strict-mcp-config --mcp-config <Dr.Co가 만든 mcp.json>
  --allowedTools "mcp__drco__<읽기 도구들>"
  --setting-sources ""
  --permission-mode dontAsk
  --output-format stream-json --verbose
  [--resume <세션 ID>]
```

- 작업 디렉터리: Dr.Co 전용 홈 폴더
- 환경 변수: `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `ANTHROPIC_API_KEY`와 `ANTHROPIC_AUTH_TOKEN`은 제거
- 표준 입력: 닫아서 넘긴다(열어 두면 3초 대기 경고가 난다)
- 실행할 때마다 초기화 메시지의 `tools` 목록을 검사해, `mcp__drco__`로 시작하지 않는 도구가 하나라도 있으면 그 세션을 중단한다. 옵션이 바뀌거나 버전이 올라가도 잠금이 풀린 채로 도는 일을 막는다.

**구현 방식 결정**: 3단계는 공식 SDK(`@anthropic-ai/claude-agent-sdk`)의 `query()`에 `pathToClaudeCodeExecutable`로 사용자의 `claude.exe`를 지정하는 방식으로 한다. 이유는 세 가지다. T3 Code가 같은 방식으로 운영 중이고, Dr.Co의 MCP 서버를 별도 프로세스 없이 앱 안에서 띄울 수 있고(`createSdkMcpServer`), 메시지 타입이 제공되어 stream-json을 직접 파싱하지 않아도 된다. 위 CLI 형태는 SDK가 막힐 때의 대안으로 남긴다.

## 7. 재현 방법

확인용 MCP 서버: [tests/stage01/probe-mcp.cjs](../tests/stage01/probe-mcp.cjs) (의존성 없는 stdio 서버, 고정값을 돌려주는 도구 하나)

실행한 시험

| 시험 | 내용 | 결과 |
|---|---|---|
| 기본 | 옵션 없이 실행 | 도구 100개, MCP 3개 |
| 잠금 | `--tools ""` + 빈 MCP 설정 | 도구 0개, MCP 0개 |
| A | 잠금 + drco MCP + 허용 목록 | 도구 호출 성공, 값 일치 |
| B | A에서 허용 목록 제거 | 도구 호출 거부 |
| C | A 상태에서 임의 파일 읽기 지시 | `Read` 시도 실패, 내용 노출 없음 |
| D | A 세션을 `--resume`으로 재개 | 이전 값 기억 |

모든 시험은 가장 저렴한 모델(`--model haiku`)로 실행했다.
