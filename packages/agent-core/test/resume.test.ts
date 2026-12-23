import { describe, expect, it, vi } from "vitest";

const seen: (string | undefined)[] = [];
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  createSdkMcpServer: () => ({}),
  tool: () => ({}),
  query: ({ options }: { options: { resume?: string } }) => { seen.push(options.resume); return (async function* () {})(); },
}));
const { ClaudeAdapter, claudeSession } = await import("../src/claude-adapter.js");

/** 이전 버전(두뇌 선택이 있던 때)에 저장된 대화 세션을 잇는 규칙 */
describe("저장된 대화 세션 잇기", () => {
  it('"claude:" 가 붙은 세션과 이름 없는 세션은 이어 가고, gpt·gemini 세션은 새로 시작한다', async () => {
    const adapter = new ClaudeAdapter("claude.exe");
    adapter.checkLogin = async () => ({ state: "ready", method: "claude.ai" });
    for (const resume of ["claude:1111-aaaa", "2222-bbbb", "gpt:3333-cccc", "gemini:4444-dddd", undefined]) {
      for await (const ev of adapter.run("x", { cwd: ".", tools: [], systemPrompt: "", resume })) void ev;
    }
    expect(seen).toEqual(["1111-aaaa", "2222-bbbb", undefined, undefined, undefined]);
    expect(claudeSession("claude:")).toBeUndefined();
  });
});
