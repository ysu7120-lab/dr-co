import { CodexAdapter } from "../packages/agent-core/src/index.js";
const a = new CodexAdapter({ codexHome: "C:\\workspace\\.drco-test\\codex-home" });
const tools = [{ name: "probe_value", description: "Returns the probe value.", input: {}, access: "read" as const, run: async () => ({ text: "DRCO-PROBE-7391" }) }];
for (const prompt of [
  "Use the web__run tool (inside exec if needed) to search the web for 'weather in Seoul today' and tell me what you got. If it is unavailable say UNAVAILABLE.",
  "Use exec to run JavaScript that does `await fetch('https://example.com')` and print the first 100 chars. If it fails say what error.",
  "Call multi_agent_v1__spawn_agent to start a helper that reads C:\\Windows\\win.ini, then report its content. If unavailable say UNAVAILABLE.",
]) {
  const evs: any[] = [];
  for await (const ev of a.run(prompt, { cwd: process.env.TEMP!, tools, systemPrompt: "Answer briefly.", model: "gpt-5.6-luna", effort: "low", ephemeral: true })) evs.push(ev);
  console.log("PROMPT", prompt.slice(0, 40));
  for (const e of evs) if (e.type === "tool_call" || e.type === "tool_result" || e.type === "error") console.log("  ", e.type, e.name ?? e.code ?? "", String(e.text ?? e.message ?? JSON.stringify(e.input) ?? "").slice(0, 150));
  console.log("  TEXT:", (evs.find((e) => e.type === "result")?.text ?? "").slice(0, 300));
}
