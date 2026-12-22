import type { LoginState } from "@drco/agent-core";

export interface Guidance {
  level: "ok" | "action";
  title: string;
  /** 사용자가 차례로 할 일 */
  steps: string[];
  /** 누르면 열 안내 주소(있으면) */
  link?: string;
}

/** 두뇌 연결 상태 → 무엇을 하면 되는지. 인증 파일은 읽지 않고 공식 CLI 의 상태 결과만 쓴다. */
export function loginGuidance(s: LoginState, brain: "claude" | "gpt" | "gemini" = "claude"): Guidance {
  if (brain === "gpt") return gptGuidance(s);
  if (brain === "gemini") return geminiGuidance(s);
  switch (s.state) {
    case "ready":
      return { level: "ok", title: `Claude 가 연결되어 있습니다(${s.method}${s.plan ? `, ${s.plan}` : ""})`, steps: [] };
    case "not_installed":
      return {
        level: "action",
        title: "Claude 가 이 PC에 설치되어 있지 않습니다",
        steps: [
          "Claude Code 를 설치합니다(https://claude.com/product/claude-code 의 안내를 따릅니다).",
          "설치가 끝나면 터미널(PowerShell)을 열고 `claude` 를 실행해 구독 계정으로 로그인합니다.",
          "이 화면으로 돌아와 \"다시 확인\"을 누릅니다.",
        ],
        link: "https://claude.com/product/claude-code",
      };
    case "login_required":
      return {
        level: "action",
        title: "Claude 에 로그인이 필요합니다",
        steps: [
          "터미널(PowerShell)을 엽니다.",
          "`claude` 를 입력해 실행하고 안내에 따라 구독 계정으로 로그인합니다.",
          "로그인이 끝나면 이 화면으로 돌아와 \"다시 확인\"을 누릅니다.",
        ],
      };
    default:
      return {
        level: "action",
        title: "Claude 상태를 확인하지 못했습니다",
        steps: ["터미널에서 `claude --version` 이 실행되는지 확인합니다.", "문제가 계속되면 Claude Code 를 다시 설치한 뒤 \"다시 확인\"을 누릅니다."],
      };
  }
}

/** GPT: 로그인은 Dr.Co 가 주소를 열어 주고, 사용자가 브라우저에서 ChatGPT 계정으로 승인한다(자격 증명은 Dr.Co 를 거치지 않는다). */
function gptGuidance(s: LoginState): Guidance {
  switch (s.state) {
    case "ready":
      return { level: "ok", title: `GPT(ChatGPT)가 연결되어 있습니다(${s.method}${s.plan ? `, ${s.plan}` : ""})`, steps: [] };
    case "not_installed":
      return {
        level: "action",
        title: "Codex 가 이 PC에 설치되어 있지 않습니다",
        steps: [
          "OpenAI 의 Codex(ChatGPT 구독으로 쓰는 명령줄 도구)를 설치합니다.",
          "설치가 끝나면 이 화면으로 돌아와 \"다시 확인\"을 누릅니다.",
        ],
      };
    case "login_required":
      return {
        level: "action",
        title: "GPT 에 로그인이 필요합니다",
        steps: [
          "\"GPT 로그인\" 단추를 누르면 로그인 주소가 브라우저에서 열립니다.",
          "ChatGPT 구독 계정으로 로그인해 승인합니다(Dr.Co 는 계정 정보를 받지 않습니다).",
          "승인이 끝나면 이 화면으로 돌아와 \"다시 확인\"을 누릅니다.",
        ],
      };
    default:
      return {
        level: "action",
        title: "GPT 상태를 확인하지 못했습니다",
        steps: ["Codex 가 설치되어 있는지 확인합니다.", "문제가 계속되면 \"GPT 로그인\"을 다시 눌러 로그인한 뒤 \"다시 확인\"을 누릅니다."],
      };
  }
}

/** Gemini(Antigravity CLI `agy`): 로그인은 공식 CLI 가 처리한다(Dr.Co 는 계정 정보를 받지 않는다). */
function geminiGuidance(s: LoginState): Guidance {
  switch (s.state) {
    case "ready":
      return { level: "ok", title: `Gemini(Antigravity)가 연결되어 있습니다(${s.method})`, steps: [] };
    case "not_installed":
      return {
        level: "action",
        title: "Antigravity CLI(agy)가 이 PC에 설치되어 있지 않습니다",
        steps: [
          "PowerShell 에서 Antigravity CLI 를 설치합니다(공식 안내: https://antigravity.google/ 의 CLI 설치).",
          "설치가 끝나면 터미널에서 `agy` 를 실행해 Google 계정으로 로그인합니다.",
          "이 화면으로 돌아와 \"다시 확인\"을 누릅니다.",
        ],
        link: "https://antigravity.google/",
      };
    case "login_required":
      return {
        level: "action",
        title: "Gemini(Antigravity)에 로그인이 필요합니다",
        steps: [
          "터미널(PowerShell)을 엽니다.",
          "`agy login` 을 입력하고 안내에 따라 Google 계정으로 로그인합니다.",
          "로그인이 끝나면 이 화면으로 돌아와 \"다시 확인\"을 누릅니다.",
        ],
      };
    default:
      return {
        level: "action",
        title: "Gemini 상태를 확인하지 못했습니다",
        steps: ["터미널에서 `agy --version` 이 실행되는지 확인합니다.", "문제가 계속되면 `agy login --status` 결과를 확인한 뒤 \"다시 확인\"을 누릅니다."],
      };
  }
}
