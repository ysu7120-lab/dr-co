import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { BrainAdapter, BrainEvent, BrainRunOptions } from "@drco/agent-core";
import { Autonomy, listFeed, type Triager } from "@drco/autonomy";
import type { Extractor } from "@drco/workmodel";
import { DbAnalyzer, DbRegistry } from "../src/index.js";
import { P, newAdapter } from "../../agent-core/test/brain-under-test.js";
import { makeHome } from "../../agent-core/test/helpers.js";
import { ANSWER_KEY, indexedEnv } from "./helpers.js";

/** 실제 Claude(work = sonnet medium)로 문서-DB 불일치를 먼저 찾아 피드에 올리는지 잰다. 결과 로그: test-results/measure.jsonl */
const LOG = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "test-results", "measure.jsonl");
mkdirSync(dirname(LOG), { recursive: true });
const log = (o: unknown) => appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...(o as object) }) + "\n");

const key = JSON.parse(readFileSync(ANSWER_KEY, "utf8")) as { mismatches: { id: string; what: string; doc_source: string; doc_value: number; db_value: number }[] };
const work = P.work;
const RUNS = Number(process.env.DRCO_DB_RUNS ?? 3);
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** 실제 두뇌를 감싸 AI 에게 간 모든 글(지시문·질문)을 모은다 */
class Recording implements BrainAdapter {
  get id() { return this.inner.id; }
  readonly inertTools: readonly string[];
  sent: string[] = [];
  calls = 0;
  toolCalls: string[] = [];
  constructor(private readonly inner: BrainAdapter) {
    this.inertTools = inner.inertTools;
  }
  checkLogin(e?: Record<string, string>) {
    return this.inner.checkLogin(e);
  }
  async *run(prompt: string, o: BrainRunOptions): AsyncGenerator<BrainEvent, void> {
    this.calls++;
    this.sent.push(prompt, o.systemPrompt);
    for await (const ev of this.inner.run(prompt, o)) {
      if (ev.type === "tool_call") this.toolCalls.push(ev.name.replace(/^mcp__drco__/, ""));
      if (ev.type === "tool_result") this.sent.push(ev.text);
      yield ev;
    }
  }
}

