import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BYTES_PER_SEC, FRAME, endpoint, levels, voiceThreshold } from "./pcm.js";
import { MEETING_KINDS, renderMinutes, type MeetingKind, type Minutes, type MinutesWriter } from "./minutes.js";
import { hintText, names, type SpokenText, type Transcriber } from "./transcribe.js";

/** mic: 내 마이크. sys: 컴퓨터에서 나는 소리(화상회의 상대방) */
export type TrackName = "mic" | "sys";
export type MeetingState = "recording" | "transcribing" | "writing" | "done" | "error";

export interface Segment {
  /** 회의 시작부터 센 ms */
  t0: number;
  t1: number;
  track: TrackName;
  text: string;
}
interface Track {
  /** 회의 시작 뒤 이 트랙의 첫 소리가 들어온 시각(ms) */
  offsetMs: number;
  bytes: number;
  /** 여기까지 받아썼다 */
  cursor: number;
}
export interface Meeting {
  id: string;
  convId: string;
  messageId: number | null;
  title: string;
  startedAt: string;
  durationMs: number;
  state: MeetingState;
  tracks: Partial<Record<TrackName, Track>>;
  segments: Segment[];
  minutes: Minutes | null;
  /** 만든 회의록 파일 */
  file: string | null;
  error: string | null;
  /** 녹음과 받아쓴 글을 지웠다(회의록 파일은 남는다) */
  erased: boolean;
  /** 녹음 소리 파일이 남아 있는가 */
  audio: boolean;
  // 아래는 옛 기록에는 없다
  /** 사용자가 직접 쓴 메모 */
  notes?: string;
  /** 사용자가 제목을 고쳤다: 회의록을 (다시) 만들어도 이 제목을 쓴다 */
  titleEdited?: boolean;
  /** 우리가 마지막으로 쓴 회의록 파일의 해시. 파일이 이것과 다르면 밖에서 고친 것이라 덮어쓰지 않는다 */
  fileHash?: string;
  /** 파일을 그대로 두었거나 새로 만든 까닭 */
  fileNote?: string | null;
  /** 참석자(쉼표로 적은 그대로). 받아쓰기와 요약이 이 표기를 따른다 */
  people?: string;
  /** 회의 유형과 요약에 바라는 점 */
  kind?: MeetingKind;
  ask?: string;
  /** 받아쓴 글을 고칠 때마다 오른다(화면이 다시 읽는다) */
  rev?: number;
}
/** 아직 바뀔 수 있는 임시 글. 저장하지 않고 segments 에도 넣지 않는다 */
export interface Interim {
  track: TrackName;
  t0: number;
  text: string;
}
/** 임시로 받아쓴 구간(바이트)과 그 결과. 그 뒤로 말이 더 없으면 확정할 때 그대로 쓴다 */
interface Heard {
  from: number;
  to: number;
  said: SpokenText[];
}

export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

/** 사람과 AI 가 읽는 받아쓴 글. 컴퓨터 소리도 녹음했을 때만 나/상대방을 나눠 적는다. */
export function transcriptText(segs: Segment[]): string {
  const two = segs.some((s) => s.track === "sys");
  return segs.map((s) => `[${clock(s.t0)}] ${two ? (s.track === "mic" ? "나: " : "상대방: ") : ""}${s.text}`).join("\n");
}

const grams = (t: string): string[] => { const f = t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); return Array.from({ length: Math.max(0, f.length - 1) }, (_, i) => f.slice(i, i + 2)); };

/** 시간 순으로 세우고, 스피커 소리가 마이크로 다시 들어가 두 번 받아써진 말은 상대방 쪽만 남긴다 */
export function cleanSegments(segs: Segment[]): Segment[] {
  const sys = segs.filter((s) => s.track === "sys");
  return segs
    .filter((s) => {
      if (s.track !== "mic" || sys.length === 0) return true;
      const g = grams(s.text);
      if (g.length < 5) return true;
      const near = new Set(sys.filter((o) => o.t0 < s.t1 + 1500 && o.t1 > s.t0 - 1500).flatMap((o) => grams(o.text)));
      return g.filter((x) => near.has(x)).length / g.length < 0.7;
    })
    .sort((a, b) => a.t0 - b.t0 || a.track.localeCompare(b.track));
}

