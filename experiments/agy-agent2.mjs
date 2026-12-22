import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
for (const [label, fm] of [["bogus", "tools:\n  - nonexistent_tool\n"], ["view_file", "tools:\n  - view_file\n"], ["mcp-names", "tools:\n  - call_mcp_tool\n  - list_resources\n"]]) {
  const cwd = mkdtempSync(join(tmpdir(), "agy-ag-"));
  mkdirSync(join(cwd, ".agents", "agents", "drco"), { recursive: true });
  writeFileSync(join(cwd, ".agents", "agents", "drco", "agent.md"), `---\nname: drco\ndescription: Dr.Co locked agent\n${fm}---\nYou are a locked-down agent. Answer briefly.\n`);
  const r = spawnSync("agy", ["-p", "Say ok", "--agent", "drco", "--output-format", "stream-json", "--model", "gemini-helium-low"], { cwd, encoding: "utf8", timeout: 120000 });
  const lines = (r.stdout ?? "").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const init = lines.find((e) => e.event === "init")?.init;
  console.log(`[${label}] ntools=${init?.tools?.length} tools=${(init?.tools ?? []).join(",")}\n  stderr=${(r.stderr ?? "").slice(0, 700).replace(/\s+/g, " ")}`);
}
