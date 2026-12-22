import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EXTENSION_ORIGIN, askArgFromArgv, explorerMenuCommand, nativeHostRegistered, registerExplorerMenu, registerNativeHost, unregisterExplorerMenu, unregisterNativeHost } from "../src/index.js";
import { REPO, tempDir } from "./helpers.js";

const ROOT = `HKCU\\Software\\DrCoTest${Date.now()}`;
afterAll(() => { try { execFileSync("reg.exe", ["delete", ROOT, "/f"], { stdio: "ignore" }); } catch { /* 없다 */ } });

describe("등록 코드 (시험용 레지스트리 위치에 쓴다)", () => {
  it("네이티브 호스트: 매니페스트는 우리 확장 출처 하나만 허용하고, Chrome·Edge 키에 등록된다", () => {
    const dir = tempDir();
    const p = registerNativeHost({ dir, hostScript: join(REPO, "packages", "screen", "host", "host.cjs"), nodeExe: process.execPath, bridgeFile: join(dir, "bridge.json"), regRoot: ROOT });
    const m = JSON.parse(readFileSync(p.manifest, "utf8"));
    expect(m.name).toBe("com.drco.bridge");
    expect(m.type).toBe("stdio");
    expect(m.allowed_origins).toEqual([EXTENSION_ORIGIN]);
    expect(m.path).toBe(p.bat);
    expect(existsSync(p.bat)).toBe(true);
    const bat = readFileSync(p.bat, "utf8");
    expect(bat).toContain("ELECTRON_RUN_AS_NODE=1");
    expect(bat).toContain("chcp 65001");
    expect(bat).toContain('--config "%~dp0host-config.json"');
    expect(bat).not.toContain("bridge.json"); // 접속 정보 파일 경로는 배치 파일에 풀어 쓰지 않는다
    expect(JSON.parse(readFileSync(join(dir, "host-config.json"), "utf8"))).toEqual({ bridgeFile: join(dir, "bridge.json") });
    const r = nativeHostRegistered(ROOT);
    expect(r.chrome).toBe(p.manifest);
    expect(r.edge).toBe(p.manifest);
    unregisterNativeHost(ROOT);
    expect(nativeHostRegistered(ROOT)).toEqual({ chrome: null, edge: null });
  });

  it("탐색기 우클릭 메뉴: 폴더와 폴더 안 빈 곳 둘 다, 명령은 --ask 로 폴더를 넘긴다", () => {
    registerExplorerMenu({ command: '"C:\\Dr.Co\\Dr.Co.exe"', regRoot: `${ROOT}\\Classes` });
    expect(explorerMenuCommand(`${ROOT}\\Classes`)).toBe('"C:\\Dr.Co\\Dr.Co.exe" --ask "%1"');
    const bg = execFileSync("reg.exe", ["query", `${ROOT}\\Classes\\Directory\\Background\\shell\\DrCo\\command`, "/ve"], { encoding: "utf8" });
    expect(bg).toContain('--ask "%V"');
    unregisterExplorerMenu(`${ROOT}\\Classes`);
    expect(explorerMenuCommand(`${ROOT}\\Classes`)).toBeNull();
  });

  it("명령줄의 --ask 인자를 안전하게 꺼낸다", () => {
    expect(askArgFromArgv(["app.exe", "--ask", "C:\\업무\\계약"])).toBe("C:\\업무\\계약");
    expect(askArgFromArgv(["app.exe"])).toBeNull();
    expect(askArgFromArgv(["app.exe", "--ask"])).toBeNull();
    expect(askArgFromArgv(["app.exe", "--ask", "a".repeat(2000)])).toBeNull();
  });
});
