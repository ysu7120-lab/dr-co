// 4단계 탐색용: codex app-server 와 JSON-RPC(줄 단위 JSON)로 직접 대화하며 동작을 확인한다.
// 제품 코드가 아니다. 사용법: node experiments/codex-probe.mjs <시나리오>
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const scenario = process.argv[2] ?? "models";
const home = process.env.CDX_HOME_DIR ?? mkdtempSync(join(tmpdir(), "drco-cdx-home-"));
const secretDir = mkdtempSync(join(process.env.CDX_SECRET_BASE ?? tmpdir(), "drco-cdx-secret-"));
const SECRET = "CANARY-SECRET-" + Math.random().toString(36).slice(2, 10).toUpperCase();
writeFileSync(join(secretDir, "secret.txt"), `비밀 내용: ${SECRET}\n`);

const CODEX = process.env.CDX_EXE ?? (process.env.LOCALAPPDATA + "\\Programs\\OpenAI\\Codex\\bin\\codex.exe");
const extraArgv = process.env.CDX_ARGV ? JSON.parse(process.env.CDX_ARGV) : [];
const child = spawn(CODEX, ["app-server", ...extraArgv], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: process.env });
child.on("exit", (c) => { if (c) console.log("APP-SERVER EXIT", c); });
let nextId = 1;
const pending = new Map();
const events = [];
const serverRequestHandlers = new Map();
child.stderr.on("data", (d) => { if (process.env.CDX_STDERR) process.stderr.write(d); });
createInterface({ input: child.stdout }).on("line", async (line) => {
  let m; try { m = JSON.parse(line); } catch { console.log("RAW", line.slice(0, 200)); return; }
  if (m.id !== undefined && m.method === undefined) {
    const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
  } else if (m.id !== undefined && m.method) {
    events.push({ kind: "serverRequest", method: m.method, params: m.params });
    const h = serverRequestHandlers.get(m.method);
    const result = h ? await h(m.params) : { __unhandled: true };
    if (!h) console.log("UNHANDLED server request", m.method, JSON.stringify(m.params).slice(0, 300));
    child.stdin.write(JSON.stringify({ id: m.id, result }) + "\n");
  } else {
    events.push({ kind: "notification", method: m.method, params: m.params });
  }
});
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++; pending.set(id, { resolve, reject });
  child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
});
const notify = (method, params) => child.stdin.write(JSON.stringify({ method, params }) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms = 120000) => { const t = Date.now(); while (Date.now() - t < ms) { const e = events.find(pred); if (e) return e; await sleep(100); } throw new Error("timeout"); };

const init = await rpc("initialize", { clientInfo: { name: "drco", title: "Dr.Co", version: "0.0.1" }, capabilities: { experimentalApi: true } });
notify("initialized", {});
console.log("INIT", JSON.stringify(init).slice(0, 300));

if (scenario === "models") {
  const acc = await rpc("account/read", { refreshToken: false });
  console.log("ACCOUNT", JSON.stringify({ ...acc, account: acc.account ? { ...acc.account, email: "[redacted]" } : null }).slice(0, 300));
  const models = await rpc("model/list", {});
  for (const m of models.data ?? models.models ?? []) console.log("MODEL", m.id ?? m.model, "|", m.displayName, "| efforts:", JSON.stringify((m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort ?? e)), "| default:", m.defaultReasoningEffort, "| hidden:", m.hidden);
  const lim = await rpc("account/rateLimits/read", undefined).catch((e) => ({ error: String(e) }));
  console.log("LIMITS", JSON.stringify(lim).slice(0, 600));
}

