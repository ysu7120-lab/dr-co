import type { LoginState } from "@drco/agent-core";

export interface Guidance {
  level: "ok" | "action";
  title: string;
  /** 사용자가 차례로 할 일 */
  steps: string[];
  /** 누르면 열 안내 주소(있으면) */
  link?: string;
}

/** Claude Code 연결 상태 → 무엇을 하면 되는지. 인증 파일은 읽지 않고 공식 CLI 의 상태 결과만 쓴다. */
export function loginGuidance(s: LoginState): Guidance {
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
