import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSource, listItems, refreshWorkModel, type ExtractedItem } from "../src/index.js";
import { FakeExtractor, copyWorkspace, indexed } from "./helpers.js";

describe("점검에서 찾아 고친 것: 일 모델", () => {
  it("해가 바뀐 뒤에도 연도 없이 적힌 기한(12/23까지)이 빠지지 않는다", () => {
    const chunks = [{ loc: "줄 1-3", text: "# 할 일\n- [ ] 계약 갱신 초안 검토 (12/23까지)\n" }];
    const item: ExtractedItem = { kind: "todo", text: "계약 갱신 초안 검토", owner: null, due: "2026-12-23", status: "open", flow: "계약", anchor: "- [ ] 계약 갱신 초안 검토 (12/23까지)", dueAnchor: null };
    expect(checkSource(item, chunks, 2026).due).toBe("2026-12-23");
    const next = checkSource(item, chunks, 2027); // 2027년 1월에 다시 확인
    expect(next.due).toBe("2026-12-23");
    expect(next.flags.join()).not.toContain("기한을 원문에서 확인하지 못해");
    // 원문에 없는 날짜는 여전히 뺀다
    expect(checkSource({ ...item, due: "2026-12-30" }, chunks, 2027).due).toBeNull();
  });

  it("한 문서에 같은 글이 한쪽은 [ ], 한쪽은 [x] 로 있으면 한 항목으로 합치되 완료 주장이 묻히지 않는다", async () => {
    const env = copyWorkspace();
    writeFileSync(join(env.root, "업무문서", "체크리스트", "두번.md"), "# 1부\n\n- [ ] 사용 설명서 문서 업데이트\n\n# 2부\n\n- [x] 사용 설명서 문서 업데이트\n\n충분히 긴 문서가 되도록 덧붙인 문장입니다. 이 문서는 시험용입니다.\n");
    const { db } = await indexed(env.root);
    await refreshWorkModel(db, { extractor: new FakeExtractor(), today: "2026-12-21" });
    const it = listItems(db).filter((i) => i.text === "사용 설명서 문서 업데이트");
    expect(it.length).toBe(1);
    expect(it[0]!.sources.length).toBe(2);
    expect(it[0]!.status).toBe("claimed_unverified"); // 완료 주장이 있으므로 검증 대상이다(그냥 open 으로 남지 않는다)
  });

  it("같은 파일의 추출이 계속 실패하면 하루 세 번까지만 부른다", async () => {
    const env = copyWorkspace();
    const { db } = await indexed(env.root);
    class Failing extends FakeExtractor {
      override async extract(req: Parameters<FakeExtractor["extract"]>[0]) {
        if (req.path.endsWith("README.md")) { this.requests.push(req); throw new Error("해석 실패"); }
        return super.extract(req);
      }
    }
    const ex = new Failing();
    for (let i = 0; i < 6; i++) await refreshWorkModel(db, { extractor: ex, today: "2026-12-21" });
    expect(ex.requests.filter((r) => r.path.endsWith("README.md")).length).toBe(3);
  });
});
