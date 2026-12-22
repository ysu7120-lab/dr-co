import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ELECTRON = join(REPO, "node_modules", "electron", "dist", "electron.exe");
const tmpParent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(tmpParent, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(tmpParent, "wr-")));
const workspace = join(dir, "workspace");
cpSync(join(REPO, "tests", "workspace"), workspace, { recursive: true });
const out = join(dir, "write.json");

describe("데스크톱 앱: 쓰기와 승인 (실제 Electron 창 + 실제 Claude)", () => {
  it("대화로 부탁하면 승인함에 카드가 쌓이고, 누르기 전에는 안 바뀌며, 승인하면 실행되고, 되돌리면 원래대로다", async () => {
    const r = await new Promise<Record<string, any>>((resolve, reject) => {
      const p = spawn(ELECTRON, [APP], {
        env: { ...process.env, DRCO_USER_DATA: join(dir, "userData"), DRCO_SELFTEST: "write", DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: join(dir, "shots"), DRCO_SELFTEST_GRANT: workspace, DRCO_MODEL: "sonnet", DRCO_EFFORT: "medium", ELECTRON_ENABLE_LOGGING: "1" },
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
    expect(r.before).toEqual({ a: false, b: true });
    // 부탁 직후: 카드만 쌓이고 파일은 그대로
    expect(r.afterAskCreate.files).toEqual({ a: false, b: true });
    expect(r.afterAskCreate.pending).toBe(1);
    expect(r.afterAskCreate.reply).toContain("승인");
    expect(r.afterAskDelete.files).toEqual({ a: false, b: true });
    expect(r.afterAskDelete.pending).toBe(2);
    expect(r.cards.length).toBeGreaterThanOrEqual(2);
    expect(r.noActionYet).toEqual({ a: false, b: true });
    // 카드를 누르면 실행
    expect(r.afterApproveDelete).toEqual({ a: false, b: false });
    expect(r.afterApproveAll.a).toBe(true);
    expect(r.afterApproveAll.content).toContain("# 확인");
    // 되돌리면 원래대로
    expect(r.afterUndo).toEqual({ a: false, b: true });
    expect(r.fileBBack).toContain("시험용 복사본");
    expect(r.console).toEqual([]);
    for (const f of ["09-inbox.png", "10-inbox-done.png"]) expect(existsSync(join(dir, "shots", f))).toBe(true);
  }, 480_000);
});
