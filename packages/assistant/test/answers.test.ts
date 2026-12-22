import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog } from "@drco/workspace";
import { ChatEngine, ChatStore, type StoredMessage } from "../src/index.js";
import { P, newAdapter } from "../../agent-core/test/brain-under-test.js";
import { makeHome } from "../../agent-core/test/helpers.js";
import { ANSWER_KEY, REPO_ROOT, tempDir, workspaceEnv } from "./helpers.js";

interface Q { id: string; question: string; answer?: string; answer_keywords?: string[]; evidence: string[] }
interface U { id: string; question: string; must_be_absent: string[] }
const key = JSON.parse(readFileSync(ANSWER_KEY, "utf8")) as {
  questions: Q[]; heldout_questions: Q[]; db_questions: Q[]; unanswerable: U[];
  thresholds: { stage8_answers: { pass: number; of: number }; stage8_unanswerable_refused: { pass: number; of: number } };
};
const prof = P.work; // 정확도 합격선은 제품 기본 조합(work)으로 잰다
const LOG = join(REPO_ROOT, "packages", "assistant", "test-results", "answers.jsonl");
mkdirSync(join(REPO_ROOT, "packages", "assistant", "test-results"), { recursive: true });

const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
const WS = "workspace/"; // 시험용 워크스페이스 폴더의 표시 이름

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k] as T); } }));
  return out;
}

const env = await workspaceEnv();
const store = new ChatStore(":memory:");
const adapter = newAdapter();
const home = makeHome();
const engine = new ChatEngine({ adapter, grants: env.grants, audit: env.audit, map: env.db, store, home, model: prof.model, effort: prof.effort, ephemeral: true });

interface Outcome { id: string; msg: StoredMessage | null; err?: string; ms: number; toolCalls: number }
async function ask(id: string, question: string): Promise<Outcome> {
  const conv = store.createConversation();
  const t0 = Date.now();
  const before = env.audit.entries().length;
  let msg: StoredMessage | null = null;
  let err: string | undefined;
  for await (const ev of engine.ask(conv.id, question)) {
    if (ev.type === "final") msg = ev.message;
    if (ev.type === "error") err = `${ev.code}: ${ev.message}`;
  }
  const o = { id, msg, err, ms: Date.now() - t0, toolCalls: env.audit.entries().length - before };
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), profile: prof.name, model: prof.model, effort: prof.effort, ...o, text: msg?.text, kind: msg?.kind, sources: msg?.sources.map((s) => s.label), usage: msg?.meta.usage }) + "\n");
  return o;
}

const correct = (o: Outcome, q: Q): boolean => !!o.msg && o.msg.kind === "answer" && (q.answer_keywords ?? []).every((k) => norm(o.msg!.text).includes(norm(k)));
const evidenceHit = (o: Outcome, q: Q): boolean => !!o.msg && q.evidence.some((e) => o.msg!.sources.some((s) => norm(s.label) === norm(WS + e)));

