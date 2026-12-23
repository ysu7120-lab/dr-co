// 업데이트 위치에 올릴 파일 만들기.
// 사용: node make-feed.mjs <새 설치 파일.exe> <업데이트 폴더> [--previous <이전 설치 파일.exe>] [--notes "변경 내용"]
// 업데이트 폴더에 설치 파일과 latest.json 이 생긴다. 이 폴더를 공유 폴더나 웹 주소로 올리고, 각 PC 의 앱 "업데이트 위치"에 적는다.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const prevFile = opt("--previous");
const notes = opt("--notes");
const [installer, outDir] = args;
if (!installer || !outDir) { console.error("사용: node make-feed.mjs <새 설치 파일.exe> <업데이트 폴더> [--previous <이전 설치 파일.exe>] [--notes \"...\"]"); process.exit(2); }
const sha = (f) => createHash("sha512").update(readFileSync(f)).digest("hex");
const ver = (f) => /Setup-(\d+\.\d+\.\d+)\.exe$/.exec(basename(f))?.[1] ?? (() => { throw new Error(`파일 이름에서 버전을 읽지 못했다: ${f} (Dr.Co-Setup-x.y.z.exe 형식이어야 한다)`); })();
mkdirSync(outDir, { recursive: true });
const feed = { version: ver(installer), file: basename(installer), sha512: sha(installer), ...(notes ? { notes } : {}) };
copyFileSync(installer, join(outDir, feed.file));
if (prevFile) {
  copyFileSync(prevFile, join(outDir, basename(prevFile)));
  feed.previous = { version: ver(prevFile), file: basename(prevFile), sha512: sha(prevFile) };
}
writeFileSync(join(outDir, "latest.json"), JSON.stringify(feed, null, 1));
console.log(`latest.json 작성: ${feed.version}${feed.previous ? ` (이전 ${feed.previous.version} 포함)` : ""} → ${outDir}`);
