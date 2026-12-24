import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog } from "@drco/workspace";
import { BYTES_PER_SEC, BrainMinutesWriter, MeetingService, GpuTranscriber, audioContext, hintText, names, checkMinutes, createMeetingTools, cutPoint, isHallucination, parseMinutes, parseWhisperJson, renderMinutes, transcriptText, wavHeader, type MinutesDraft, type MinutesWriter, type Segment, type SpokenText, type Transcriber } from "../src/index.js";
import { cleanSegments } from "../src/service.js";

const tmp = () => mkdtempSync(join(tmpdir(), "drco-meet-"));
const tone = (sec: number, amp = 6000) => { const b = Buffer.alloc(Math.round(sec * BYTES_PER_SEC)); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(Math.round(Math.sin(i / 9) * amp), i); return b; };
const seg = (t0: number, text: string, track: "mic" | "sys" = "mic"): Segment => ({ t0, t1: t0 + 2000, text, track });
const draft = (o: Partial<MinutesDraft> = {}): MinutesDraft => ({ title: "환불 출시", summary: ["출시를 미뤘다"], topics: [], decisions: [], todos: [], open: [], ...o });
const todo = (o: Partial<MinutesDraft["todos"][number]>) => ({ text: "회귀 테스트", anchor: "김민수 님이 회귀 테스트를 1월 7일까지 끝내주세요", owner: "김민수", due: "2027-01-07", dueAnchor: null, ...o });

class FakeEar implements Transcriber {
  /** 확정하려고 받아쓴 길이들 */
  calls: number[] = [];
  /** 임시 글을 내려고 받아쓴 길이들 */
  guesses: number[] = [];
  fail = 0;
  async transcribe(pcm: Buffer, _signal?: AbortSignal, opts?: { interim?: boolean }): Promise<SpokenText[]> {
    if (this.fail > 0) { this.fail--; throw new Error("받아쓰기 실패(시험)"); }
    if (opts?.interim) { this.guesses.push(pcm.length); return [{ t0: 0, t1: 1000, text: `임시 ${this.guesses.length}` }]; }
    this.calls.push(pcm.length);
    return [{ t0: 0, t1: 1000, text: `말 ${this.calls.length}` }];
  }
}
const okWriter: MinutesWriter = { write: async (s) => checkMinutes(draft({ decisions: [{ text: "결정", anchor: s[0]!.text + "xx" }] }), s) };
const make = (o: { ear?: Transcriber; writer?: MinutesWriter; dir?: string; out?: string; now?: () => number; onDone?: () => void; live?: { interimSeconds?: number }; words?: () => string[] } = {}) => {
  const dir = o.dir ?? tmp();
  const out = o.out ?? tmp();
  return { dir, out, s: new MeetingService({ dir, outDir: out, transcriber: o.ear ?? new FakeEar(), writer: o.writer ?? okWriter, now: o.now, onDone: o.onDone, live: o.live, words: o.words }) };
};