export interface MeetingDeps {
  /** 녹음과 진행 상태를 두는 앱 데이터 폴더 */
  dir: string;
  /** 회의록 파일을 두는 폴더(사용자가 보는 곳) */
  outDir: string;
  transcriber: Transcriber;
  writer: MinutesWriter;
  onChange?: (m: Meeting) => void;
  /** 회의록 파일이 만들어졌다 */
  onDone?: (m: Meeting) => void;
  now?: () => number;
  /** 회의 중 받아쓰기의 끊는 기준: 말이 멈춘 길이, 쉬지 않고 말할 때 끊는 길이, 임시 글을 내기 시작하는 길이 */
  live?: { pauseMs?: number; maxSeconds?: number; interimSeconds?: number };
  /** 녹음 소리 보관 기간(일) */
  keepAudioDays?: number;
  /** 사용자의 단어장 */
  words?: () => string[];
}

/** 밀렸거나 녹음이 끝난 뒤에 한 번에 받아쓰는 길이(프레임). 모델이 한 번에 듣는 30초 안 */
const LONG = 280;
/** 회의 중 받아쓰기가 실패하면 이만큼 뒤에 다시 한다 */
const RETRY_MS = 10_000;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const key = (m: Meeting, t: TrackName) => `${m.id}/${t}`;

/** 회의 하나의 처음부터 끝: 녹음 → 받아쓰기(회의 중에도 계속) → 회의록 → 파일. 앱이 꺼져도 다음에 켤 때 이어서 끝낸다. */
export class MeetingService {
  private readonly all = new Map<string, Meeting>();
  private readonly busy = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private closed = false;
  /** 마지막으로 고치기 전 상태(한 번 되돌리기). 앱을 끄면 사라진다 */
  private readonly before = new Map<string, { segments: Segment[]; minutes: Minutes | null; title: string }>();
  /** 트랙별 0.1초마다의 소리 크기(말이 멈추는 곳을 찾는다) */
  private readonly loud = new Map<string, number[]>();
  private readonly heard = new Map<string, Heard>();
  private readonly failedAt = new Map<string, number>();
  /** 마지막 받아쓰기에 걸린 시간. 말보다 훨씬 느린 PC 에서는 임시 글을 내지 않는다 */
  private lastPassMs = 0;
  /** GPU 처럼 바로 받아쓰는 PC: 말하는 동안 글을 따라 올리고, 말이 끝나면 곧바로 확정한다 */
  private get quick(): boolean { return this.lastPassMs < 1000; }

  constructor(private readonly d: MeetingDeps) {
    mkdirSync(d.dir, { recursive: true });
    for (const id of readdirSync(d.dir)) {
      const f = join(d.dir, id, "meeting.json");
      if (!existsSync(f)) continue;
      try { const m = JSON.parse(readFileSync(f, "utf8")) as Meeting; if (m.id === id) this.all.set(id, m); } catch { /* 깨진 기록은 건너뛴다 */ }
    }
    this.dropOldAudio();
  }

