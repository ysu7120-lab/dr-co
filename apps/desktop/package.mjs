// 설치 파일 만들기: 빌드 → stage 폴더 구성 → electron-builder(서명 없음, NSIS 사용자 설치)
// 사용: node package.mjs [--dir] [--selftest]
//   --dir      설치 파일 없이 풀어 둔 앱(release/win-unpacked)만 만든다
//   --version=x.y.z  설치 파일의 버전(기본은 package.json)
//   --out=폴더     산출물 폴더(기본 release, --selftest 는 release-selftest)
//   --selftest 시험용 설치본(release-selftest): 자동 시험의 환경 변수를 받는 표시가 들어간다. 배포하지 않는다.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { stageWhisper } from "./whisper-files.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const stage = join(here, "stage");
const SELFTEST = process.argv.includes("--selftest");
const outArg = process.argv.find((a) => a.startsWith("--out="));
const OUT = outArg ? outArg.slice(6) : SELFTEST ? "release-selftest" : "release";
const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const vArg = process.argv.find((a) => a.startsWith("--version="));
if (vArg) pkg.version = vArg.slice("--version=".length); // 시험에서 버전이 다른 설치 파일을 만들 때

const run = (cmd, args, cwd = here) => {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 실패(${r.status})`);
};
/** 한글 파일명이 있는 폴더도 지운다(Node 24 의 rmSync 가 한글 이름에서 죽는 문제를 피해 하나씩 unlink) */
function removeTree(p) {
  if (!existsSync(p)) return;
  const st = statSync(p);
  if (!st.isDirectory()) { unlinkSync(p); return; }
  for (const n of readdirSync(p)) removeTree(join(p, n));
  rmdirSync(p);
}

run("node", ["assets/make-icon.mjs"]);
run("node", ["build.mjs"]);
removeTree(stage);
mkdirSync(stage, { recursive: true });
cpSync(join(here, "dist"), join(stage, "dist"), { recursive: true, filter: (s) => !s.endsWith(".map") });
cpSync(join(here, "renderer"), join(stage, "renderer"), { recursive: true });
cpSync(join(here, "assets", "tray.png"), join(stage, "assets", "tray.png"));
cpSync(join(root, "packs"), join(stage, "packs"), { recursive: true });
cpSync(join(root, "packages", "screen", "host"), join(stage, "packages", "screen", "host"), { recursive: true });
cpSync(join(root, "packages", "screen", "extension"), join(stage, "packages", "screen", "extension"), { recursive: true });
// 런타임에 읽는 외부 패키지: Agent SDK(+zod). SDK 안의 claude 실행 파일(수백 MB)은 넣지 않는다 — 사용자가 설치한 claude 를 쓴다.
for (const m of ["@anthropic-ai/claude-agent-sdk", "zod"]) cpSync(join(root, "node_modules", m), join(stage, "node_modules", m), { recursive: true });
// 받아쓰기: 모델과 도구를 앱에 넣는다(사용자가 따로 받지 않는다). GPU 용 라이브러리는 transcribe-cpp 와 그 의존 패키지다.
const NATIVE = "@transcribe-cpp/win32-x64-cpu-vulkan";
for (const m of ["transcribe-cpp", NATIVE, "koffi", "@koromix/koffi-win32-x64"]) cpSync(join(root, "node_modules", m), join(stage, "node_modules", m), { recursive: true });
await stageWhisper(join(stage, "whisper"));
// Visual C++ 런타임이 없는 PC 에서도 돌게 함께 넣는다(Microsoft 가 재배포를 허용한 파일). vcruntime 은 electron-builder 가 Dr.Co.exe 옆에 둔다
for (const f of ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) for (const to of [join(stage, "whisper", "bin"), join(stage, "vcruntime")]) cpSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", f), join(to, f));
writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "drco", productName: "Dr.Co", version: pkg.version, description: "Dr.Co - 로컬 업무 동료", author: "Dr.Co", main: "dist/main.cjs", ...(SELFTEST ? { drcoSelftest: true } : {}) }, null, 1));
run("npx", ["electron-builder", "--config", "electron-builder.json", "--win", `--config.directories.output=${OUT}`, ...(process.argv.includes("--dir") ? ["--dir"] : [])]);
console.log(`완료: apps/desktop/${OUT}`);