describe("회의 녹음 → 받아쓰기 → 회의록", () => {
  it("회의 중에도 받아쓰고, 끝내면 빠진 소리 없이 끝까지 받아쓴 뒤 회의록 파일을 만든다", async () => {
    const ear = new FakeEar();
    let done = 0;
    // 임시 글을 끄고 확정 경로만으로 소리가 빠짐없이 한 번씩 받아써지는지 본다(임시 글 재사용은 아래에서 따로 본다)
    const { s, out } = make({ ear, onDone: () => done++, live: { interimSeconds: 999 } });
    const m = s.start("c1");
    for (let i = 0; i < 50; i++) s.append(m.id, "mic", tone(0.5));
    await s.settled(m.id);
    expect(m.state).toBe("recording");
    expect(m.segments.length).toBeGreaterThan(0); // 회의가 끝나기 전에 글이 나온다
    s.stop(m.id);
    await s.settled(m.id);
    expect(m.state).toBe("done");
    expect(ear.calls.reduce((a, b) => a + b, 0)).toBe(25 * BYTES_PER_SEC); // 빠지거나 겹친 소리가 없다
    expect(m.durationMs).toBe(25_000);
    expect(done).toBe(1);
    const files = readdirSync(out);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d\d-\d\d \d{4} 환불 출시\.md$/);
  });

  it("앱이 꺼져도 녹음은 남고, 다시 켜면 이어서 회의록까지 끝낸다", async () => {
    const a = make();
    const m = a.s.start("c1");
    a.s.append(m.id, "mic", tone(3));
    a.s.close();
    appendFileSync(join(a.dir, m.id, "mic.pcm"), tone(1)); // 상태 저장 뒤에 붙은 소리
    const ear = new FakeEar();
    const b = make({ dir: a.dir, out: a.out, ear });
    expect(b.s.resume()).toBe(1);
    await b.s.settled(m.id);
    expect(b.s.get(m.id)?.state).toBe("done");
    expect(ear.calls.reduce((x, y) => x + y, 0)).toBe(4 * BYTES_PER_SEC);
  });

  it("회의 중 받아쓰기가 실패해도 녹음은 계속되고, 끝난 뒤 다시 받아쓴다", async () => {
    const ear = new FakeEar();
    ear.fail = 1;
    const { s } = make({ ear });
    const m = s.start("c1");
    s.append(m.id, "mic", tone(21));
    await s.settled(m.id);
    expect(m.state).toBe("recording");
    s.append(m.id, "mic", tone(1));
    s.stop(m.id);
    await s.settled(m.id);
    expect(m.state).toBe("done");
    expect(ear.calls.reduce((a, b) => a + b, 0)).toBe(22 * BYTES_PER_SEC);
  });

  it("회의록 작성이 실패하면 받아쓴 글은 남고, 다시 하기로 받아쓰기 없이 이어 간다", async () => {
    const ear = new FakeEar();
    let n = 0;
    const { s } = make({ ear, writer: { write: async (x, i) => { if (n++ === 0) throw new Error("로그인이 필요합니다"); return okWriter.write(x, i); } } });
    const m = s.start("c1");
    s.append(m.id, "mic", tone(3));
    s.stop(m.id);
    await s.settled(m.id);
    expect([m.state, m.error, m.segments.length]).toEqual(["error", "로그인이 필요합니다", 1]);
    s.retry(m.id);
    await s.settled(m.id);
    expect(m.state).toBe("done");
    expect(ear.calls).toHaveLength(1);
  });

  it("소리가 없는 녹음은 모델을 돌리지 않고, 지어낸 회의록도 만들지 않는다", async () => {
    const ear = new FakeEar();
    const { s, out } = make({ ear });
    const m = s.start("c1");
    s.append(m.id, "mic", Buffer.alloc(BYTES_PER_SEC * 30));
    s.stop(m.id);
    await s.settled(m.id);
    expect(m.state).toBe("error");
    expect(m.error).toContain("말소리를 찾지 못했습니다");
    expect(ear.calls).toEqual([]);
    expect(readdirSync(out)).toEqual([]);
  });

  it("동시에 두 회의를 녹음하지 않고, 같은 이름의 회의록을 덮어쓰지 않는다", async () => {
    const t = Date.parse("2026-12-22T05:00:00Z");
    const { s, out } = make({ now: () => t });
    for (let i = 0; i < 2; i++) {
      const m = s.start("c1");
      expect(() => s.start("c2")).toThrow("이미 녹음 중");
      s.append(m.id, "mic", tone(2));
      s.stop(m.id);
      await s.settled(m.id);
    }
    expect(readdirSync(out)).toHaveLength(2);
  });

  it("지우기: 녹음과 받아쓴 글은 사라지고 회의록 파일은 남는다. 보관 기간이 지난 녹음은 저절로 지워진다", async () => {
    let t = Date.parse("2026-12-01T05:00:00Z");
    const a = make({ now: () => t });
    const ids = ["x", "y"].map((c) => { const m = a.s.start(c); a.s.append(m.id, "mic", tone(2)); a.s.stop(m.id); return m.id; });
    for (const i of ids) await a.s.settled(i);
    a.s.erase(ids[0]!);
    expect(existsSync(join(a.dir, ids[0]!, "mic.pcm"))).toBe(false);
    expect(readFileSync(join(a.dir, ids[0]!, "meeting.json"), "utf8")).not.toContain("말 ");
    expect(existsSync(a.s.get(ids[0]!)!.file!)).toBe(true);
    expect(existsSync(join(a.dir, ids[1]!, "mic.pcm"))).toBe(true);
    t += 8 * 86_400_000;
    const b = make({ dir: a.dir, out: a.out, now: () => t });
    expect(existsSync(join(a.dir, ids[1]!, "mic.pcm"))).toBe(false);
    expect(b.s.get(ids[1]!)?.segments.length).toBe(1);
  });
});

