import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_ORIGIN, NATIVE_HOST_NAME } from "./extension-id.js";

const reg = (args: string[]) => execFileSync("reg.exe", args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

export interface NativeHostPaths {
  manifest: string;
  bat: string;
}

/**
 * 브라우저가 확장의 요청을 받을 네이티브 호스트를 등록한다(현재 사용자 범위, 관리자 권한 불필요).
 *  - 호스트 실행 파일(.bat)은 앱의 실행 파일을 Node 처럼 써서 host.cjs 를 돈다.
 *  - 매니페스트의 allowed_origins 에 우리 확장 하나만 넣는다. 다른 확장·웹 페이지는 이 호스트를 부를 수 없다(브라우저가 거른다).
 * `regRoot` 는 시험에서 다른 위치로 바꾸는 값이다.
 */
export function registerNativeHost(o: { dir: string; hostScript: string; nodeExe: string; bridgeFile: string; regRoot?: string }): NativeHostPaths {
  mkdirSync(o.dir, { recursive: true });
  const bat = join(o.dir, "drco-host.bat");
  // 경로는 배치 파일에 변수로 풀어 쓰지 않는다: 접속 정보 파일 위치는 옆의 설정 파일로 넘기고(%~dp0 = 이 배치 파일의 폴더),
  // 실행 파일·스크립트 경로는 따옴표로 감싸고 % 를 %% 로 바꾼다. 한글 경로를 위해 UTF-8 코드 페이지로 읽게 한다.
  for (const p of [o.nodeExe, o.hostScript]) if (/["\r\n]/.test(p)) throw new Error("경로에 쓸 수 없는 문자가 있다");
  const q = (p: string) => `"${p.replace(/%/g, "%%")}"`;
  writeFileSync(join(o.dir, "host-config.json"), JSON.stringify({ bridgeFile: o.bridgeFile }));
  writeFileSync(bat, `@echo off\r\nchcp 65001 >nul\r\nset ELECTRON_RUN_AS_NODE=1\r\n${q(o.nodeExe)} ${q(o.hostScript)} --config "%~dp0host-config.json" %*\r\n`);
  const manifest = join(o.dir, `${NATIVE_HOST_NAME}.json`);
  writeFileSync(manifest, JSON.stringify({ name: NATIVE_HOST_NAME, description: "Dr.Co 화면 컨텍스트 전달", path: bat, type: "stdio", allowed_origins: [EXTENSION_ORIGIN] }, null, 2));
  const root = o.regRoot ?? "HKCU\\Software";
  for (const key of [`${root}\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`, `${root}\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`]) {
    reg(["add", key, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"]);
  }
  return { manifest, bat };
}

export function unregisterNativeHost(regRoot = "HKCU\\Software"): void {
  for (const key of [`${regRoot}\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`, `${regRoot}\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`]) {
    try { reg(["delete", key, "/f"]); } catch { /* 없다 */ }
  }
}

export function nativeHostRegistered(regRoot = "HKCU\\Software"): { chrome: string | null; edge: string | null } {
  const q = (k: string) => { try { return /REG_SZ\s+(.+)/.exec(reg(["query", k, "/ve"]))?.[1]?.trim() ?? null; } catch { return null; } };
  return { chrome: q(`${regRoot}\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`), edge: q(`${regRoot}\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`) };
}

/**
 * 탐색기 폴더 우클릭 메뉴 "Dr.Co 에게 묻기"를 등록한다(현재 사용자 범위). 눌리면 앱을 `--ask "<폴더>"` 로 부른다.
 * 폴더를 우클릭했을 때(`%1`)와 폴더 안 빈 곳을 우클릭했을 때(`%V`) 둘 다 만든다.
 */
export function registerExplorerMenu(o: { command: string; regRoot?: string }): void {
  const root = o.regRoot ?? "HKCU\\Software\\Classes";
  for (const [base, arg] of [["Directory\\shell", "%1"], ["Directory\\Background\\shell", "%V"]] as const) {
    const key = `${root}\\${base}\\DrCo`;
    reg(["add", key, "/ve", "/t", "REG_SZ", "/d", "Dr.Co 에게 묻기", "/f"]);
    reg(["add", `${key}\\command`, "/ve", "/t", "REG_SZ", "/d", `${o.command} --ask "${arg}"`, "/f"]);
  }
}

export function unregisterExplorerMenu(regRoot = "HKCU\\Software\\Classes"): void {
  for (const base of ["Directory\\shell", "Directory\\Background\\shell"]) {
    try { reg(["delete", `${regRoot}\\${base}\\DrCo`, "/f"]); } catch { /* 없다 */ }
  }
}

export function explorerMenuCommand(regRoot = "HKCU\\Software\\Classes"): string | null {
  try { return /REG_SZ\s+(.+)/.exec(reg(["query", `${regRoot}\\Directory\\shell\\DrCo\\command`, "/ve"]))?.[1]?.trim() ?? null; } catch { return null; }
}

/** 명령줄에서 `--ask <폴더>` 를 꺼낸다 */
export function askArgFromArgv(argv: string[]): string | null {
  const i = argv.indexOf("--ask");
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v && v.length < 1024 && !v.includes("\0") ? v : null;
}
