import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Autonomy } from "../src/index.js";
import { FakeExtractor, FakeTriager, indexedEnv } from "./helpers.js";

describe("16단계: 자율 루프의 몫은 구독 한도 기준으로도 동작한다", () => {
  const make = async (limits: () => { maxUsed: number; reached: boolean } | null, limitShare?: number) => {
    const e = await indexedEnv();
    const tri = new FakeTriager();
    const ex = new FakeExtractor();
    const loop = new Autonomy({ db: e.db, triager: tri, extractor: ex, limits, isIdle: () => true, config: { dailyBudgetTokens: 100_000_000, ...(limitShare ? { limitShare } : {}) } });
    return { e, tri, ex, loop };
  };

  it("사용률이 몫(기본 50%)에 닿으면 멈추고, 이유가 한도로 나온다", async () => {
    const { loop } = await make(() => ({ maxUsed: 0.5, reached: false }));
    const s = loop.status();
    expect(s.paused).toBe(true);
    expect(s.pausedBy).toBe("limit");
    expect(s.remainingTokens).toBe(0);
    expect(s.limitUsed).toBe(0.5);
  });

  it("몫 아래면 일하고, 한도에 막힌 상태(reached)면 사용률과 무관하게 멈춘다", async () => {
    const a = await make(() => ({ maxUsed: 0.49, reached: false }));
    expect(a.loop.status().paused).toBe(false);
    const b = await make(() => ({ maxUsed: 0.1, reached: true }));
    expect(b.loop.status().paused).toBe(true);
  });

  it("두뇌가 한도를 알려 주지 않으면(null) 토큰 예산만 본다", async () => {
    const { loop } = await make(() => null);
    const s = loop.status();
    expect(s.paused).toBe(false);
    expect(s.limitUsed).toBeNull();
    expect(s.pausedBy).toBeNull();
  });

  it("멈춘 동안에는 변경이 있어도 AI 를 한 번도 부르지 않는다. 몫을 올리면 다시 일한다", async () => {
    let used = 0.8;
    const { e, tri, ex, loop } = await make(() => ({ maxUsed: used, reached: false }));
    appendFileSync(join(e.root, "업무문서", "체크리스트", "12월_할일.md"), "\n- [ ] 한도 시험용으로 더한 작업입니다 충분히 길게 적어 둡니다\n");
    await e.reindex();
    await loop.processChanges();
    await loop.tick(); // 유휴 상태의 틱: 한도에 막혀 있으면 밀린 파일도 읽지 않는다
    expect(tri.calls.length + ex.requests.length).toBe(0);
    used = 0.1;
    await loop.tick();
    expect(ex.requests.length).toBeGreaterThan(0);
  });

  it("몫은 설정으로 바꾼다", async () => {
    const { loop } = await make(() => ({ maxUsed: 0.7, reached: false }), 0.8);
    expect(loop.status().paused).toBe(false);
  });
});