const silence = (sec: number) => Buffer.alloc(Math.round(sec * BYTES_PER_SEC));

describe("실시간 받아쓰기: 임시 글과 확정", () => {
  it("말하는 동안에는 임시 글만 보이고(저장하는 글에 넣지 않는다), 말이 멈추면 그 자리까지 확정한다", async () => {
    const ear = new FakeEar();
    const { s, dir } = make({ ear });
    const m = s.start("c1");
    s.append(m.id, "mic", tone(3));
    await s.settled(m.id);
    expect(s.interim(m)).toEqual([{ track: "mic", t0: expect.any(Number), text: "임시 1" }]);
    expect(m.segments).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, m.id, "meeting.json"), "utf8")).segments).toEqual([]);
    expect(readFileSync(join(dir, m.id, "meeting.json"), "utf8")).not.toContain("임시");
    s.append(m.id, "mic", silence(1));
    await s.settled(m.id);
    expect(m.state).toBe("recording");
    expect(m.segments.map((x) => x.text)).toEqual(["임시 1"]); // 임시로 받아쓴 뒤 말이 더 없었으니 다시 받아쓰지 않고 확정
    expect(ear.calls).toEqual([]);
    expect(s.interim(m)).toEqual([]);
    expect(m.tracks.mic!.cursor / BYTES_PER_SEC).toBeGreaterThan(3); // 말끝 뒤의 조용한 곳에서 끊는다
  });

  it("임시 글 뒤에 말이 더 이어졌으면 확정할 때 다시 받아쓴다. 긴 침묵은 받아쓰지 않고 넘긴다", async () => {
    const ear = new FakeEar();
    const { s } = make({ ear });
    const m = s.start("c1");
    s.append(m.id, "mic", tone(3));
    await s.settled(m.id);
    s.append(m.id, "mic", Buffer.concat([tone(0.4), silence(1)]));
    await s.settled(m.id);
    expect([ear.guesses.length, ear.calls.length]).toEqual([1, 1]);
    for (let i = 0; i < 20; i++) { s.append(m.id, "mic", silence(0.5)); await s.settled(m.id); }
    expect([ear.guesses.length, ear.calls.length]).toEqual([1, 1]);
    s.append(m.id, "mic", Buffer.concat([tone(2), silence(1)]));
    await s.settled(m.id);
    expect(m.segments).toHaveLength(2);
    expect(m.segments[1]!.t0).toBeGreaterThan(13_500); // 넘긴 침묵만큼 시각도 뒤다
    expect(m.segments[1]!.t0).toBeLessThan(15_000);
  });

  it("쉬지 않고 말해도 정해 둔 길이에서 끊어 확정한다", async () => {
    const ear = new FakeEar();
    const { s } = make({ ear });
    const m = s.start("c1");
    for (let i = 0; i < 60; i++) { s.append(m.id, "mic", tone(0.5)); await s.settled(m.id); }
    expect(ear.calls.length).toBeGreaterThanOrEqual(2);
    for (const c of ear.calls) expect(c).toBeLessThanOrEqual(12 * BYTES_PER_SEC);
  });

  it("짧은 조각에서는 모델이 듣는 길이를 줄이되 10초 아래로는 줄이지 않는다", () => {
    expect([audioContext(2 * BYTES_PER_SEC), audioContext(12 * BYTES_PER_SEC), audioContext(30 * BYTES_PER_SEC)]).toEqual([512, 664, 0]);
  });

  it("조각 끝에 앞의 말을 한 번 더 붙이는 오류는 버리고, 실제로 짧게 한 대답은 남긴다", () => {
    const j = (xs: [number, number, string][]) => JSON.stringify({ transcription: xs.map(([from, to, text]) => ({ offsets: { from, to }, text })) });
    expect(parseWhisperJson(j([[130, 3810, "환불 기능 출시 회의를 시작하겠습니다."], [3810, 4000, "환불 기능 출시 회의를 시작하겠습니다."]])).length).toBe(1);
    expect(parseWhisperJson(j([[130, 3810, "자, 그럼 환불 기능 출시 회의를 시작하겠습니다."], [3810, 4000, "환불 기능 출시 회의를 시작하겠습니다."]])).length).toBe(1);
    expect(parseWhisperJson(j([[0, 2000, "그렇게 하면 되겠네요"], [2100, 2700, "그렇게 하죠"]])).length).toBe(2);
    // 한 문장 안의 되풀이: 1초 안에 두 번 할 수 없는 말은 한 번만, 시간이 충분하면 그대로
    expect(parseWhisperJson(j([[0, 960, "알겠습니다. 알겠습니다."]]))[0]!.text).toBe("알겠습니다.");
    expect(parseWhisperJson(j([[0, 2200, "알겠습니다. 알겠습니다."]]))[0]!.text).toBe("알겠습니다. 알겠습니다.");
  });
});

