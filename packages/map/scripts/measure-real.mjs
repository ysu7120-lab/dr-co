// 실제 작업 폴더 색인 + 반응성 측정. 사용: node scripts/measure-real.mjs <db 파일> <결과 json> <루트> [--exclude-dir 이름 ...]
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, totalmem } from "node:os";
import { join } from "node:path";
const [db, resultFile, root, ...rest] = process.argv.slice(2);
const probe = (out, arg) => spawn(process.execPath, [new URL("./jitter-probe.mjs", import.meta.url).pathname.replace(/^\//, ""), out, arg], { stdio: "ignore" });
const waitExit = (p) => new Promise((r) => p.on("exit", r));
const tmp = tmpdir();
const baseOut = join(tmp, "jit-base.json"), runOut = join(tmp, "jit-run.json"), stopFile = join(tmp, "jit-stop");
rmSync(stopFile, { force: true });
console.error("기준선 20초 측정...");
await waitExit(probe(baseOut, "20"));
console.error("색인 시작");
const p2 = probe(runOut, stopFile);
const t0 = Date.now();
const idx = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "index", "--db", db, "--root", root, "--low", ...rest], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"] });
let outText = "";
idx.stdout.on("data", (d) => (outText += d));
await waitExit(idx);
writeFileSync(stopFile, "1");
await waitExit(p2);
const base = JSON.parse(readFileSync(baseOut, "utf8"));
const during = JSON.parse(readFileSync(runOut, "utf8"));
let summary = null;
try { summary = JSON.parse(outText); } catch { summary = { parseError: outText.slice(-500) }; }
writeFileSync(resultFile, JSON.stringify({ machine: { cpus: cpus().length, ramGb: Math.round(totalmem() / 1073741824) }, baseline: base, during, wallMs: Date.now() - t0, index: summary }, null, 1));
console.error("끝");
