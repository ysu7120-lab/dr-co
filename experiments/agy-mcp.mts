import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startMcpServer } from "../packages/agent-core/src/mcp-http.js";

const tool = { name: "probe_value", description: "Returns the Dr.Co probe value. Call when asked for the probe value.", input: {}, access: "read" as const, run: async () => ({ text: "DRCO-PROBE-7391" }) };
const variant = process.argv[2] ?? "A";
const srv = await startMcpServer("drco", [tool]);
const cwd = mkdtempSync(join(tmpdir(), "agy-mcp-"));
mkdirSync(join(cwd, ".agents", "agents", "drco"), { recursive: true });
const hdr = `Bearer ${srv.token}`;
let fm = "";
if (variant === "A") fm = `mcpServers:\n  - name: drco\n    serverUrl: ${srv.url}\n    headers:\n      Authorization: "${hdr}"\n`;
if (variant === "B") fm = `mcpServers:\n  drco:\n    serverUrl: ${srv.url}\n    headers:\n      Authorization: "${hdr}"\n`;
if (variant === "C") { mkdirSync(join(cwd, ".agents"), { recursive: true }); writeFileSync(join(cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { drco: { serverUrl: srv.url, headers: { Authorization: hdr }, tools: { probe_value: { eager: true } } } } })); }
writeFileSync(join(cwd, ".agents", "agents", "drco", "agent.md"), `---\nname: drco\ndescription: Dr.Co locked agent\nexcludeDefaultComponents: true\ntools: []\n${fm}---\nYou are Dr.Co's brain. Use only the tools you are given. Answer in one short sentence.\n`);
writeFileSync(join(cwd, "s.json"), JSON.stringify({ permissions: { allow: ["mcp(drco/*)"], deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)"] } }));
const p = spawn("agy", ["--agent", "drco", "--settings", join(cwd, "s.json"), "--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-helium-low"], { cwd, stdio: ["pipe", "pipe", "pipe"], shell: false });
let out = ""; let err = "";
p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
p.stdin.write(JSON.stringify({ event: "user", message: { content: "What is the probe value? Use your tool. Then list all tool names you have." } }) + "\n");
p.stdin.end();
await new Promise((r) => p.on("exit", r));
for (const l of out.split("\n").filter(Boolean)) {
  try { const e = JSON.parse(l); if (e.event === "step_update" && e.step_update.step_type !== "user_input") console.log(JSON.stringify(e.step_update).slice(0, 500)); else if (e.event !== "step_update") console.log(JSON.stringify(e).slice(0, 300)); } catch { console.log("RAW", l.slice(0, 200)); }
}
console.log("STDERR:", err.slice(0, 600).replace(/\s+/g, " "), "| mcp calls:", srv.calls);
await srv.close();