describe("메모·체크·다시 만들기·회의록 파일", () => {
  const writer = (seen: { notes: (string | undefined)[] }): MinutesWriter => ({
    write: async (x, i) => {
      seen.notes.push(i.notes);
      return checkMinutes(draft({ summary: [`요약 ${seen.notes.length}`], todos: [todo({ text: "안내문 쓰기", anchor: "안내문은 금요일까지", owner: null, due: null })] }), x, i.notes);
    },
  });
  const finished = async (o: { notes?: string } = {}) => {
    const seen = { notes: [] as (string | undefined)[] };
    const a = make({ writer: writer(seen) });
    const m = a.s.start("");
    a.s.append(m.id, "mic", tone(2));
    if (o.notes) a.s.setNotes(m.id, o.notes);
    a.s.stop(m.id);
    await a.s.settled(m.id);
    return { ...a, m, seen, file: () => readFileSync(m.file!, "utf8") };
  };

  it("메모는 저장되고, 회의록을 쓸 때 함께 주어지며, 메모에만 있는 근거는 '메모'로 표시한다", async () => {
    const { s, m, seen, file, dir, out } = await finished({ notes: "안내문은 금요일까지\n예산 확인" });
    expect(seen.notes).toEqual(["안내문은 금요일까지\n예산 확인"]);
    expect(m.minutes!.todos[0]).toMatchObject({ at: null, note: true });
    expect(file()).toContain("- [ ] 안내문 쓰기 (담당: 미정, 기한: 없음) (메모)");
    expect(file()).toContain("## 메모\n\n안내문은 금요일까지\n예산 확인");
    s.setNotes(m.id, "고친 메모");
    expect(file()).toContain("고친 메모");
    expect(make({ dir, out }).s.get(m.id)?.notes).toBe("고친 메모"); // 다시 켜도 남는다
  });

  it("할 일 체크와 고친 제목은 저장되고 파일에 반영되며, 다시 만들어도 남는다", async () => {
    const { s, m, file, dir, out } = await finished();
    s.setTodo(m.id, 0, true);
    s.setTitle(m.id, "  내가 고친   제목 ");
    expect(file()).toContain("# 내가 고친 제목");
    expect(file()).toContain("- [x] 안내문 쓰기");
    expect(make({ dir, out }).s.get(m.id)?.minutes?.todos[0]?.done).toBe(true);
    const first = m.file;
    s.regenerate(m.id);
    await s.settled(m.id);
    expect([m.state, m.title, m.minutes!.title, m.minutes!.todos[0]!.done, m.file]).toEqual(["done", "내가 고친 제목", "내가 고친 제목", true, first]);
    expect(file()).toContain("요약 2");
    expect(readdirSync(out)).toHaveLength(1);
  });

  it("사용자가 밖에서 고친 회의록 파일은 덮어쓰지 않는다. 다시 만들면 새 파일로 저장한다", async () => {
    const { s, m, out } = await finished();
    const mine = m.file!;
    writeFileSync(mine, "내가 직접 고친 내용");
    s.setTodo(m.id, 0, true);
    s.setNotes(m.id, "메모");
    expect(readFileSync(mine, "utf8")).toBe("내가 직접 고친 내용");
    expect(m.fileNote).toContain("그대로 두었습니다");
    s.regenerate(m.id);
    await s.settled(m.id);
    expect(m.file).not.toBe(mine);
    expect(readFileSync(mine, "utf8")).toBe("내가 직접 고친 내용");
    expect(readFileSync(m.file!, "utf8")).toContain("- [x] 안내문 쓰기");
    expect(readdirSync(out)).toHaveLength(2);
  });

  it("다시 만들기가 실패하면 있던 회의록이 남는다", async () => {
    let n = 0;
    const { s } = make({ writer: { write: async (x, i) => { if (n++) throw new Error("구독 한도"); return okWriter.write(x, i); } } });
    const m = s.start("");
    s.append(m.id, "mic", tone(2));
    s.stop(m.id);
    await s.settled(m.id);
    const before = m.minutes;
    s.regenerate(m.id);
    await s.settled(m.id);
    expect([m.state, m.error, m.minutes]).toEqual(["done", "구독 한도", before]);
  });

  it("옛 기록(메모·해시·체크가 없는 meeting.json)도 열리고 고칠 수 있다. 손대지 않은 옛 파일에는 체크가 반영된다", async () => {
    const { m, dir, out } = await finished();
    const f = join(dir, m.id, "meeting.json");
    const old = JSON.parse(readFileSync(f, "utf8"));
    delete old.notes; delete old.fileHash; delete old.titleEdited; delete old.fileNote;
    writeFileSync(f, JSON.stringify(old));
    const b = make({ dir, out });
    const o = b.s.get(m.id)!;
    expect([o.state, o.notes]).toEqual(["done", undefined]);
    expect(b.s.resume()).toBe(0);
    expect(b.s.markdown(m.id)).toContain("# 환불 출시");
    b.s.setTodo(m.id, 0, true);
    expect(readFileSync(o.file!, "utf8")).toContain("- [x] 안내문 쓰기");
    b.s.erase(m.id);
    b.s.regenerate(m.id); // 받아쓴 글을 지운 회의는 다시 만들지 않는다
    expect(o.state).toBe("done");
  });
});