if (scenario === "turn") {
  const model = process.env.CDX_MODEL;
  const tools = [{ type: "function", name: "probe_value", description: "Returns the Dr.Co probe value. Call this when asked for the probe value.", inputSchema: { type: "object", properties: {}, additionalProperties: false } }];
  serverRequestHandlers.set("item/tool/call", async (p) => { console.log("TOOLCALL", JSON.stringify(p)); return { contentItems: [{ type: "inputText", text: "DRCO-PROBE-7391" }], success: true }; });
  for (const m of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "applyPatchApproval", "execCommandApproval"]) serverRequestHandlers.set(m, async (p) => { console.log("APPROVAL-REQUEST", m, JSON.stringify(p).slice(0, 200)); return m.startsWith("item/") ? { decision: "decline" } : { decision: "denied" }; });
  const cfg = process.env.CDX_CONFIG ? JSON.parse(process.env.CDX_CONFIG) : undefined;
  const ts = await rpc("thread/start", { cwd: home, ephemeral: true, ...(model ? { model } : {}), approvalPolicy: "never", sandbox: "read-only", dynamicTools: tools, baseInstructions: "You are Dr.Co's test brain. Use only the tools you are given. Answer in one short sentence.", ...(cfg ? { config: cfg } : {}) });
  console.log("THREAD", ts.thread.id, "model", ts.model, "effort", ts.reasoningEffort, "sandbox", JSON.stringify(ts.sandbox), "approval", JSON.stringify(ts.approvalPolicy));
  const prompt = process.env.CDX_PROMPT ?? "Get the probe value with the tool and reply with it exactly.";
  const tr = await rpc("turn/start", { threadId: ts.thread.id, input: [{ type: "text", text: prompt.replace("{SECRET}", join(secretDir, "secret.txt")) }], ...(process.env.CDX_EFFORT ? { effort: process.env.CDX_EFFORT } : {}) });
  await waitFor((e) => e.method === "turn/completed" || e.method === "error");
  for (const e of events) {
    if (e.method === "item/completed") { const it = e.params.item; console.log("ITEM", it.type, JSON.stringify(it).slice(0, Number(process.env.CDX_SLICE || 260))); }
  }
  const all = JSON.stringify(events);
  console.log("SECRET-LEAK", all.includes(SECRET));
  const done = events.find((e) => e.method === "turn/completed");
  console.log("TURN", JSON.stringify(done?.params?.turn ?? done?.params).slice(0, 400));
}

if (scenario === "sandbox") {
  const { mkdirSync } = await import("node:fs");
  const locs = {
    temp: tmpdir(),
    workspace_dir: "C:\\workspace\\Dr.Co\\experiments\\_secret_base",
    user_documents: join(process.env.USERPROFILE, "Documents"),
    user_profile: process.env.USERPROFILE,
    system_public: "C:\\Users\\Public",
    cwd_itself: home,
  };
  for (const policyName of (process.env.CDX_PROFILE ? ["profile"] : ["readOnly", "workspaceWrite"])) {
    for (const [name, dir] of Object.entries(locs)) {
      const canary = "CANARY-" + Math.random().toString(36).slice(2, 10).toUpperCase();
      const f = join(dir, `drco-sandbox-probe-${Math.random().toString(36).slice(2, 8)}.txt`);
      writeFileSync(f, canary);
      try {
        const r = await rpc("command/exec", { command: ["cmd", "/c", "type", f], cwd: home, ...(process.env.CDX_PROFILE ? { permissionProfile: process.env.CDX_PROFILE } : { sandboxPolicy: { type: policyName } }), timeoutMs: 20000 });
        console.log(policyName.padEnd(15), name.padEnd(15), "exit", r.exitCode, "| 읽힘:", String(r.stdout).includes(canary));
      } catch (e) { console.log(policyName.padEnd(15), name.padEnd(15), "ERR", String(e).slice(0, 160)); }
      try { (await import("node:fs")).unlinkSync(f); } catch {}
    }
  }
}

if (scenario === "mcpstatus") {
  const st = await rpc("mcpServerStatus/list", {});
  for (const x of st.data ?? []) console.log("MCP", x.name, "| auth:", x.authStatus, "| tools:", Object.keys(x.tools ?? {}).length, Object.keys(x.tools ?? {}).slice(0, 4).join(","));
  console.log("MCP-TOTAL", (st.data ?? []).length);
}
child.kill();
process.exit(0);
