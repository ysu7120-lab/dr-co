import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ELECTRON = join(REPO, "node_modules", "electron", "dist", "electron.exe");
const WORKSPACE = join(REPO, "tests", "workspace");

const tmpParent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(tmpParent, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(tmpParent, "d-")));
const userData = join(dir, "userData");
const shots = join(dir, "shots");

function run(mode: "first" | "second"): Promise<Record<string, any>> {
  const out = join(dir, `${mode}.json`);
  return new Promise((resolve, reject) => {
    const p = spawn(ELECTRON, [APP], {
      env: {
        ...process.env,
        DRCO_USER_DATA: userData, DRCO_SELFTEST: mode, DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: shots,
        DRCO_SELFTEST_GRANT: WORKSPACE, DRCO_MODEL: "haiku", DRCO_EFFORT: "low", ELECTRON_ENABLE_LOGGING: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
    const timer = setTimeout(() => { p.kill(); reject(new Error("시간 초과\n" + log.slice(-1500))); }, 280_000);
    p.on("exit", () => {
      clearTimeout(timer);
      if (!existsSync(out)) return reject(new Error("결과 파일이 없다\n" + log.slice(-1500)));
      resolve(JSON.parse(readFileSync(out, "utf8")));
    });
  });
}

describe("데스크톱 앱 (실제 Electron 창을 DOM 으로 조작)", () => {
  let first: Record<string, any>;
  let second: Record<string, any>;

  it("첫 실행: 폴더 허락 화면이 먼저 뜨고, 폴더를 허락하면 경로 없이 묻고 근거가 붙은 답을 받는다", async () => {
    first = await run("first");
    expect(first.error, JSON.stringify(first.snapshot)).toBeUndefined();
    expect(first.ok).toBe(true);
    expect(first.initial.setupVisible).toBe(true);
    expect(first.initial.grants).toEqual([]);
    expect(first.indexFiles).toBeGreaterThan(20);
    const answer = first.afterAsk.msgs.find((m: any) => m.role === "assistant");
    expect(answer, JSON.stringify(first.afterAsk.msgs)).toBeDefined();
    expect(answer.sources.length).toBeGreaterThan(0);
    expect(first.counts.conversations).toBe(1);
  });

  it("근거 표시를 누르면 그 파일이 열린다(허락 밖 경로는 열리지 않는다)", () => {
    expect(first.opened).toHaveLength(1);
    expect(first.openedExists).toEqual([true]);
    expect(first.opened[0].toLowerCase()).toContain("workspace");
    expect(first.outsideOpen.ok).toBe(false);
  });

  it("기준 4: 앱을 닫았다 열면 허락 설정·대화·근거·색인이 그대로 남는다", async () => {
    second = await run("second");
    expect(second.ok, JSON.stringify(second.error)).toBe(true);
    expect(second.openedSetup).toBe(false); // 허락이 남아 있어 설정 화면이 아니라 대화가 열린다
    expect(second.counts.grants).toBe(1);
    expect(second.counts.files).toBeGreaterThan(20);
    expect(second.counts.conversations).toBe(1);
    expect(second.restored.convs).toHaveLength(1);
    expect(second.restored.msgs.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    expect(second.restored.msgs[1].text).toBe(first.afterAsk.msgs.find((m: any) => m.role === "assistant").text);
    expect(second.restored.msgs[1].sources).toEqual(first.firstSource ? expect.arrayContaining([first.firstSource]) : []);
    expect(second.opened).toHaveLength(1);
  });

  it("다시 연 대화에서 이어 물으면 앞의 질문을 기억한다", () => {
    const last = second.afterFollowup.msgs.at(-1);
    expect(last.role).toBe("assistant");
    expect(last.text).toMatch(/출시/);
    expect(last.text).not.toContain("근거 파일을 확인하지 못한"); // 대화 자체에 대한 말에는 근거 경고가 붙지 않는다
    expect(second.afterFollowup.msgs).toHaveLength(4);
  });

  it("스크린샷이 남았다", () => {
    for (const f of ["01-setup.png", "02-chat.png", "03-restored.png"]) {
      expect(statSync(join(shots, f)).size, f).toBeGreaterThan(5000);
    }
    console.log("스크린샷:", shots);
  });
});