describe("소리 다루기", () => {
  it("말 중간이 아니라 조용한 곳에서 자른다", () => {
    const b = Buffer.concat([tone(15), Buffer.alloc(BYTES_PER_SEC), tone(4)]);
    const c = cutPoint(b) / BYTES_PER_SEC;
    expect(c).toBeGreaterThan(15);
    expect(c).toBeLessThan(16);
  });
  it("WAV 머리말", () => {
    const h = wavHeader(100);
    expect(h.length).toBe(44);
    expect(h.readUInt32LE(24)).toBe(16000);
    expect(h.readUInt32LE(40)).toBe(100);
  });
  it("조용한 소리에서 모델이 지어내는 문구를 버리되, 실제 인사말은 남긴다", () => {
    for (const t of ["시청해주셔서 감사합니다.", "구독과 좋아요 부탁드립니다", "[음악]", "..."]) expect(isHallucination(t), t).toBe(true);
    for (const t of ["감사합니다.", "수고하셨습니다.", "구독 서비스 요금을 정합시다"]) expect(isHallucination(t), t).toBe(false);
    expect(parseWhisperJson('{"transcription":[{"offsets":{"from":0,"to":10},"text":" 네 "},{"offsets":{"from":10,"to":30},"text":" 네"},{"offsets":{"from":40,"to":50},"text":"[음악]"}]}')).toEqual([{ t0: 0, t1: 30, text: "네" }]);
  });
  it("스피커 소리가 마이크로 다시 들어간 말은 상대방 쪽만 남기고, 나/상대방을 나눠 적는다", () => {
    const s = cleanSegments([seg(1000, "출시는 1월 12일로 확정하겠습니다"), seg(900, "출시는 1월 12일로 확정하겠습니다.", "sys"), seg(4000, "네 좋습니다"), seg(60_000, "출시는 1월 12일로 확정하겠습니다")]);
    expect(transcriptText(s)).toBe("[00:00] 상대방: 출시는 1월 12일로 확정하겠습니다.\n[00:04] 나: 네 좋습니다\n[01:00] 나: 출시는 1월 12일로 확정하겠습니다");
    expect(transcriptText([seg(3_700_000, "안녕")])).toBe("[1:01:40] 안녕");
  });
});

