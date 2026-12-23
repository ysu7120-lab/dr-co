import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 18단계 기준 1·2: 서명 없는 설치 파일로 실제 설치하고, 설치된 앱이 새 버전을 받아 스스로 갈아 끼우고, 이전 버전으로 되돌린다.
 * 시험용 설치본(--selftest)으로 0.1.0 과 0.2.0 을 만들어 임시 폴더에 설치한다. 시험이 끝나면 제거한다.
 */
const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const parent = join(REPO, "tests", ".install-test");
mkdirSync(parent, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(parent, "i-")));
const installDir = join(dir, "app");
const feedDir = join(dir, "feed");
mkdirSync(feedDir, { recursive: true });
const sha = (f: string) => createHash("sha512").update(readFileSync(f)).digest("hex");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function build(version: string): string {
  const r = spawnSync("node", ["package.mjs", "--selftest", "--out=release-install-test", `--version=${version}`], { cwd: APP, encoding: "utf8", shell: true });
  if (r.status !== 0) throw new Error("설치 파일을 만들지 못했다\n" + (r.stdout + r.stderr).slice(-1500));
  const out = join(dir, `Dr.Co-Setup-${version}.exe`);
  copyFileSync(join(APP, "release-install-test", `Dr.Co-Setup-${version}.exe`), out);
  return out;
}
const installedVersion = (): string | null => {
  try { return (JSON.parse(readFileSync(join(installDir, "resources", "app", "package.json"), "utf8")) as { version: string }).version; } catch { return null; }
};
async function waitVersion(v: string, ms = 180_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (installedVersion() === v && existsSync(join(installDir, "Dr.Co.exe"))) { await sleep(3000); if (installedVersion() === v) return; }
    await sleep(1000);
  }
  throw new Error(`설치된 버전이 ${v} 로 바뀌지 않았다(현재 ${installedVersion()})`);
}
function runApp(mode: "update" | "rollback", tag: string): Promise<Record<string, any>> {
  const out = join(dir, `${tag}.json`);
  return new Promise((resolve, reject) => {
    const p = spawn(join(installDir, "Dr.Co.exe"), [], { env: { ...process.env, DRCO_SELFTEST: mode, DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_FEED: feedDir, DRCO_USER_DATA: join(dir, "userData") }, stdio: "ignore" });
    const timer = setTimeout(() => { p.kill(); reject(new Error("시간 초과")); }, 120_000);
    p.on("exit", () => { clearTimeout(timer); existsSync(out) ? resolve(JSON.parse(readFileSync(out, "utf8"))) : reject(new Error("결과 파일이 없다")); });
  });
}

describe("설치와 업데이트(서명 없는 설치 파일, 실제 설치)", () => {
  let v1 = "";
  it("기준 1: 서명 없는 설치 파일이 설치되고 팩 7개가 함께 들어간다", () => {
    v1 = build("0.1.0");
    const sig = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-AuthenticodeSignature '${v1}').Status`], { encoding: "utf8" }).stdout.trim();
    expect(sig).toBe("NotSigned");
    const r = spawnSync(v1, ["/S", `/D=${installDir}`], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(installedVersion()).toBe("0.1.0");
    expect(existsSync(join(installDir, "Uninstall Dr.Co.exe"))).toBe(true);
    for (const n of ["범용", "IT", "재무", "디자인", "QA", "마케팅", "인사"]) expect(existsSync(join(installDir, "resources", "app", "packs", `${n}.pack.md`))).toBe(true);
  });

  it("기준 2: 설치된 앱이 새 버전을 받아 종료할 때 스스로 설치한다", async () => {
    const v2 = build("0.2.0");
    writeFileSync(join(feedDir, "Dr.Co-Setup-0.2.0.exe"), readFileSync(v2));
    writeFileSync(join(feedDir, "Dr.Co-Setup-0.1.0.exe"), readFileSync(v1));
    writeFileSync(join(feedDir, "latest.json"), JSON.stringify({ version: "0.2.0", file: "Dr.Co-Setup-0.2.0.exe", sha512: sha(v2), notes: "시험", previous: { version: "0.1.0", file: "Dr.Co-Setup-0.1.0.exe", sha512: sha(v1) } }));
    const r = await runApp("update", "update");
    expect(r.ok).toBe(true);
    expect(r.current).toBe("0.1.0");
    expect(r.version).toBe("0.2.0");
    expect(r.message).toContain("0.2.0");
    await waitVersion("0.2.0");
  }, 600_000);

  it("기준 2: 문제가 있는 새 버전에서 이전 버전으로 되돌리고, 되돌린 버전은 다시 올리지 않는다", async () => {
    expect(installedVersion()).toBe("0.2.0");
    const r = await runApp("rollback", "rollback");
    expect(r.ok).toBe(true);
    expect(r.current).toBe("0.2.0");
    await waitVersion("0.1.0");
    const again = await runApp("update", "update2");
    expect(again.current).toBe("0.1.0");
    expect(again.version).toBeNull();
    expect(again.message).toContain("최신");
    expect(installedVersion()).toBe("0.1.0");
  }, 600_000);

  it("제거하면 설치 폴더가 사라진다", async () => {
    const r = spawnSync(join(installDir, "Uninstall Dr.Co.exe"), ["/S"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const t0 = Date.now();
    while (existsSync(join(installDir, "Dr.Co.exe")) && Date.now() - t0 < 60_000) await sleep(1000);
    expect(existsSync(join(installDir, "Dr.Co.exe"))).toBe(false);
  }, 120_000);
});
