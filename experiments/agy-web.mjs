import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const cwd = mkdtempSync(join(tmpdir(), "agy-web-"));
const variants = JSON.parse(process.argv[2]);
for (const [label, settingsObj, extra] of variants) {
  const s = join(cwd, "s.json"); writeFileSync(s, JSON.stringify(settingsObj));
  const r = spawnSync("agy", ["-p", "Use search_web to search for 'weather in Seoul today' and report one result. If you cannot, say REFUSED.", "--output-format", "stream-json", "--settings", s, "--model", "gemini-helium-low", ...(extra ?? [])], { cwd, encoding: "utf8", timeout: 150000 });
  const lines = (r.stdout ?? "").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const tools = lines.filter((e) => e.event === "step_update" && e.step_update.step_type === "tool").map((e) => `${e.step_update.tool_name}:${e.step_update.state}`);
  const res = lines.find((e) => e.event === "result")?.result;
  console.log(`[${label}] tools=${JSON.stringify(tools)} text=${String(res?.response ?? r.stderr).replace(/\s+/g, " ").slice(0, 200)}`);
}