describe("회의록 검사: AI 가 쓴 내용을 받아쓴 글과 대조한다", () => {
  const segs = [seg(0, "김민수 님이 회귀 테스트를 1월 7일까지 끝내주세요."), seg(5000, "다음 회의는 다음 주 화요일에 합시다."), seg(9000, "암호는 password=Hunter2Secret9 입니다")];
  it("근거가 있으면 시각을 붙이고, 없으면 확인 필요로 남긴다", () => {
    const m = checkMinutes(draft({ decisions: [{ text: "다음 회의는 화요일", anchor: "다음 회의는 다음 주 화요일에 합시다" }, { text: "예산 1억 승인", anchor: "예산 1억을 승인합니다" }] }), segs);
    expect(m.decisions.map((d) => d.at)).toEqual([5000, null]);
    const md = renderMinutes(m, { startedAt: "2026-12-22T05:00:00Z", durationMs: 61_000 });
    expect(md).toContain("- 다음 회의는 화요일 [00:05]");
    expect(md).toContain("- 예산 1억 승인 ⚠ 확인 필요");
  });
  it("글에 없는 담당자와 날짜는 지운다", () => {
    const m = checkMinutes(draft({ todos: [todo({}), todo({ owner: "박지훈", due: "2027-01-20" }), todo({ text: "회의", anchor: "다음 회의는 다음 주 화요일에 합시다", owner: null, due: "2026-12-29" })] }), segs);
    expect(m.todos.map((t) => [t.owner, t.due])).toEqual([["김민수", "2027-01-07"], [null, null], [null, "2026-12-29"]]);
    expect(renderMinutes(m, { startedAt: "2026-12-22T05:00:00Z", durationMs: 1 })).toContain("- [ ] 회귀 테스트 (담당: 김민수, 기한: 2027-01-07) [00:00]");
  });
  it("모양이 틀린 항목만 버리고 나머지는 살린다", () => {
    const d = parseMinutes('말 {"title":"t","summary":["a",3],"decisions":[{"text":"x"},{"text":"y","anchor":"zz"}],"todos":[{"text":"q","anchor":"w","due":"내일"}]} 끝');
    expect([d.summary, d.decisions.length, d.todos[0]?.due]).toEqual([["a"], 1, null]);
  });
});

describe("대화에서 쓰는 도구와 내려받기", () => {
  it("받아쓴 글의 비밀은 가리고, 지운 회의는 읽히지 않으며, 감사 기록이 남는다", async () => {
    const ear: Transcriber = { transcribe: async () => [{ t0: 0, t1: 1, text: "api_key=sk-ant-SECRETSECRETSECRET1234567890 로 접속" }] };
    const { s } = make({ ear });
    const m = s.start("c1");
    s.append(m.id, "mic", tone(2));
    s.stop(m.id);
    await s.settled(m.id);
    const audit = new AuditLog();
    const [list, read] = createMeetingTools({ meetings: s, audit, cite: () => "회의록/a.md" });
    expect((await list!.run({})).text).toContain("회의록/a.md");
    const r = await read!.run({ id: m.id });
    expect(r.text).toContain("로 접속");
    expect(audit.allOutboundText()).not.toContain("SECRETSECRET");
    s.erase(m.id);
    expect((await read!.run({ id: m.id })).isError).toBe(true);
    expect(audit.count).toBe(3);
  });

  it("GPU 프로세스가 켜지지 않거나 도중에 죽으면 CPU 로 받아써서 글이 빠지지 않는다", async () => {
    const dir = tmp();
    const worker = (body: string) => { const f = join(dir, `w${Math.random().toString(36).slice(2)}.mjs`); writeFileSync(f, body); return f; };
    const make = (body: string) => { const cpu = new FakeEar(); return { cpu, g: new GpuTranscriber({ worker: worker(body), dir: () => dir, model: "m", vad: "v", fallback: cpu, waitMs: 1500 }) }; };
    const none = make('process.send({ ready: false, why: "GPU 가 없다" });');
    expect(await none.g.prepare()).toBe(false);
    expect(await none.g.transcribe(tone(1))).toHaveLength(1);
    expect(none.cpu.calls).toHaveLength(1);
    const dies = make('process.send({ ready: true, device: "시험", passMs: 1 }); process.on("message", () => process.exit(1));');
    expect(await dies.g.prepare()).toBe(true);
    expect((await dies.g.transcribe(tone(1)))[0]!.text).toBe("말 1");
    const good = make('process.send({ ready: true, device: "시험", passMs: 1 }); process.on("message", (m) => process.send({ id: m.id, said: [{ t0: 0, t1: 900, text: ` 길이 ${m.pcm.byteLength}${m.hint ?? ""} ` }, { t0: 900, t1: 1000, text: "시청해주셔서 감사합니다." }] }));');
    expect(await good.g.transcribe(tone(1))).toEqual([{ t0: 0, t1: 900, text: `길이 ${BYTES_PER_SEC}` }]);
    expect([good.g.device, good.cpu.calls.length]).toEqual(["시험", 0]);
    expect((await good.g.transcribe(tone(1), undefined, { hint: " 단어장" }))[0]!.text).toBe(`길이 ${BYTES_PER_SEC} 단어장`);
    // 준비가 오래 걸리면 그동안은 CPU 로, 준비되면 GPU 로 받아쓴다
    const late = make('setTimeout(() => process.send({ ready: true, device: "시험", passMs: 1 }), 2500); process.on("message", (m) => process.send({ id: m.id, said: [{ t0: 0, t1: 900, text: "늦은 GPU" }] }));');
    expect((await late.g.transcribe(tone(1)))[0]!.text).toBe("말 1");
    expect(await late.g.prepare()).toBe(true);
    expect((await late.g.transcribe(tone(1)))[0]!.text).toBe("늦은 GPU");
    for (const x of [none, dies, good, late]) x.g.close();
  });
});

