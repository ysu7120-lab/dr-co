import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LAUNCH } from "./launch.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const tmpParent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(tmpParent, { recursive: true });

function run(name: string, extraEnv: Record<string, string> = {}): Promise<Record<string, any>> {
  const dir = realpathSync.native(mkdtempSync(join(tmpParent, `ob-${name}-`)));
  const workspace = join(dir, "workspace");
  cpSync(join(REPO, "tests", "workspace"), workspace, { recursive: true });
  const out = join(dir, "onboard.json");
  return new Promise((resolve, reject) => {
    const p = spawn(LAUNCH[0], LAUNCH[1], {
      env: { ...process.env, DRCO_USER_DATA: join(dir, "userData"), DRCO_SELFTEST: "onboard", DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: join(dir, "shots"), DRCO_SELFTEST_GRANT: workspace, DRCO_MODEL: "sonnet", DRCO_EFFORT: "medium", ELECTRON_ENABLE_LOGGING: "1", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
    const timer = setTimeout(() => { p.kill(); reject(new Error("시간 초과\n" + log.slice(-1500))); }, 900_000);
    p.on("exit", () => {
      clearTimeout(timer);
      if (!existsSync(out)) return reject(new Error("결과 파일이 없다\n" + log.slice(-1500)));
      resolve({ ...JSON.parse(readFileSync(out, "utf8")), dir });
    });
  });
}

describe("데스크톱 앱: 온보딩 (실제 Electron 창 + 실제 Claude)", () => {
  it("기준 2: Claude 가 없거나 로그아웃이면 무엇을 해야 하는지 안내하고 다음으로 못 간다", async () => {
    for (const [state, must] of [["login_required", "로그인"], ["not_installed", "설치"]] as const) {
      const r = await run(`login-${state}`, { DRCO_SELFTEST_LOGIN: state });
      expect(r.error, JSON.stringify(r.snapshot)).toBeUndefined();
      expect(r.firstScreen).toBe(1);
      expect(r.login.state).toBe(state);
      expect(r.login.title).toContain(must);
      expect(r.login.steps.length).toBeGreaterThanOrEqual(3);
      expect(r.login.steps.join(" ")).toContain("claude");
      expect(r.login.nextDisabled).toBe(true);
    }
  }, 300_000);

  it("기준 1(앱 안의 부분)·3·4: 처음 실행부터 첫 브리핑까지 설명 없이 가고, 추천이 맞고, 팩을 바꾸면 관점과 배치가 바뀐다", async () => {
    const r = await run("full");
    expect(r.error, JSON.stringify(r.snapshot)).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.firstScreen).toBe(1); // 첫 실행은 온보딩 첫 화면
    // 폴더를 고르지 않는다: 앱이 스스로 찾고, "다음" 전에는 아무것도 허락되지 않으며, 찾은 폴더만 읽기 전용으로 허락된다
    const ws = join(r.dir, "workspace").toLowerCase();
    expect(r.found.map((p: string) => p.toLowerCase())).toEqual([ws]);
    expect(r.grantsBeforeNext).toBe(0);
    expect(r.granted.map((g: any) => [g.path.toLowerCase(), g.access])).toEqual([[ws, "read"]]);
    expect(r.login.state).toBe("ready");
    // 기준 3: 추천
    const checked = r.packs.filter((p: any) => p.checked).map((p: any) => p.name);
    expect(checked).toEqual(["IT·개발", "재무·정산"]);
    expect(r.packs.find((p: any) => p.name === "범용").checked).toBe(false);
    // 배치
    expect(r.placements.length).toBeGreaterThan(2);
    expect(r.placements.some((t: string) => t.includes("저장소 점검") && t.includes("orderhub-api"))).toBe(true);
    // 첫 브리핑
    expect(r.first.read).toBeGreaterThan(5);
    expect(r.first.items).toBeGreaterThan(5);
    expect(r.sectionsIT.some((t: string) => t.startsWith("IT·개발 관점"))).toBe(true);
    expect(r.marks.shown).toBeLessThan(10 * 60_000);
    // 기준 4: 팩을 재무만으로 바꾸면 관점 구역과 배치가 바뀐다
    expect(r.sectionsFinance.some((t: string) => t.startsWith("IT·개발 관점"))).toBe(false);
    expect(r.sectionsFinance.every((t: string) => !t.startsWith("IT·개발 관점"))).toBe(true);
    expect(r.placementsFinance.every((t: string) => t.startsWith("[재무·정산]"))).toBe(true);
    expect(r.placements.some((t: string) => t.startsWith("[IT·개발]"))).toBe(true);
    expect(r.console).toEqual([]);
    process.stdout.write(`[온보딩 e2e] ${JSON.stringify(r.marks)} 읽은 문서 ${r.first.read}, 일 ${r.first.items}, 남은 ${r.first.remaining}, 관점(IT) ${JSON.stringify(r.sectionsIT.filter((t: string) => t.includes("관점")))}, 관점(재무) ${JSON.stringify(r.sectionsFinance.filter((t: string) => t.includes("관점")))}\n`);
  }, 960_000);
});