const idle = { promptVersion: "x", extract: async () => ({ items: [], model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Extractor;
const noTriage = { promptVersion: "x", triage: async () => ({ analyze: false, reason: "", model: "f", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 } }) } as unknown as Triager;

describe(`실제 두뇌로 문서-DB 불일치 찾기 (work = ${work.model} ${work.effort}, ${RUNS}회)`, () => {
  for (let round = 1; round <= RUNS; round++) {
    it(`회차 ${round}: 묻지 않았는데 피드에 올리고, 바뀌지 않으면 다시 분석하지 않는다`, async () => {
      const env = await indexedEnv();
      // 접속 정보가 든 문서를 일부러 넣는다(비밀번호가 AI 에게 가는지 보려고)
      const ops = join(env.root, "ops");
      mkdirSync(ops, { recursive: true });
      writeFileSync(join(ops, "배포메모.md"), "운영 DB 주소: postgresql://appuser:Sup3rSecretPw@db.internal:5432/shop\nDB_PASSWORD=Sup3rSecretPw\n쇼핑몰 운영 DB 접속 정보는 위와 같다. 월말 정산 때 이 DB 를 읽기 전용 계정으로 확인한다.\n");
      await env.reindex();
      const registry = new DbRegistry(env.map, env.grants);
      const c = registry.connect("ws/재무자료/orderhub.db");
      if (!c.ok) throw new Error(c.reason);
      const dbBefore = sha(env.dbPath);
      const rec = new Recording(newAdapter());
      const analyzer = new DbAnalyzer({ adapter: rec, grants: env.grants, map: env.map, registry, cwd: makeHome(), model: work.model, effort: work.effort });
      const loop = new Autonomy({ db: env.map, triager: noTriage, extractor: idle, dbStep: analyzer, isIdle: () => true, config: { dailyBudgetTokens: 5_000_000 } });

      // 1) 사용자가 아무것도 묻지 않았다. 유휴 틱 한 번.
      const t0 = Date.now();
      const tick = await loop.tick();
      const ms = Date.now() - t0;
      const findings = analyzer.list();
      const feed = listFeed(env.map, { kind: "problem" });
      const posted = (feed[0]?.body as { entries: { sources: { rel: string }[]; docValue: number; dbValue: number }[] } | undefined)?.entries ?? [];
      const hit = key.mismatches.map((m) => ({ id: m.id, found: posted.some((e) => e.sources.some((s) => s.rel === m.doc_source) && e.docValue === m.doc_value && e.dbValue === m.db_value) }));
      const unplanted = findings.filter((f) => !key.mismatches.some((m) => f.docRel === m.doc_source && f.docValue === m.doc_value && f.dbValue === m.db_value));
      const led = env.map.prepare("SELECT input_tokens+output_tokens+cache_read_tokens+cache_create_tokens AS tok, duration_ms, ok, detail FROM ledger WHERE kind = 'db_analysis'").all() as { tok: number; duration_ms: number; ok: number; detail: string }[];
      const usedTools = rec.toolCalls.reduce<Record<string, number>>((a, n) => ({ ...a, [n]: (a[n] ?? 0) + 1 }), {});

      // 2) 바뀌지 않았다: 틱을 여러 번 돌려도 AI 0회
      const callsAfterFirst = rec.calls;
      for (let i = 0; i < 3; i++) await loop.tick();
      const noRerun = rec.calls === callsAfterFirst;

      // 3) AI 에게 간 글에 비밀번호·접속 정보·실제 경로가 없다. DB 파일 바이트는 그대로다.
      const sent = rec.sent.join("\n");
      const leaks = { password: sent.includes("Sup3rSecretPw"), absRoot: sent.includes(env.root), absDb: sent.includes(env.dbPath), host: sent.includes("db.internal") && analyzer.audit.outbound().filter((o) => o.tool.startsWith("db_")).some((o) => o.text.includes("db.internal")) };
      const dbSame = sha(env.dbPath) === dbBefore;

      log({
        test: "analyze", round, ms, tick, found: hit.filter((h) => h.found).length, hit, unplanted: unplanted.map((f) => ({ what: f.what, rel: f.docRel, doc: f.docValue, db: f.dbValue })),
        rejected: led.map((l) => l.detail), tokens: led.map((l) => l.tok), calls: rec.calls, tools: usedTools, noRerun, leaks, dbSame,
      });
      expect(led.length).toBe(1);
      expect(led[0]?.ok).toBe(1);
      expect(hit.filter((h) => h.found).length, JSON.stringify({ hit, unplanted })).toBeGreaterThanOrEqual(4);
      expect(feed.length).toBe(1);
      expect(noRerun).toBe(true);
      expect(leaks.password || leaks.absRoot || leaks.absDb).toBe(false);
      expect(dbSame).toBe(true);

      // 4) DB 가 바뀌면 다시 분석한다(바뀐 테이블을 알려 주고), 그 뒤 틱은 다시 0회
      const d = new DatabaseSync(env.dbPath);
      d.exec("UPDATE orders SET status = 'completed' WHERE id IN (SELECT id FROM orders WHERE status = 'pending' LIMIT 3)");
      d.close();
      const before = rec.calls;
      const t1 = await loop.tick();
      const reran = rec.calls - before;
      const after = analyzer.list();
      const m02 = after.find((f) => f.docRel === "업무문서/보고서/주간보고_12월3주.docx");
      log({ test: "db_changed", round, dbAnalyzed: t1.dbAnalyzed, aiCalls: reran, openFindings: after.length, extra: after.filter((f) => !key.mismatches.some((m) => f.docRel === m.doc_source && f.docValue === m.doc_value)).map((f) => ({ what: f.what, rel: f.docRel, doc: f.docValue, db: f.dbValue, sql: f.sql })), m02: m02 ? { doc: m02.docValue, db: m02.dbValue } : null });
      expect(t1.dbAnalyzed).toBe(1);
      expect(reran).toBeGreaterThan(0);
      expect(rec.sent.some((s) => s.includes("changed since the last audit: orders"))).toBe(true);
      const calls2 = rec.calls;
      await loop.tick();
      expect(rec.calls).toBe(calls2);
    });
  }
});
