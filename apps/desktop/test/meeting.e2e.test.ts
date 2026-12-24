import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LAUNCH } from "./launch.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const tmpParent = join(REPO, "tests", ".desktop-tmp");
mkdirSync(tmpParent, { recursive: true });
/** 받아쓰기 도구(약 582MB). 저장소에 넣지 않는다: 없으면 실제 받아쓰기 시험은 건너뛴다 */
const WHISPER = join(REPO, "tests", ".whisper");
const ready = existsSync(join(WHISPER, "bin", "whisper-cli.exe")) && existsSync(join(WHISPER, "ggml-large-v3-turbo-q5_0.bin"));

function run(mode: string, extra: Record<string, string> = {}): Promise<Record<string, any>> {
  const dir = realpathSync.native(mkdtempSync(join(tmpParent, `${mode}-`)));
  const out = join(dir, "out.json");
  return new Promise((resolve, reject) => {
    const p = spawn(LAUNCH[0], LAUNCH[1], {
      env: { ...process.env, DRCO_USER_DATA: join(dir, "userData"), DRCO_SELFTEST: mode, DRCO_SELFTEST_OUT: out, DRCO_SELFTEST_SHOTS: join(dir, "shots"), DRCO_MODEL: "sonnet", DRCO_EFFORT: "medium", ELECTRON_ENABLE_LOGGING: "1", ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
    const timer = setTimeout(() => { p.kill(); reject(new Error("시간 초과\n" + log.slice(-1500))); }, 280_000);
    p.on("exit", () => {
      clearTimeout(timer);
      if (!existsSync(out)) return reject(new Error("결과 파일이 없다\n" + log.slice(-1500)));
      resolve({ ...JSON.parse(readFileSync(out, "utf8")), dir });
    });
  });
}

describe("데스크톱 앱: 회의 녹음과 회의록", () => {
  it("컴퓨터에서 나는 소리(화상회의 상대방 목소리)를 녹음할 수 있다", async () => {
    const r = await run("loopback");
    expect(r.error).toBeUndefined();
    process.stdout.write(`[컴퓨터 소리] ${JSON.stringify(r.loop)}\n`);
    expect(r.loop.tracks).toBe(1);
    expect(r.loop.tone).toBeGreaterThan(50);
    expect(r.loop.tone).toBeGreaterThan(r.loop.quiet * 5);
  });

  it.skipIf(!ready)("대화창에서 녹음을 시작하면 회의 중에 글이 올라오고, 끝내면 회의록이 나오고, 그 회의에 대해 물을 수 있다", async () => {
    const voice = join(WHISPER, "voice.wav");
    if (!existsSync(voice)) execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(REPO, "tests", "meeting", "make-voice.ps1"), "-Script", join(REPO, "tests", "meeting", "script.txt"), "-Out", voice]);
    const sec = Math.ceil(statSync(voice).size / 32000) + 3;
    const r = await run("meeting", { ...(process.env.DRCO_APP_EXE ? {} : { DRCO_WHISPER_DIR: WHISPER }), DRCO_SELFTEST_VOICE: voice, DRCO_SELFTEST_SECONDS: String(sec) });
    expect(r.error, JSON.stringify(r.snapshot)).toBeUndefined();
    const m = r.meeting;
    process.stdout.write(`[회의 e2e] 첫 확정 ${r.firstFinalMs}ms, 새 회의 첫 글 ${r.newMeeting.firstLineMs}ms, 첫 글 ${r.firstLineMs}ms, 끝낸 뒤 회의록까지 ${r.finishMs}ms, 녹음 ${m.durationMs}ms/${m.wall}ms, 폴더 ${r.dir}\n${m.md}\n[물음] ${JSON.stringify(r.answer)}\n`);
    // 사용자가 시작을 누르기 전과 끝낸 뒤에는 마이크를 열 수 없다
    expect([r.refusedBefore, r.refusedAfter]).toEqual(["NotAllowedError", "NotAllowedError"]);
    expect(r.activeWhileRecording).toBe(true);
    expect(r.deleteRefused).toBe(true);
    expect(m.error).toBeNull();
    expect(m.state).toBe("done");
    expect(Math.abs(m.durationMs - m.wall)).toBeLessThan(4000); // 빠진 소리가 없다
    // 기준: 말한 것이 8초 안에 글로 보이고, 끝낸 뒤 회의록까지 90초 이내(약 80초 회의)
    expect(r.firstLineMs).toBeLessThan(8000);
    expect(r.finishMs).toBeLessThan(90_000);
    // 정답: 결정(출시 1월 12일), 할 일 둘(담당·기한), 정하지 못한 것(결제 회사 승인)
    expect(m.minutes.decisions.some((d: any) => /1월 12일/.test(d.text) && d.at !== null)).toBe(true);
    const todo = (who: string) => m.minutes.todos.filter((t: any) => t.owner === who);
    expect(todo("김민수").map((t: any) => t.due.slice(5))).toEqual(["01-07"]);
    expect(todo("이서연").map((t: any) => t.due.slice(5))).toEqual(["01-05"]);
    expect(m.minutes.open.some((o: any) => o.text.includes("승인"))).toBe(true);
    expect(m.md).toContain("- [ ] ");
    // 회의 중에 적은 메모는 커서를 잃지 않고 저장되며, 회의록에 반영된다
    expect(r.caret).toEqual({ focus: "md-notes", at: 3, value: "박지훈 님이 1월 8일까지 자주 묻는 질문을 갱신" });
    expect(r.notesSaved).toBe(r.caret.value);
    expect(m.md).toContain("## 메모");
    expect(todo("박지훈").map((t: any) => t.due.slice(5))).toEqual(["01-08"]);
    // 체크·제목은 저장되고 파일에 반영된다. 근거 시각을 누르면 받아쓴 글의 줄로 간다
    expect([r.edited.done, r.edited.title, r.edited.fileNote]).toEqual([true, "환불 출시 회의", null]);
    expect(r.edited.md).toContain("# 환불 출시 회의");
    expect(r.edited.md).toContain("- [x] ");
    expect(r.jumped).toBe(true);
    expect(r.copied).toContain("# 환불 출시 회의");
    // 찾아 바꾸기·한 줄 고치기·되돌리기, 다시 듣기, 회의 유형, 단어장
    expect(r.replaced.lines).toContain("리그레션 테스트");
    expect(r.replaced.screen).toContain("리그레션 테스트");
    expect(r.replaced.md).toContain("리그레션");
    expect(r.replaced.words).toContain("리그레션 테스트");
    expect(r.lineEdit).toEqual({ first: "고친 첫 줄", screen: "고친 첫 줄" });
    expect([r.undone, r.lineUndone, r.playing, r.stopped, r.hint]).toEqual([true, true, true, true, true]);
    expect([r.remade.state, r.remade.error, r.remade.kind]).toEqual(["done", null, "oneOnOne"]);
    expect(r.remade.md).toContain("- 참석자: 김민수, 이서연, 박지훈");
    expect(r.remade.md).not.toContain("리그레션");
    expect(r.words).toBe("환불 기능, 자주 묻는 질문");
    expect(r.newMeeting.convId).toBe("");
    expect(r.overflow).toBe(0);
    expect(r.opened).toEqual([m.file]);
    expect(r.grants).toEqual([{ name: "회의록", access: "read" }]);
    expect(r.answer.text).toContain("김민수");
    expect(r.answer.text).toMatch(/1월 7일|01-07/);
    expect(r.answer.sources[0]).toMatch(/^회의록\/.*\.md$/);
    expect(r.console).toEqual([]);
  });
});
