import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Autonomy, FAILED_CALL_TOKENS, getState } from "../src/index.js";
import { FakeExtractor, FakeTriager, indexedEnv } from "./helpers.js";

describe("점검에서 찾아 고친 것: 자율 루프", () => {
  it("틱이 도는 중에 들어온 변경 처리는 버려지지 않고 이어서 돈다(결과도 제 것이다)", async () => {
    const e = await indexedEnv();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const slowStep = { run: async () => { await gate; return { analyzed: 0, aiCalls: 0, posts: [] }; } };
    const loop = new Autonomy({ db: e.db, triager: new FakeTriager(), extractor: new FakeExtractor(), dbStep: slowStep, isIdle: () => false, config: { dailyBudgetTokens: 10_000_000 } });
    const tick = loop.tick(); // DB 단계에서 멈춰 있다
    const changes = loop.processChanges(); // 그 사이 변경 처리 요청
    release();
    const [t, c] = await Promise.all([tick, changes]);
    expect(t).toHaveProperty("briefingPrepared");
    expect(c).toHaveProperty("files"); // 틱의 결과가 아니라 변경 처리의 결과다
    expect(c.nothing).toBe(false);
    expect(Number(getState(e.db, "last_change_run"))).toBeGreaterThan(0); // 실제로 처리됐다
    // 같은 종류가 줄에 서 있으면 합쳐진다(밀려 쌓이지 않는다)
    const a = loop.tick();
    const b = loop.tick();
    const c2 = loop.tick();
    expect(b).toBe(c2);
    await Promise.all([a, b, c2]);
  });

  it("실패한 호출도 예산에 센다(쓴 토큰을 모르므로 어림값으로)", async () => {
    const e = await indexedEnv();
    const loop = new Autonomy({ db: e.db, triager: new FakeTriager(), extractor: new FakeExtractor(), config: { dailyBudgetTokens: FAILED_CALL_TOKENS * 3 } });
    const ins = e.db.prepare("INSERT INTO ledger (at, trigger_kind, kind, root_id, target, cause, key, ok, error) VALUES (?, 'auto-idle', 'extract', '', 'x', 'new_file', ?, 0, '실패')");
    for (let i = 0; i < 3; i++) ins.run(new Date().toISOString(), `h${i}`);
    expect(loop.status().spentTokens).toBe(FAILED_CALL_TOKENS * 3);
    expect(loop.status().paused).toBe(true);
  });

  it("같은 파일이 계속 실패하면 하루 세 번까지만 부르고, 뒤의 다른 파일로 넘어간다", async () => {
    const e = await indexedEnv();
    class Failing extends FakeExtractor {
      override async extract(req: Parameters<FakeExtractor["extract"]>[0]) {
        if (req.path.endsWith("12월_할일.md")) { this.requests.push(req); throw new Error("해석 실패"); }
        return super.extract(req);
      }
    }
    appendFileSync(join(e.root, "업무문서", "체크리스트", "12월_할일.md"), "\n- [ ] 새로 더한 일 하나\n"); // 가장 최근에 바뀐 파일 = 가장 먼저 읽힌다
    await e.reindex();
    const ex = new Failing();
    const loop = new Autonomy({ db: e.db, triager: new FakeTriager(), extractor: ex, isIdle: () => true, config: { dailyBudgetTokens: 100_000_000, backfillPerTick: 1 } });
    for (let i = 0; i < 8; i++) await loop.tick();
    const bad = ex.requests.filter((r) => r.path.endsWith("12월_할일.md")).length;
    expect(bad).toBe(3);
    expect(ex.requests.length - bad).toBeGreaterThanOrEqual(4); // 막히지 않고 다른 파일을 읽었다
  });
});
