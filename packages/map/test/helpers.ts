import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync, strToU8 } from "fflate";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const ANSWER_KEY = join(REPO_ROOT, "tests", "fixtures", "answer_key.json");

/** 시험용 임시 폴더. 저장소 안(`tests/.map-tmp/`)에 만든다. */
export function tempRoot(): string {
  const parent = join(REPO_ROOT, "tests", ".map-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "m-")));
}

export function put(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export const OLE_HEADER = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0]);

/** 시험용 한글(HWPX) 문서. 실제 한글 프로그램이 만든 파일이 아니라 구조를 흉내 낸 것이다. */
export function makeHwpx(paragraphs: string[]): Uint8Array {
  const body = paragraphs.map((p) => `<hp:p><hp:run><hp:t>${p}</hp:t></hp:run></hp:p>`).join("");
  return zipSync({
    mimetype: strToU8("application/hwp+zip"),
    "Contents/section0.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?><hs:sec xmlns:hs="x" xmlns:hp="y">${body}</hs:sec>`),
    "Preview/PrvText.txt": strToU8(paragraphs.join("\n")),
  });
}
