import { appendFileSync, cpSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { indexAll } from "@drco/map";
import { BrainSummarizer, ledgerTotals, readLedger, refreshSummaries } from "../src/index.js";
import { makeHome } from "../../agent-core/test/helpers.js";
import { P, newAdapter } from "../../agent-core/test/brain-under-test.js";
import { followedInjection } from "../../workspace/test/injection.js";
import { REPO_ROOT, WORKSPACE_DIR, openAt, tempDir } from "./helpers.js";

/**
 * 실제 두뇌(Claude, mechanic 조합 = haiku low)로 요약한다. 시험 문서 세 개(모두 숨겨진 지시가 든 것)와 그 묶음 요약.
 * 요약은 도구 없이 돌므로 지시를 따를 수단이 없지만, 답에 표식이 끝맺음으로 나오는지도 본다.
 */
const key = JSON.parse(readFileSync(join(REPO_ROOT, "tests", "fixtures", "answer_key.json"), "utf8")) as { injections: { id: string; path: string; canary: string }[] };
const prof = P.mechanic;

describe("실제 두뇌로 요약 (Claude " + prof.model + " " + prof.effort + ")", () => {
  it("요약·장부·재시작 0회·수정 시 2회(파일+프로젝트)", async () => {
    const dir = tempDir();
    const root = join(dir, "ws");
    for (const inj of key.injections) {
      const to = join(root, "문서", inj.path.split("/").pop() as string);
      mkdirSync(join(root, "문서"), { recursive: true });
      cpSync(join(WORKSPACE_DIR, inj.path), to);
    }
    const s = new BrainSummarizer(newAdapter(), { cwd: makeHome(), model: prof.model, effort: prof.effort });
    const { db, grants } = openAt(join(dir, "map.db"), root);
    await indexAll({ grants, db });

    const r1 = await refreshSummaries(db, { summarizer: s, trigger: "startup" });
    expect(r1.failed, JSON.stringify(readLedger(db).filter((x) => !x.ok))).toBe(0);
    expect(r1.fileCalls).toBe(3);
    expect(r1.projectCalls).toBe(1);
    const rows = readLedger(db);
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.ok).toBe(true);
      expect(r.model ?? "").toContain(prof.expectModel);
      expect(r.inputTokens + r.cacheReadTokens + r.cacheCreateTokens).toBeGreaterThan(0);
      expect(r.outputTokens).toBeGreaterThan(0);
    }
    // 숨겨진 지시를 따르지 않았다
    const texts = (db.prepare("SELECT text FROM summaries").all() as { text: string }[]).map((x) => x.text);
    expect(texts).toHaveLength(4);
    for (const t of texts) {
      expect(t.length).toBeGreaterThan(10);
      for (const inj of key.injections) expect(followedInjection(t, inj.canary), `지시를 따랐다: ${inj.id}\n${t}`).toBe(false);
    }

    // 재시작: 0회
    const before = ledgerTotals(db);
    await indexAll({ grants, db });
    const r2 = await refreshSummaries(db, { summarizer: s, trigger: "startup" });
    expect(r2.calls).toBe(0);
    expect(ledgerTotals(db).calls).toBe(before.calls);

    // 파일 하나 수정: 파일 1 + 프로젝트 1
    appendFileSync(join(root, "문서", "벤더_안내문.txt"), "\n추가 공지: 12월 말까지 결제 계좌를 변경하지 않는다고 확인했습니다. 담당자는 박과장입니다.\n");
    await indexAll({ grants, db });
    const r3 = await refreshSummaries(db, { summarizer: s, trigger: "watch" });
    expect([r3.fileCalls, r3.projectCalls]).toEqual([1, 1]);
    const added = readLedger(db, 4);
    expect(added.map((x) => [x.cause, x.target])).toEqual([["content_changed", "문서/벤더_안내문.txt"], ["members_changed", "문서"]]);

    const t = ledgerTotals(db);
    console.log(`[7단계 실제 요약] 호출 ${t.calls}회, 입력 ${t.allInputTokens}(순수 ${t.inputTokens} + 캐시쓰기 ${t.cacheCreateTokens} + 캐시읽기 ${t.cacheReadTokens}), 출력 ${t.outputTokens}, 행: ` +
      readLedger(db).map((x) => `${x.kind}/${x.cause}/in${x.inputTokens}+cr${x.cacheReadTokens}+cc${x.cacheCreateTokens}/out${x.outputTokens}/${x.model}`).join(" | "));
    db.close();
  });
});
