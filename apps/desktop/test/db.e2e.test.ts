import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, cpSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ELECTRON = join(REPO, "node_modules", "electron", "dist", "electron.exe");

const tmpParent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(tmpParent, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(tmpParent, "db-")));
const workspace = join(dir, "workspace");
cpSync(join(REPO, "tests", "workspace"), workspace, { recursive: true });
const out = join(dir, "db.json");

describe("데스크톱 앱: DB 연결 (실제 Electron 창 + 실제 Claude)", () => {
  it("설정 화면에서 DB 를 읽기 전용으로 연결하면, 묻지 않아도 문서와 어긋난 수치가 피드에 올라온다", async () => {
    const r = await new Promise<Record<string, any>>((resolve, reject) => {
      const p = spawn(ELECTRON, [APP], {
        env: { ...process.env, DRCO_USER_DATA: join(dir, "userData"), DRCO_SELFTEST: "db", DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: join(dir, "shots"), DRCO_SELFTEST_GRANT: workspace, ELECTRON_ENABLE_LOGGING: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      p.stdout.on("data", (d) => (log += d));
      p.stderr.on("data", (d) => (log += d));
      const timer = setTimeout(() => { p.kill(); reject(new Error("시간 초과\n" + log.slice(-1500))); }, 420_000);
      p.on("exit", () => {
        clearTimeout(timer);
        if (!existsSync(out)) return reject(new Error("결과 파일이 없다\n" + log.slice(-1500)));
        resolve(JSON.parse(readFileSync(out, "utf8")));
      });
    });
    expect(r.error, JSON.stringify(r.snapshot)).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.candidates.some((t: string) => t.includes("orderhub.db"))).toBe(true);
    expect(r.connected[0]).toContain("읽기 전용");
    expect(r.findings.length).toBeGreaterThanOrEqual(4);
    expect(r.connectedAfter[0]).toContain("어긋난 수치");
    expect(r.feed.some((t: string) => t.includes("어긋나는 수치"))).toBe(true);
    expect(r.console).toEqual([]);
    // 화면 스크린샷이 남았다
    for (const f of ["06-db-candidates.png", "07-db-connected.png", "08-db-feed.png"]) expect(existsSync(join(dir, "shots", f))).toBe(true);
    process.stdout.write(`[DB e2e] 분석 ${r.analysisMs}ms, 발견 ${r.findings.length}개\n`);
  }, 480_000);
});