  private now(): number { return this.d.now?.() ?? Date.now(); }
  get(id: string): Meeting | null { return this.all.get(id) ?? null; }
  list(): Meeting[] { return [...this.all.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
  active(): Meeting | null { return this.list().find((m) => m.state === "recording") ?? null; }
  /** 받아쓴 비율(0~1) */
  progress(m: Meeting): number {
    const ts = Object.values(m.tracks);
    const total = ts.reduce((n, t) => n + t.bytes, 0);
    return total ? ts.reduce((n, t) => n + t.cursor, 0) / total : 1;
  }
  /** 지금 듣고 있는 말의 임시 글 */
  interim(m: Meeting): Interim[] {
    return (["mic", "sys"] as const).flatMap((track) => {
      const t = m.tracks[track];
      const h = this.heard.get(key(m, track));
      if (!t || !h || h.from !== t.cursor || !h.said.length) return [];
      return [{ track, t0: Math.round(t.offsetMs + (h.from / BYTES_PER_SEC) * 1000 + (h.said[0] as SpokenText).t0), text: h.said.map((s) => s.text).join(" ") }];
    });
  }

  /** convId 가 비어 있으면 대화 없이 회의 화면에서 시작한 회의 */
  start(convId: string): Meeting {
    if (this.active()) throw new Error("이미 녹음 중인 회의가 있습니다.");
    const at = new Date(this.now());
    const id = `m${at.getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const m: Meeting = { id, convId, messageId: null, title: "회의", startedAt: at.toISOString(), durationMs: 0, state: "recording", tracks: {}, segments: [], minutes: null, file: null, error: null, erased: false, audio: true, notes: "" };
    mkdirSync(join(this.d.dir, id), { recursive: true });
    this.all.set(id, m);
    this.changed(m);
    return m;
  }
  setMessage(id: string, messageId: number): void {
    const m = this.must(id);
    m.messageId = messageId;
    this.save(m);
  }
  setConversation(id: string, convId: string, messageId: number): void {
    const m = this.must(id);
    m.convId = convId;
    this.setMessage(id, messageId);
  }

  /** 화면에서 온 소리 조각을 바로 파일에 붙인다. 앱이 갑자기 꺼져도 여기까지는 남는다. */
  append(id: string, track: TrackName, pcm: Buffer): void {
    const m = this.must(id);
    if (m.state !== "recording" || pcm.length === 0 || pcm.length % 2) return;
    const elapsed = this.now() - Date.parse(m.startedAt);
    const isNew = !m.tracks[track];
    const t = (m.tracks[track] ??= { offsetMs: Math.max(0, Math.round(elapsed - (pcm.length / BYTES_PER_SEC) * 1000)), bytes: 0, cursor: 0 });
    appendFileSync(this.audioFile(m, track), pcm);
    t.bytes += pcm.length;
    m.durationMs = Math.max(m.durationMs, t.offsetMs + Math.round((t.bytes / BYTES_PER_SEC) * 1000));
    if (isNew) this.save(m);
    const failed = this.failedAt.get(id);
    if (failed === undefined || this.now() - failed >= RETRY_MS) this.pump(m);
  }

  /** 녹음을 끝낸다. 남은 받아쓰기와 회의록 작성은 뒤에서 이어진다. */
  stop(id: string): void {
    const m = this.must(id);
    if (m.state !== "recording") return;
    m.state = "transcribing";
    this.changed(m);
    this.pump(m);
  }

  /** 실패한 곳부터 다시 한다 */
  retry(id: string): void {
    const m = this.must(id);
    if (m.state !== "error" || m.erased) return;
    m.state = "transcribing";
    m.error = null;
    this.changed(m);
    this.pump(m);
  }

  /** 받아쓴 글과 메모로 회의록을 다시 만든다. 실패하면 지금 회의록이 그대로 남는다 */
  regenerate(id: string): void {
    const m = this.must(id);
    if (m.state !== "done" || m.erased) return;
    m.state = "writing";
    m.error = null;
    this.changed(m);
    this.pump(m);
  }

  setNotes(id: string, notes: string): void {
    this.edit(this.must(id), (m) => { m.notes = String(notes).slice(0, 20_000); });
  }
  setTitle(id: string, title: string): void {
    this.changed(this.edit(this.must(id), (m) => {
      const v = String(title).replace(/\s+/g, " ").trim().slice(0, 60);
      m.titleEdited = v !== "";
      m.title = v || "회의";
      if (m.minutes) m.minutes.title = m.title;
    }));
  }
  setTodo(id: string, index: number, done: boolean): void {
    this.changed(this.edit(this.must(id), (m) => {
      const x = m.minutes?.todos[index];
      if (x) x.done = done;
    }));
  }
  setPeople(id: string, people: string): void {
    this.changed(this.edit(this.must(id), (m) => { m.people = String(people).slice(0, 1000); }));
  }
  setStyle(id: string, kind: string, ask: string): void {
    const m = this.must(id);
    m.kind = Object.hasOwn(MEETING_KINDS, kind) ? (kind as MeetingKind) : "general";
    m.ask = String(ask).replace(/\s+/g, " ").trim().slice(0, 500);
    this.changed(m);
  }

  /** 받아쓴 글은 회의가 다 끝난 뒤에만 고친다(받아쓰는 중에 줄이 바뀌지 않게) */
  editable(m: Meeting): boolean { return (m.state === "done" || m.state === "error") && !m.erased; }
  canUndo(m: Meeting): boolean { return this.editable(m) && this.before.has(m.id); }
  /** 한 줄 고치기. 비우면 그 줄을 지운다 */
  editLine(id: string, t0: number, track: TrackName, was: string, text: string): boolean {
    const m = this.must(id);
    const i = this.editable(m) ? m.segments.findIndex((s) => s.t0 === t0 && s.track === track && s.text === was) : -1;
    const next = String(text).replace(/\s+/g, " ").trim().slice(0, 2000);
    if (i < 0 || next === was) return false;
    this.remember(m);
    if (next) (m.segments[i] as Segment).text = next;
    else m.segments.splice(i, 1);
    this.touched(m);
    return true;
  }
  /** 받아쓴 글과 회의록에서 한 번에 바꾼다(메모는 사용자가 쓴 글이라 그대로 둔다) */
  replaceText(id: string, find: string, to: string): { lines: number; minutes: number } {
    const m = this.must(id);
    const none = { lines: 0, minutes: 0 };
    const what = String(find).trim().slice(0, 100);
    const next = String(to).trim().slice(0, 100);
    if (!what || what === next || !this.editable(m)) return none;
    const re = new RegExp(what.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    const n = { ...none };
    const swap = (text: string, at: "lines" | "minutes"): string => text.replace(re, () => { n[at]++; return next; });
    const has = (t: string) => { re.lastIndex = 0; return re.test(t); };
    const x = m.minutes;
    const written = x ? [x.title, ...x.summary, ...x.topics.flatMap((t) => [t.title, ...t.points]), ...[...x.decisions, ...x.todos, ...x.open].flatMap((i) => [i.text, i.quote ?? ""]), ...x.todos.map((t) => t.owner ?? "")] : [];
    if (![...m.segments.map((s) => s.text), ...written].some(has)) return none;
    this.remember(m);
    for (const s of m.segments) s.text = swap(s.text, "lines").trim();
    m.segments = m.segments.filter((s) => s.text);
    this.edit(m, (mm) => {
      const d = mm.minutes;
      if (!d) return;
      const w = (t: string) => swap(t, "minutes");
      d.title = w(d.title);
      mm.title = d.title;
      d.summary = d.summary.map(w);
      for (const t of d.topics) { t.title = w(t.title); t.points = t.points.map(w); }
      for (const i of [...d.decisions, ...d.todos, ...d.open]) { i.text = w(i.text); if (i.quote) i.quote = w(i.quote); }
      for (const t of d.todos) if (t.owner) t.owner = w(t.owner);
    });
    this.touched(m);
    return n;
  }
  undo(id: string): boolean {
    const m = this.must(id);
    const was = this.before.get(id);
    if (!was || !this.editable(m)) return false;
    this.before.delete(id);
    this.edit(m, (mm) => {
      mm.segments = was.segments;
      mm.title = was.title;
      // 그 뒤에 한 체크는 그대로 둔다
      mm.minutes = was.minutes && { ...was.minutes, todos: was.minutes.todos.map((t, i) => ({ ...t, done: mm.minutes?.todos[i]?.done })) };
    });
    this.touched(m);
    return true;
  }
  /** 한 줄의 녹음 소리(16kHz 16비트 모노). 앞뒤로 조금 더 담는다. 없으면 null */
  audio(id: string, track: TrackName, t0: number, t1: number): Buffer | null {
    const m = this.must(id);
    const t = m.tracks[track];
    if (!t || !m.audio || m.erased || m.state === "recording" || !existsSync(this.audioFile(m, track))) return null;
    const at = (ms: number) => Math.min(t.bytes, Math.max(0, Math.round(((ms - t.offsetMs) / 1000) * BYTES_PER_SEC) & ~1));
    const from = at(t0 - 300);
    const to = Math.min(at(t1 + 500), from + 60 * BYTES_PER_SEC);
    return to > from ? this.read(m, track, from, to) : null;
  }

  /** 복사해 갈 마크다운. 회의록이 아직 없으면 메모와 받아쓴 글 */
  markdown(id: string): string {
    const m = this.must(id);
    if (m.minutes) return this.render(m);
    const notes = m.notes?.trim();
    return [`# ${m.title}`, "", ...(notes ? ["## 메모", "", notes, ""] : []), "## 받아쓴 글", "", transcriptText(cleanSegments(m.segments)), ""].join("\n");
  }

  /** 앱을 켰을 때: 끊긴 회의를 찾아 이어서 끝낸다 */
  resume(): number {
    let n = 0;
    for (const m of this.all.values()) {
      if (m.state !== "recording" && m.state !== "transcribing" && m.state !== "writing") continue;
      // 마지막 저장 뒤에 붙은 소리까지 센다
      for (const k of ["mic", "sys"] as const) {
        const t = m.tracks[k];
        const f = this.audioFile(m, k);
        if (t && existsSync(f)) { t.bytes = statSync(f).size & ~1; m.durationMs = Math.max(m.durationMs, t.offsetMs + Math.round((t.bytes / BYTES_PER_SEC) * 1000)); }
      }
      m.state = "transcribing";
      n++;
      this.changed(m);
      this.pump(m);
    }
    return n;
  }

  /** 녹음과 받아쓴 글을 지운다. 회의록 파일은 사용자의 문서이므로 건드리지 않는다. */
  erase(id: string): void {
    const m = this.must(id);
    if (m.state !== "done" && m.state !== "error") return;
    this.dropAudio(m);
    m.segments = [];
    if (m.minutes) for (const x of [...m.minutes.decisions, ...m.minutes.todos, ...m.minutes.open]) x.quote = null;
    m.erased = true;
    this.before.delete(m.id);
    this.changed(m);
  }

  /** 지금 도는 작업이 끝날 때까지 기다린다(시험용) */
  async settled(id: string): Promise<void> {
    while (this.busy.has(id)) await this.busy.get(id);
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
    for (const m of this.all.values()) if (m.state === "recording") this.save(m);
  }

  // ── 안쪽 ──
  private must(id: string): Meeting {
    const m = this.all.get(id);
    if (!m) throw new Error("회의를 찾을 수 없습니다.");
    return m;
  }
  private audioFile(m: Meeting, t: TrackName): string { return join(this.d.dir, m.id, `${t}.pcm`); }
  private save(m: Meeting): void {
    const f = join(this.d.dir, m.id, "meeting.json");
    writeFileSync(`${f}.tmp`, JSON.stringify(m));
    renameSync(`${f}.tmp`, f);
  }
  private changed(m: Meeting): void {
    this.save(m);
    this.d.onChange?.(m);
  }

  private remember(m: Meeting): void {
    this.before.set(m.id, structuredClone({ segments: m.segments, minutes: m.minutes, title: m.title }));
  }
  private touched(m: Meeting): void {
    m.rev = (m.rev ?? 0) + 1;
    this.changed(m);
  }

  private pump(m: Meeting): void {
    if (this.busy.has(m.id) || this.closed) return;
    const p = this.work(m)
      .catch((e: unknown) => {
        if (this.closed) return; // 끄는 중: 상태를 그대로 두고 다음에 켤 때 잇는다
        m.error = e instanceof Error ? e.message : String(e);
        this.failedAt.set(m.id, this.now());
        // 회의 중 받아쓰기가 한 번 실패해도 녹음은 계속한다. 끝난 뒤 처음부터 남은 곳을 다시 받아쓴다.
        // 다시 만들기가 실패하면 있던 회의록이 그대로 남는다.
        if (m.state === "writing" && m.minutes && m.file) m.state = "done";
        else if (m.state !== "recording") m.state = "error";
        this.changed(m);
      })
      .finally(() => {
        this.busy.delete(m.id);
        // 실패를 처리하는 사이 녹음이 끝났으면 남은 일을 잇는다
        if (!this.closed && m.state === "transcribing") this.pump(m);
      });
    this.busy.set(m.id, p);
  }

  private async work(m: Meeting): Promise<void> {
    await null; // 한꺼번에 들어온 소리 조각은 모아서 본다
    while (m.state === "recording" || m.state === "transcribing") {
      if (this.closed) return;
      const live = m.state === "recording";
      if (await this.confirm(m, live)) continue;
      if (!live) break;
      // 확정할 것이 없을 때만 임시 글을 낸다: 받아쓰기가 말보다 느리면 임시 글부터 건너뛴다
      if (!(await this.guess(m))) return;
    }
    if (this.closed) return;
    if (m.state === "transcribing") m.segments = cleanSegments(m.segments);
    if (m.segments.length === 0 && !m.notes?.trim()) throw new Error("녹음에서 말소리를 찾지 못했습니다. 마이크가 맞는지 확인해 주세요.");
    const again = m.minutes !== null && m.file !== null;
    m.state = "writing";
    this.changed(m);
    const x = await this.d.writer.write(m.segments, { startedAt: m.startedAt, notes: m.notes ?? "", people: names(m.people ?? ""), words: this.d.words?.() ?? [], kind: m.kind ?? "general", ask: m.ask ?? "" }, this.abort.signal);
    this.before.delete(m.id); // 새로 쓴 회의록 위에 옛 상태를 되돌리지 않는다
    // 그 사이 사용자가 고친 제목·체크는 지금 값을 따른다
    const before = again ? this.render(m) : null;
    const done = new Set((m.minutes?.todos ?? []).filter((t) => t.done).map((t) => t.text.replace(/\s+/g, "")));
    for (const t of x.todos) if (done.has(t.text.replace(/\s+/g, ""))) t.done = true;
    if (m.titleEdited) x.title = m.title;
    m.title = x.title;
    m.minutes = x;
    m.error = null;
    if (again) this.syncFile(m, before, true);
    else m.file = this.writeFile(m);
    m.state = "done";
    this.forget(m);
    this.changed(m);
    this.d.onDone?.(m);
  }

  private tracksByBacklog(m: Meeting): [TrackName, Track][] {
    return (Object.entries(m.tracks) as [TrackName, Track][]).filter(([, t]) => t.bytes - t.cursor >= 2).sort((a, b) => b[1].bytes - b[1].cursor - (a[1].bytes - a[1].cursor));
  }

  /** 말이 멈춘 곳(또는 너무 길어진 곳)까지 받아써서 확정한다. 한 것이 있으면 true */
  private async confirm(m: Meeting, live: boolean): Promise<boolean> {
    const max = Math.round((this.d.live?.maxSeconds ?? 12) * 10);
    for (const [name, t] of this.tracksByBacklog(m)) {
      const lv = this.levelsOf(m, name, t);
      const from = Math.floor(t.cursor / FRAME);
      if (lv.length <= from) {
        if (live) continue;
        t.cursor = t.bytes;
        return true;
      }
      const thr = voiceThreshold(lv.slice(Math.max(0, from - 100), from + 300));
      const behind = t.bytes - t.cursor > max * 2 * FRAME;
      const e = endpoint(lv, from, { thr, pause: Math.round((this.d.live?.pauseMs ?? (this.quick ? 500 : 700)) / 100), force: live ? max : LONG, max: !live || behind ? LONG : max, flush: !live });
      const at = (f: number) => (!live && f >= lv.length ? t.bytes : f * FRAME);
      if (e.cut === null) {
        if (e.skip <= from) continue;
        t.cursor = at(e.skip);
        return true;
      }
      if (e.skip > from) t.cursor = at(e.skip);
      const to = at(e.cut);
      // 0.1초짜리 잡음 하나는 말이 아니다. 말이 없는 조각은 모델을 돌리지 않는다(지어낸 말을 막고 전기도 아낀다)
      if (lv.slice(e.skip, e.cut).filter((v) => v >= thr).length >= 2) {
        const h = this.heard.get(key(m, name));
        const same = h && h.from === t.cursor && !lv.slice(Math.min(h.to, to) / FRAME, Math.ceil(Math.max(h.to, to) / FRAME)).some((v) => v >= thr);
        const said = same ? h.said : await this.hear(m, name, t.cursor, to);
        const base = t.offsetMs + (t.cursor / BYTES_PER_SEC) * 1000;
        for (const s of said) m.segments.push({ t0: Math.round(base + s.t0), t1: Math.round(base + s.t1), track: name, text: s.text });
      }
      t.cursor = to;
      this.heard.delete(key(m, name));
      this.failedAt.delete(m.id);
      m.error = null;
      this.changed(m);
      return true;
    }
    return false;
  }

  /** 아직 끝나지 않은 말을 임시로 받아쓴다. 한 것이 있으면 true */
  private async guess(m: Meeting): Promise<boolean> {
    const max = this.d.live?.maxSeconds ?? 12;
    if (this.lastPassMs > max * 1000) return false;
    const min = (this.d.live?.interimSeconds ?? (this.quick ? 0.5 : 2)) * BYTES_PER_SEC;
    const stale = ([name, t]: [TrackName, Track]) => t.bytes - Math.max(t.cursor, this.heard.get(key(m, name))?.to ?? 0);
    for (const [name, t] of this.tracksByBacklog(m).sort((a, b) => stale(b) - stale(a))) {
      const pending = t.bytes - t.cursor;
      // 곧 확정될 만큼 길어졌으면 임시 글로 확정을 늦추지 않는다
      if (pending < min || pending > (this.quick ? max : max - 3) * BYTES_PER_SEC) continue;
      const lv = this.levelsOf(m, name, t);
      const from = Math.floor(t.cursor / FRAME);
      const thr = voiceThreshold(lv.slice(Math.max(0, from - 100)));
      const h = this.heard.get(key(m, name));
      const prev = h && h.from === t.cursor ? h.to / FRAME : null;
      // 처음은 말이 0.8초, 그 뒤로는 새 말이 0.5초 쌓였을 때. 빠른 PC 에서는 더 자주, 그리고 말이 멈추자마자(0.2초) 낸다
      const fresh = lv.slice(prev ?? from).filter((v) => v >= thr).length;
      const paused = lv.length >= 2 && lv.slice(-2).every((v) => v < thr);
      const need = this.quick ? (paused ? (prev === null ? 2 : 1) : prev === null ? 5 : 4) : prev === null ? 8 : 5;
      if (fresh < need) continue;
      const to = lv.length * FRAME;
      const said = await this.hear(m, name, t.cursor, to, true);
      this.heard.set(key(m, name), { from: t.cursor, to, said });
      this.d.onChange?.(m);
      return true;
    }
    return false;
  }

  private async hear(m: Meeting, name: TrackName, from: number, to: number, interim = false): Promise<SpokenText[]> {
    const pcm = this.read(m, name, from, to);
    if (pcm.length === 0) throw new Error("녹음 파일을 읽지 못했습니다.");
    const t0 = Date.now();
    const hint = hintText([...names(m.people ?? ""), ...(this.d.words?.() ?? [])]);
    const said = await this.d.transcriber.transcribe(pcm, this.abort.signal, hint ? { interim, hint } : { interim });
    this.lastPassMs = Date.now() - t0;
    return said;
  }
  private read(m: Meeting, name: TrackName, from: number, to: number): Buffer {
    const b = Buffer.alloc(Math.max(0, to - from));
    const fd = openSync(this.audioFile(m, name), "r");
    try { return b.subarray(0, readSync(fd, b, 0, b.length, from) & ~1); } finally { closeSync(fd); }
  }
  /** 파일에 붙은 만큼 소리 크기를 잰다(앱을 다시 켠 뒤에는 처음부터 한 번) */
  private levelsOf(m: Meeting, name: TrackName, t: Track): number[] {
    const a = this.loud.get(key(m, name)) ?? [];
    this.loud.set(key(m, name), a);
    const end = Math.floor(t.bytes / FRAME);
    while (a.length < end) {
      const part = levels(this.read(m, name, a.length * FRAME, Math.min(end, a.length + 600) * FRAME));
      if (part.length === 0) break;
      for (const v of part) a.push(v);
    }
    return a;
  }
  private forget(m: Meeting): void {
    for (const k of ["mic", "sys"] as const) { this.loud.delete(key(m, k)); this.heard.delete(key(m, k)); }
    this.failedAt.delete(m.id);
  }

  private render(m: Meeting): string {
    return renderMinutes(m.minutes as Minutes, { startedAt: m.startedAt, durationMs: m.durationMs, notes: m.notes, people: names(m.people ?? "") });
  }
  /** 사용자가 앱에서 고친 것을 저장하고, 우리가 쓴 그대로인 회의록 파일에만 반영한다 */
  private edit(m: Meeting, change: (m: Meeting) => void): Meeting {
    const before = m.state === "done" && m.minutes && m.file ? this.render(m) : null;
    const note = m.fileNote;
    change(m);
    if (before !== null) this.syncFile(m, before, false);
    this.save(m);
    if (m.fileNote !== note) this.d.onChange?.(m);
    return m;
  }
  /** `before` 는 바꾸기 전 내용. again 은 회의록을 다시 만든 경우(고친 파일은 두고 새 파일을 만든다) */
  private syncFile(m: Meeting, before: string | null, again: boolean): void {
    const text = this.render(m);
    if (text === before && !again) return;
    let now: string | null = null;
    try { now = readFileSync(m.file as string, "utf8"); } catch { /* 옮기거나 지웠다 */ }
    if (now === null) {
      if (again) { m.file = this.writeFile(m); m.fileNote = null; }
      return;
    }
    if (m.fileHash ? sha(now) === m.fileHash : now === before) {
      try {
        writeFileSync(`${m.file}.tmp`, text);
        renameSync(`${m.file}.tmp`, m.file as string);
        m.fileHash = sha(text);
        m.fileNote = null;
      } catch { m.fileNote = "회의록 파일을 고치지 못했습니다(다른 프로그램이 열고 있을 수 있습니다)."; }
    } else if (again) {
      m.file = this.writeFile(m);
      m.fileNote = "회의록 파일을 밖에서 고치셔서, 그 파일은 두고 새 파일로 저장했습니다.";
    } else m.fileNote = "회의록 파일을 밖에서 고치셔서 파일은 그대로 두었습니다. 바꾼 내용은 앱에만 저장됩니다.";
  }

  private writeFile(m: Meeting): string {
    mkdirSync(this.d.outDir, { recursive: true });
    const d = new Date(m.startedAt);
    const p = (n: number) => String(n).padStart(2, "0");
    const safe = m.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 50) || "회의";
    const stem = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())} ${safe}`;
    const text = this.render(m);
    for (let i = 1; ; i++) {
      const f = join(this.d.outDir, `${stem}${i > 1 ? ` (${i})` : ""}.md`);
      try { writeFileSync(f, text, { flag: "wx" }); m.fileHash = sha(text); return f; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i > 50) throw e; }
    }
  }

  private dropAudio(m: Meeting): void {
    for (const k of ["mic", "sys"] as const) { try { unlinkSync(this.audioFile(m, k)); } catch { /* 없으면 그만 */ } }
    m.audio = false;
  }
  /** 회의록까지 끝난 회의의 녹음 소리는 보관 기간이 지나면 지운다 */
  private dropOldAudio(): void {
    const old = this.now() - (this.d.keepAudioDays ?? 7) * 86_400_000;
    for (const m of this.all.values()) if (m.state === "done" && m.audio && Date.parse(m.startedAt) < old) { this.dropAudio(m); this.save(m); }
  }
}
