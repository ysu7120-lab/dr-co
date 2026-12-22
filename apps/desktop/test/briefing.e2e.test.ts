import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { prepareBriefing, listFeed } from "@drco/autonomy";
import { refreshWorkModel } from "@drco/workmodel";
import { Services } from "../src/services.js";
import { FakeExtractor, FakeTriager } from "../../../packages/autonomy/test/helpers.js";

const APP = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ELECTRON = join(REPO, "node_modules", "electron", "dist", "electron.exe");

const parent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(parent, { recursive: true });
const dir = realpathSync.native(mkdtempSync(join(parent, "b-")));
const userData = join(dir, "userData");
const root = join(dir, "ws");
const shots = join(dir, "shots");
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const plus = (n: number) => { const d = new Date(); return ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)); };

let postsBefore = 0;

describe("앱을 켜면 저장된 브리핑이 3초 안에 보인다 (기준 1)", () => {
  it("준비: 앱 데이터 폴더에 지도·일 모델·저장된 브리핑을 미리 만들어 둔다(앱 밖에서, 가짜 두뇌로)", async () => {
    cpSync(join(REPO, "tests", "workspace"), root, { recursive: true });
    writeFileSync(join(root, "업무문서", "체크리스트", "마감.md"), `# 마감\n\n마감: ${plus(-1)} 지난 일을 끝내야 하는 과제입니다 충분히 길게\n마감: ${plus(0)} 오늘 마감하는 계약서 검토 작업입니다\n마감: ${plus(2)} 모레 마감하는 매뉴얼 교정 작업입니다\n\n충분히 길게 만들기 위한 문장입니다. 시험용 문서입니다.\n`);
    const ex = new FakeExtractor();
    const s = new Services({ userData, autoIndex: false, autonomy: { triager: new FakeTriager(), extractor: ex } });
    s.grants.add(root);
    await s.rescan();
    await refreshWorkModel(s.map, { extractor: ex, today: ymd(new Date()), trigger: "manual" });
    await s.autonomy.processChanges(); // 앞선 변경은 처리된 것으로 둔다
    const b = prepareBriefing(s.map, { today: ymd(new Date()), me: "이서연" });
    expect(b.posted).not.toBeNull();
    expect(listFeed(s.map, { kind: "briefing" })).toHaveLength(1);
    // 앱이 전에 한 번 돌았던 것처럼 시간 트리거도 마친 상태로 둔다. 저녁에 시험을 돌리면 앱이 켜지자마자
    // "내일 브리핑"을 준비해 새 글이 하나 생기는데, 그것은 시작 동작이 아니라 저녁 트리거다(시험이 시각에 따라 갈리지 않게 한다).
    await s.autonomy.tick();
    postsBefore = (s.map.prepare("SELECT count(*) n FROM feed_posts").get() as { n: number }).n;
    s.store.setSetting("me", "이서연");
    s.close();
  });

  it("실제 Electron 창: 브리핑이 3초 안에 보이고, 표시·시작 직후에 AI 호출 0회, 새 글 0개", async () => {
    const out = join(dir, "briefing.json");
    await new Promise<void>((resolve, reject) => {
      const p = spawn(ELECTRON, [APP], {
        env: { ...process.env, DRCO_USER_DATA: userData, DRCO_SELFTEST: "briefing", DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: shots, ELECTRON_ENABLE_LOGGING: "1" },
        stdio: "ignore",
      });
      const t = setTimeout(() => { p.kill(); reject(new Error("시간 초과")); }, 120_000);
      p.on("exit", () => { clearTimeout(t); resolve(); });
    });
    expect(existsSync(out)).toBe(true);
    const r = JSON.parse(readFileSync(out, "utf8")) as Record<string, any>;
    expect(r.error, JSON.stringify(r.snapshot)).toBeUndefined();
    console.log(`[기준1] 프로세스 시작 후 ${r.processUptimeMsAtVisible}ms 에 브리핑 표시(화면 쪽 기록 ${Math.round(r.briefingShownAtMs)}ms), 구역 ${r.shown.sections.join(" / ")}, 항목 ${r.shown.entries}개, 출처 ${r.shown.chips}개, 장부 증가 ${r.ledgerDelta}, 새 글 ${r.feedPostsAfter}개`);
    expect(r.shown.view).toBe(true);
    expect(r.shown.entries).toBeGreaterThan(3);
    expect(r.shown.chips).toBeGreaterThanOrEqual(r.shown.entries);
    expect(r.processUptimeMsAtVisible).toBeLessThan(3000);
    expect(r.ledgerDelta).toBe(0);
    expect(r.feedPostsAfter).toBe(postsBefore);
    expect(r.opened).toHaveLength(1);
    expect(statSync(join(shots, "05-briefing.png")).size).toBeGreaterThan(5000);
  });
});