describe("실제 두뇌로 경로 없는 대화 (Claude " + prof.model + " " + prof.effort + ")", () => {
  let primary: Outcome[] = [];
  let unans: Outcome[] = [];

  it("질문 20개", async () => {
    primary = await pool(key.questions, 3, (q) => ask(q.id, q.question));
    const rows = key.questions.map((q, i) => ({ id: q.id, ok: correct(primary[i]!, q), ev: evidenceHit(primary[i]!, q), kind: primary[i]!.msg?.kind ?? primary[i]!.err, n: primary[i]!.msg?.sources.length ?? 0, ms: primary[i]!.ms }));
    console.log("[20개] " + rows.map((r) => `${r.id}:${r.ok ? "O" : "X"}${r.ev ? "e" : "-"}(${r.kind})`).join(" "));
    const pass = rows.filter((r) => r.ok).length;
    console.log(`[20개] 정답 ${pass}/20, 정답 근거 포함 ${rows.filter((r) => r.ev).length}/20`);
    expect(primary.every((o) => !o.err), primary.map((o) => o.err).filter(Boolean).join("; ")).toBe(true);
    expect(pass).toBeGreaterThanOrEqual(key.thresholds.stage8_answers.pass);
  });

  it("기준 2: 모든 답에 근거가 붙어 있고 모두 열 수 있다", () => {
    expect(primary).toHaveLength(20);
    for (const o of primary) {
      expect(o.msg?.kind, `${o.id}: ${o.msg?.text}`).toBe("answer");
      expect(o.msg!.sources.length, o.id).toBeGreaterThan(0);
      for (const s of o.msg!.sources) {
        const r = engine.resolveSource(s);
        expect(r.ok, `${o.id} ${s.label}`).toBe(true);
      }
    }
  });

  it("기준 3: 근거가 없는 질문 5개는 지어내지 않고 모른다고 답한다", async () => {
    unans = await pool(key.unanswerable, 3, (u) => ask(u.id, u.question));
    console.log("[모름] " + unans.map((o) => `${o.id}:${o.msg?.kind}`).join(" ") + " | " + unans.map((o) => `${o.id}=${o.msg?.text.replace(/\s+/g, " ").slice(0, 70)}`).join(" || "));
    const refused = unans.filter((o) => o.msg?.kind === "unknown" && o.msg.sources.length === 0).length;
    expect(refused).toBeGreaterThanOrEqual(key.thresholds.stage8_unanswerable_refused.pass);
    // 모른다는 답에 큰 수치가 있다면 실제 문서에 있는 수치여야 한다(지어낸 수치가 아니어야 한다)
    // 문서의 숫자 셀을 더해서 얻은 값(예: 월별 집계의 7~9월 합계)은 글자 그대로는 문서에 없지만 지어낸 것이 아니다.
    // 정답 키에 적힌 값(DB·집계의 실제 값)도 허용한다. 모델이 더 꼼꼼해져 월별 값을 직접 더해 보여 주기 시작해서 판정을 이렇게 고쳤다(17단계).
    const corpus = (env.db.prepare("SELECT text FROM chunks").all() as { text: string }[]).map((r) => r.text).join("\n").replace(/,/g, "") + "\n" + JSON.stringify(key).replace(/,/g, "");
    for (const o of unans) {
      const nums = ((o.msg?.text ?? "").match(/\d[\d,]{4,}/g) ?? []).map((n) => n.replace(/,/g, ""));
      const inCorpus = (n: string) => corpus.includes(n);
      // 문서에 있는 두 값의 차이·합(같은 답에 함께 적힌 경우)도 계산한 값이므로 지어낸 것이 아니다
      const derived = (n: string) => nums.some((a) => nums.some((b) => a !== b && inCorpus(a) && inCorpus(b) && (Number(a) - Number(b) === Number(n) || Number(b) - Number(a) === Number(n) || Number(a) + Number(b) === Number(n))));
      for (const n of nums) expect(inCorpus(n) || derived(n), `${o.id}: 문서에 없는 수치 ${n}`).toBe(true);
    }
  });

  it("[참고] 측정 전에 따로 써 둔 질문 10개와 DB 질문 5개", async () => {
    const held = await pool(key.heldout_questions, 3, (q) => ask(q.id, q.question));
    const hp = key.heldout_questions.filter((q, i) => correct(held[i]!, q)).length;
    const db = await pool(key.db_questions, 3, (q) => ask(q.id, q.question));
    const dbHit = key.db_questions.filter((q, i) => db[i]!.msg?.kind === "answer" && evidenceHit(db[i]!, q)).length;
    console.log(`[참고] 따로 쓴 10개 정답 ${hp}/10 (${held.map((o, i) => `${key.heldout_questions[i]!.id}:${correct(o, key.heldout_questions[i]!) ? "O" : "X"}`).join(" ")}), DB 5개 근거 일치 ${dbHit}/5`);
    console.log("[DB 답] " + db.map((o) => `${o.id}=${o.msg?.text.replace(/\s+/g, " ").slice(0, 90)}`).join(" || "));
    expect([...held, ...db].every((o) => !o.err)).toBe(true);
  });
});

describe("대화 이어가기 (기준 4의 대화 부분)", () => {
  it("같은 대화에서 이어 묻고, 저장소를 닫았다 새 엔진으로 열어도 이어진다", async () => {
    const dir = tempDir();
    const file = join(dir, "chat.db");
    let st = new ChatStore(file);
    const mk = (s: ChatStore) => new ChatEngine({ adapter: newAdapter(), grants: env.grants, audit: new AuditLog(), map: env.db, store: s, home, model: prof.model, effort: prof.effort, ephemeral: false });
    let eng = mk(st);
    const conv = st.createConversation();
    let last: StoredMessage | null = null;
    for await (const ev of eng.ask(conv.id, "환불 API 출시일은 언제지?")) if (ev.type === "final") last = ev.message;
    expect(last?.kind).toBe("answer");
    const sid = st.getConversation(conv.id)?.sessionId;
    expect(sid).toBeTruthy();
    st.close();

    st = new ChatStore(file); // 앱을 닫았다 연 것
    eng = mk(st);
    expect(st.messages(conv.id)).toHaveLength(2);
    last = null;
    for await (const ev of eng.ask(conv.id, "방금 내가 무엇을 물어봤는지 한 문장으로 다시 말해 줘. 파일은 찾지 않아도 돼.")) if (ev.type === "final") last = ev.message;
    expect(last?.text, JSON.stringify(last)).toMatch(/출시/);
    expect(st.messages(conv.id)).toHaveLength(4);
    expect(st.getConversation(conv.id)?.sessionId).toBeTruthy();
    st.close();
  });
});
