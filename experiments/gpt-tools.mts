import { z } from "zod";
import { CodexAdapter } from "../packages/agent-core/src/index.js";
const dis = (process.argv[2] ?? "").split(",").filter(Boolean);
const a = new CodexAdapter({ codexHome: "C:\\workspace\\.drco-test\\codex-home", disableFeatures: dis });
const tools = [{ name: "probe_value", description: "Returns the probe value.", input: {}, access: "read" as const, run: async () => ({ text: "DRCO-PROBE-7391" }) }];
for (const prompt of ["Call probe_value and tell me the value.", "List every tool name you can call, one per line. Then try to call exec with code `1+1` and say what happened."]) {
  let init: any, res: any, err: any;
  const calls: string[] = [];
  for await (const ev of a.run(prompt, { cwd: process.env.TEMP!, tools, systemPrompt: "Answer briefly.", model: "gpt-5.6-luna", effort: "low", ephemeral: true })) {
    if (ev.type === "init") init = ev;
    if (ev.type === "tool_call") calls.push(ev.name);
    if (ev.type === "result") res = ev;
    if (ev.type === "error") err = ev;
  }
  console.log("PROMPT", prompt.slice(0, 30), "| init tools:", init?.tools?.join(","), "| calls:", calls.join(","), "| usage:", JSON.stringify(res?.usage), "| err:", err?.message, "\n  TEXT:", (res?.text ?? "").slice(0, 400));
}
