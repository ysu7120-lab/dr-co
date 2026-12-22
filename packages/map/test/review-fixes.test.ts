import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GrantStore } from "@drco/workspace";
import { EXTRACTOR_VERSION, indexAll, openMap, search } from "../src/index.js";
import { put, tempRoot } from "./helpers.js";

describe("점검에서 찾아 고친 것: 색인", () => {
  it("허락을 거둔 폴더의 내용은 다음 색인에서 지도에서 사라지고, 삭제됨 변경으로 남는다", async () => {
    const a = tempRoot();
    const b = tempRoot();
    put(join(a, "회의록.md"), "알파 프로젝트 출시일은 3월 2일이다. ".repeat(10));
    put(join(b, "메모.md"), "베타 프로젝트 예산은 500만원이다. ".repeat(10));
    const grants = new GrantStore();
    const ga = grants.add(a);
    grants.add(b);
    const db = openMap(":memory:");
    await indexAll({ grants, db });
    expect(search(db, "알파 출시일").length).toBe(1);
    grants.remove(ga.id);
    await indexAll({ grants, db });
    expect(search(db, "알파 출시일")).toEqual([]);
    expect((db.prepare("SELECT count(*) n FROM files WHERE root_id = ?").get(ga.id) as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT count(*) n FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.root_id = ?").get(ga.id) as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT count(*) n FROM chunks").get() as { n: number }).n).toBeGreaterThan(0); // 남은 폴더는 그대로
    expect((db.prepare("SELECT kind FROM changes WHERE root_id = ? ORDER BY id DESC LIMIT 1").get(ga.id) as { kind: string }).kind).toBe("removed");
    expect(search(db, "베타 예산").length).toBe(1);
  });

  it("추출기 버전이 바뀌면 첫 폴더만이 아니라 모든 폴더를 다시 읽는다", async () => {
    const a = tempRoot();
    const b = tempRoot();
    put(join(a, "a.md"), "가나다라 문서 하나. ".repeat(10));
    put(join(b, "b.md"), "마바사아 문서 둘. ".repeat(10));
    const grants = new GrantStore();
    grants.add(a);
    grants.add(b);
    const db = openMap(":memory:");
    await indexAll({ grants, db });
    const same = await indexAll({ grants, db });
    expect(same.map((s) => s.unchanged)).toEqual([1, 1]);
    db.prepare("UPDATE meta SET value = 'old' WHERE key = 'extractor_version'").run();
    const again = await indexAll({ grants, db });
    expect(again.map((s) => s.unchanged)).toEqual([0, 0]); // 두 폴더 모두 다시 읽었다
    expect((db.prepare("SELECT value FROM meta WHERE key = 'extractor_version'").get() as { value: string }).value).toBe(EXTRACTOR_VERSION);
  });

  it("1MB 를 넘는 한글 UTF-8 문서도 글로 읽는다(앞부분만, 잘린 글자는 버린다)", async () => {
    const a = tempRoot();
    for (const pad of ["", "a", "ab"]) put(join(a, `큰문서${pad.length}.txt`), pad + "한글로만 채운 아주 긴 문서입니다 마지막검색어 ".repeat(60_000)); // 약 3.5MB, 잘리는 위치가 서로 다르다
    const grants = new GrantStore();
    grants.add(a);
    const db = openMap(":memory:");
    await indexAll({ grants, db });
    const rows = db.prepare("SELECT rel_path, status, reason, text_len FROM files ORDER BY rel_path").all() as { rel_path: string; status: string; reason: string | null; text_len: number }[];
    expect(rows.length).toBe(3);
    for (const r of rows) {
      expect(r.status, `${r.rel_path} ${r.reason}`).toBe("indexed");
      expect(r.text_len).toBeGreaterThan(100_000);
    }
  });

  it("확장자 없이 제외 이름을 가진 파일(secrets, private)은 색인하지 않는다", async () => {
    const a = tempRoot();
    put(join(a, "secrets"), "여기는 비밀 모음이다 고유낱말하나 ".repeat(10));
    put(join(a, "보통.txt"), "보통 문서다 고유낱말둘 ".repeat(10));
    const grants = new GrantStore();
    grants.add(a);
    const db = openMap(":memory:");
    await indexAll({ grants, db });
    expect((db.prepare("SELECT rel_path FROM files").all() as { rel_path: string }[]).map((r) => r.rel_path)).toEqual(["보통.txt"]);
    expect((db.prepare("SELECT count(*) n FROM chunks WHERE text LIKE '%비밀 모음%'").get() as { n: number }).n).toBe(0);
  });
});