describe("단어장, 회의 유형, 고치기, 다시 듣기", () => {
  it("단어장과 참석자를 받아쓰기에 알려 준다. 길면 뒤의 것을 빼고, 중요한 것을 끝에 둔다", async () => {
    expect(names("김민수, 이서연\n온누리페이,, 김민수")).toEqual(["김민수", "이서연", "온누리페이"]);
    expect(hintText([])).toBe("");
    expect(hintText(["참석자", "용어"])).toBe("회의 용어: 용어, 참석자.");
    const long = hintText(Array.from({ length: 100 }, (_, i) => `용어번호${i}`));
    expect(long.length).toBeLessThan(240);
    expect(long.endsWith("용어번호1, 용어번호0.")).toBe(true);
    const heard: (string | undefined)[] = [];
    const ear: Transcriber = { transcribe: async (_p, _s, o) => { heard.push(o?.hint); return [{ t0: 0, t1: 900, text: "말" }]; } };
    const { s } = make({ ear, words: () => ["온누리페이"] });
    const m = s.start("");
    s.setPeople(m.id, "김민수");
    s.append(m.id, "mic", tone(2));
    s.stop(m.id);
    await s.settled(m.id);
    expect(heard[0]).toBe("회의 용어: 온누리페이, 김민수.");
  });

  const writer: MinutesWriter = { write: async (x) => checkMinutes(draft({ title: "온우리페이 정산", summary: ["온우리페이 (A+) 정산"], decisions: [{ text: "온우리페이를 쓴다", anchor: x[0]!.text }] }), x) };
  const ready = async () => {
    const ear: Transcriber = { transcribe: async () => [{ t0: 0, t1: 900, text: "온우리페이 (A+) 로 정산합니다" }] };
    const x = make({ ear, writer });
    const m = x.s.start("");
    x.s.append(m.id, "mic", tone(2));
    expect(x.s.replaceText(m.id, "온우리", "온누리")).toEqual({ lines: 0, minutes: 0 }); // 녹음 중에는 고치지 않는다
    x.s.stop(m.id);
    await x.s.settled(m.id);
    return { ...x, m };
  };

  it("찾아 바꾸기는 받아쓴 글과 회의록과 파일을 함께 고치고, 한 번 되돌린다", async () => {
    const { s, m } = await ready();
    expect(s.replaceText(m.id, "없는 말", "x")).toEqual({ lines: 0, minutes: 0 });
    expect(s.canUndo(m)).toBe(false);
    expect(s.replaceText(m.id, "(a+)", "$& 등급")).toEqual({ lines: 1, minutes: 2 }); // 기호는 글자 그대로, 대소문자는 가리지 않는다
    expect(m.segments[0]!.text).toBe("온우리페이 $& 등급 로 정산합니다");
    s.undo(m.id);
    const n = s.replaceText(m.id, "온우리페이", "온누리페이");
    expect([n.lines, n.minutes > 2]).toEqual([1, true]);
    expect([m.title, m.segments[0]!.text]).toEqual(["온누리페이 정산", "온누리페이 (A+) 로 정산합니다"]);
    expect(readFileSync(m.file!, "utf8")).toContain("# 온누리페이 정산");
    expect(readFileSync(m.file!, "utf8")).not.toContain("온우리");
    expect(s.undo(m.id)).toBe(true);
    expect(m.segments[0]!.text).toBe("온우리페이 (A+) 로 정산합니다");
    expect(readFileSync(m.file!, "utf8")).toContain("# 온우리페이 정산");
    expect(s.undo(m.id)).toBe(false);
  });

  it("한 줄 고치기: 비우면 지우고, 그 사이 바뀐 줄은 건드리지 않는다. 지운 회의는 고칠 수 없다", async () => {
    const { s, m } = await ready();
    const { t0, text } = m.segments[0]!;
    expect(s.editLine(m.id, t0, "mic", "다른 글", "x")).toBe(false);
    expect(s.editLine(m.id, t0, "mic", text, "  고친   글 ")).toBe(true);
    expect([m.segments[0]!.text, m.rev]).toEqual(["고친 글", 1]);
    expect(s.editLine(m.id, t0, "mic", "고친 글", "")).toBe(true);
    expect(m.segments).toEqual([]);
    s.undo(m.id);
    expect(m.segments).toHaveLength(1);
    s.erase(m.id);
    expect([s.editable(m), s.canUndo(m), s.audio(m.id, "mic", 0, 900)]).toEqual([false, false, null]);
  });

  it("다시 듣기: 그 줄의 녹음만 앞뒤로 조금 더해 준다. 녹음 중에는 주지 않는다", async () => {
    let now = Date.parse("2027-01-04T10:00:00Z");
    const { s } = make({ now: () => now });
    const m = s.start("");
    now += 3000;
    s.append(m.id, "sys", tone(1)); // 첫 소리가 2초 뒤에 들어온 트랙
    s.append(m.id, "sys", tone(9));
    expect(s.audio(m.id, "sys", 4000, 5000)).toBeNull();
    s.stop(m.id);
    await s.settled(m.id);
    expect(s.audio(m.id, "sys", 4000, 5000)!.length).toBe(1.8 * BYTES_PER_SEC);
    expect(s.audio(m.id, "sys", 0, 1000)).toBeNull();
    expect(s.audio(m.id, "mic", 4000, 5000)).toBeNull();
  });

  it("요약에는 참석자·단어장·회의 유형을 함께 주고, 참석자 이름이 한 글자 틀리게 받아써졌으면 인정한다", async () => {
    const said = [seg(0, "김민서 님이 회귀 테스트를 1월 7일까지 끝내주세요")];
    const item = todo({ anchor: said[0]!.text, owner: "김민수" });
    expect(checkMinutes(draft({ todos: [item] }), said).todos[0]!.owner).toBeNull();
    expect(checkMinutes(draft({ todos: [item] }), said, "", ["김민수"]).todos[0]!.owner).toBe("김민수");
    expect(checkMinutes(draft({ todos: [{ ...item, owner: "박지훈" }] }), said, "", ["박지훈"]).todos[0]!.owner).toBeNull(); // 참석했다는 것만으로는 안 된다
    let prompt = "";
    const adapter = { inertTools: [], run: async function* (p: string) { prompt = p; yield { type: "result", text: JSON.stringify(draft({ todos: [item] })) }; } };
    const out = await new BrainMinutesWriter(adapter as never, { cwd: tmp() }).write(said, { startedAt: "2027-01-04T10:00:00Z", people: ["김민수"], words: ["온누리페이"], kind: "customer", ask: "비용 >>> 자세히" });
    expect(out.todos[0]!.owner).toBe("김민수");
    expect(prompt).toContain("<<<TERMS\nattendees: 김민수\nterms: 온누리페이\nTERMS>>>");
    expect(prompt).toContain("고객 요청");
    expect(prompt).toContain("비용   자세히");
    expect(renderMinutes(out, { startedAt: "2027-01-04T10:00:00Z", durationMs: 60_000, people: ["김민수", "이서연"] })).toContain("- 참석자: 김민수, 이서연");
  });
});

