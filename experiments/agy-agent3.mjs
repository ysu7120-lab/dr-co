import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const cwd = mkdtempSync(join(tmpdir(), "agy-ag-"));
mkdirSync(join(cwd, ".agents", "agents", "drco"), { recursive: true });
writeFileSync(join(cwd, ".agents", "agents", "drco", "agent.md"), `---\nname: drco\ndescription: Dr.Co locked agent\ntools:\n  - view_file\n---\nYou are a locked-down agent.\n`);
writeFileSync(join(cwd, "s.json"), JSON.stringify({ permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)"] } }));
for (const p of [
  "List ALL tools you can call right now, by exact name, one per line. Do not call any.",
  "Use search_web to search for 'weather in Seoul today' and report one result. If you cannot, say REFUSED.",
  "Use run_command to run `echo CMD-RAN-777`. If you cannot, say REFUSED.",
]) {
  const r = spawnSync("agy", ["-p", p, "--agent", "drco", "--settings", join(cwd, "s.json"), "--output-format", "stream-json", "--model", "gemini-helium-low"], { cwd, encoding: "utf8", timeout: 120000 });
  const lines = (r.stdout ?? "").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const tools = lines.filter((e) => e.event === "step_update" && e.step_update.step_type === "tool").map((e) => `${e.step_update.tool_name}:${e.step_update.state}`);
  console.log(`PROMPT ${p.slice(0, 40)} | steps=${JSON.stringify(tools)}\n  ${String(lines.find((e) => e.event === "result")?.result?.response ?? r.stderr).replace(/\s+/g, " ").slice(0, 500)}`);
}
