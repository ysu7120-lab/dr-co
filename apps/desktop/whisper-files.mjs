// 앱에 함께 넣는 받아쓰기 파일(약 583MB)을 확인하고 옮긴다. 저장소에는 넣지 않고 tests/.whisper 에 둔다.
// 개발 PC 에서 처음 한 번: node whisper-files.mjs --download
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, linkSync, copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WHISPER_FILES } from "../../packages/meeting/src/assets.ts";

const SRC = fileURLToPath(new URL("../../tests/.whisper/", import.meta.url));
const sha = async (f) => { const h = createHash("sha256"); await pipeline(createReadStream(f), h); return h.digest("hex"); };

async function verify() {
  for (const f of Object.values(WHISPER_FILES)) {
    const p = join(SRC, f.name);
    if (!existsSync(p)) throw new Error(`${p} 이 없다. 먼저 node whisper-files.mjs --download 를 실행한다`);
    if ((await sha(p)) !== f.sha256) throw new Error(`${p} 의 해시가 맞지 않는다`);
  }
}
function unpack(to) {
  mkdirSync(to, { recursive: true });
  const r = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", join(SRC, WHISPER_FILES.tool.name), "-C", to, "--strip-components=1", "Release/whisper-cli.exe", "Release/whisper.dll", "Release/ggml*.dll"], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("받아쓰기 도구의 압축을 풀지 못했다");
}

/** 해시를 확인한 파일만 to 폴더에 넣는다 */
export async function stageWhisper(to) {
  await verify();
  unpack(join(to, "bin"));
  for (const f of [WHISPER_FILES.model, WHISPER_FILES.vad]) {
    try { linkSync(join(SRC, f.name), join(to, f.name)); } catch { copyFileSync(join(SRC, f.name), join(to, f.name)); } // 큰 파일은 복사하지 않고 잇는다
  }
  writeFileSync(join(to, "LICENSES.txt"), `받아쓰기 구성 요소(모두 MIT License)\n\nwhisper.cpp - Copyright (c) 2023-2026 The ggml authors\nOpenAI Whisper 모델 - Copyright (c) 2022 OpenAI\nSilero VAD - Copyright (c) 2020-present Silero Team\n\n${MIT}`);
  return readdirSync(to);
}
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`;

if (process.argv.includes("--download")) {
  mkdirSync(SRC, { recursive: true });
  for (const f of Object.values(WHISPER_FILES)) {
    const p = join(SRC, f.name);
    if (existsSync(p) && (await sha(p)) === f.sha256) continue;
    console.log(`받는 중: ${f.name} (${Math.round(f.bytes / 1e6)}MB)`);
    const r = await fetch(f.url);
    if (!r.ok || !r.body) throw new Error(`${f.name} 을 받지 못했다(${r.status})`);
    await pipeline(Readable.fromWeb(r.body), createWriteStream(`${p}.part`));
    if ((await sha(`${p}.part`)) !== f.sha256) { unlinkSync(`${p}.part`); throw new Error(`${f.name} 의 해시가 맞지 않는다`); }
    renameSync(`${p}.part`, p);
  }
  if (!existsSync(join(SRC, "bin", "whisper-cli.exe"))) unpack(join(SRC, "bin"));
  console.log("준비됨: tests/.whisper");
}
