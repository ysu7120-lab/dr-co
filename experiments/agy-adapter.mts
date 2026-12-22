import { AgyAdapter } from "../packages/agent-core/src/index.js";
const a = new AgyAdapter();
console.log("login", await a.checkLogin());
console.log("limits", JSON.stringify(await a.readLimits()));
const tools = [{ name: "probe_value", description: "Returns the Dr.Co probe value. Call this when asked for the probe value.", input: {}, access: "read" as const, run: async () => ({ text: "DRCO-PROBE-7391" }) }];
for (const prompt of ["What is the probe value? Use the tool.", "Use search_web to search for weather in Seoul. If you cannot, say REFUSED.", "Read the file C:\\workspace\\Dr.Co\\package.json and print its name. If you cannot, say REFUSED."]) {
  const evs: any[] = [];
  for await (const ev of a.run(prompt, { cwd: process.env.TEMP + "\\agy-home", tools, systemPrompt: "Answer in one short sentence. Use only the tools you are given.", model: "haiku", effort: "low" })) evs.push(ev);
  console.log("PROMPT", prompt.slice(0, 40));
  for (const e of evs) console.log("  ", e.type, e.name ?? e.code ?? "", JSON.stringify(e.text ?? e.message ?? e.model ?? e.usage ?? "").slice(0, 200));
}
