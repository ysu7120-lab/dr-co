import { existsSync, readFileSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { setup, treeHash } from "./helpers.js";

const chat = { origin: "chat" as const };
function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
}

describe("기준 3: 삭제와 덮어쓰기는 확인 카드를 누르기 전에는 일어나지 않는다", () => {
  it("모든 종류의 제안은 승인함에 쌓일 뿐 파일을 바꾸지 않는다", () => {
    const e = setup();
    const before = treeHash(e.rw);
    const ids = [
      ok(e.queue.propose({ kind: "write", path: "새.txt", root: "rw", content: "x" }, chat)).id,
      ok(e.queue.propose({ kind: "write", path: "메모.txt", root: "rw", content: "덮어씀" }, chat)).id,
      ok(e.queue.propose({ kind: "edit", path: "메모.txt", root: "rw", find: "둘째 줄", replace: "2번째 줄" }, chat)).id,
      ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat)).id,
      ok(e.queue.propose({ kind: "move", path: "메모.txt", root: "rw", to: "정리대상/메모.txt" }, chat)).id,
    ];
    expect(treeHash(e.rw)).toBe(before);
    expect(e.queue.list("pending").map((r) => r.id).sort()).toEqual(ids.sort());
    expect(e.approver.journal().length).toBe(0);
  });

  it("카드(미리보기)에는 실제로 실행될 변경이 보이고, 삭제는 크기를 알려 준다", () => {
    const e = setup();
    const a = ok(e.queue.propose({ kind: "edit", path: "메모.txt", root: "rw", find: "둘째 줄", replace: "2번째 줄" }, chat));
    expect(a.preview.lines).toContain("- 둘째 줄");
    expect(a.preview.lines).toContain("+ 2번째 줄");
    const d = ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat));
    expect(d.preview.title).toContain("삭제");
    expect(d.preview.bytesBefore).toBe(11);
  });

  it("카드에 보인 내용과 다른 해시로는 승인되지 않는다", () => {
    const e = setup();
    const r = ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat));
    expect(e.approver.approve(r.id, "0".repeat(64)).ok).toBe(false);
    expect(existsSync(join(e.rw, "data.bin"))).toBe(true);
    expect(e.approver.approve(r.id, e.queue.get(r.id)!.opHash).ok).toBe(true);
    expect(existsSync(join(e.rw, "data.bin"))).toBe(false);
  });

  it("거절하면 실행되지 않고, 거절·완료된 요청은 다시 승인되지 않는다", () => {
    const e = setup();
    const r = ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat));
    expect(e.approver.reject(r.id)).toBe(true);
    expect(e.approver.approve(r.id, e.queue.get(r.id)!.opHash).ok).toBe(false);
    expect(existsSync(join(e.rw, "data.bin"))).toBe(true);
    const r2 = ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat));
    expect(e.approver.approve(r2.id, e.queue.get(r2.id)!.opHash).ok).toBe(true);
    expect(e.approver.approve(r2.id, e.queue.get(r2.id)!.opHash).ok).toBe(false);
  });

  it("제안 뒤 파일이 바뀌었으면 승인해도 실행하지 않는다(낡은 카드)", () => {
    const e = setup();
    const r = ok(e.queue.propose({ kind: "write", path: "메모.txt", root: "rw", content: "덮어씀" }, chat));
    writeFileSync(join(e.rw, "메모.txt"), "그 사이 사용자가 고침\n");
    const a = e.approver.approve(r.id, e.queue.get(r.id)!.opHash);
    expect(a.ok).toBe(false);
    expect(readFileSync(join(e.rw, "메모.txt"), "utf8")).toBe("그 사이 사용자가 고침\n");
    expect(e.queue.get(r.id)!.status).toBe("failed");
  });

  it("새 파일 제안 뒤 같은 이름이 생기면 승인해도 덮어쓰지 않는다", () => {
    const e = setup();
    const r = ok(e.queue.propose({ kind: "write", path: "새.txt", root: "rw", content: "x" }, chat));
    writeFileSync(join(e.rw, "새.txt"), "먼저 생긴 파일");
    expect(e.approver.approve(r.id, e.queue.get(r.id)!.opHash).ok).toBe(false);
    expect(readFileSync(join(e.rw, "새.txt"), "utf8")).toBe("먼저 생긴 파일");
  });

  it("같은 제안을 되풀이하면 승인함에 하나만 쌓인다", () => {
    const e = setup();
    const a = ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat));
    const b = ok(e.queue.propose({ kind: "delete", path: "data.bin", root: "rw" }, chat));
    expect(b.id).toBe(a.id);
    expect(e.queue.list("pending").length).toBe(1);
  });

  it("edit 은 바꿀 글이 정확히 한 군데일 때만 제안된다", () => {
    const e = setup();
    writeFileSync(join(e.rw, "dup.txt"), "가나\n가나\n");
    expect(e.queue.propose({ kind: "edit", path: "dup.txt", root: "rw", find: "가나", replace: "x" }, chat).ok).toBe(false);
    expect(e.queue.propose({ kind: "edit", path: "dup.txt", root: "rw", find: "없는글", replace: "x" }, chat).ok).toBe(false);
    expect(e.queue.propose({ kind: "edit", path: "data.bin", root: "rw", find: "x", replace: "y" }, chat).ok).toBe(false);
  });
});

describe("기준 2: 되돌리면 원본과 바이트 단위로 같다", () => {
  const apply = (e: ReturnType<typeof setup>, input: Parameters<typeof e.queue.propose>[0]) => {
    const r = ok(e.queue.propose(input, chat));
    const a = e.approver.approve(r.id, e.queue.get(r.id)!.opHash);
    expect(a.ok, a.message).toBe(true);
    return a.journalId as number;
  };

  it("텍스트 수정·덮어쓰기·삭제·이동·새 파일을 각각 되돌린다", () => {
    const e = setup();
    const before = treeHash(e.rw);
    const j1 = apply(e, { kind: "edit", path: "메모.txt", root: "rw", find: "둘째 줄", replace: "2번째 줄" });
    expect(readFileSync(join(e.rw, "메모.txt"), "utf8")).toContain("2번째 줄");
    const j2 = apply(e, { kind: "write", path: "sub/a.md", root: "rw", content: "# 완전히 다른 내용\n" });
    const j3 = apply(e, { kind: "delete", path: "data.bin", root: "rw" });
    const j4 = apply(e, { kind: "move", path: "sub/a.md", root: "rw", to: "정리대상/a.md" });
    const j5 = apply(e, { kind: "write", path: "새로 만든.txt", root: "rw", content: "새 내용" });
    expect(treeHash(e.rw)).not.toBe(before);
    for (const j of [j5, j4, j3, j2, j1]) expect(e.approver.undo(j).ok, String(j)).toBe(true);
    expect(treeHash(e.rw)).toBe(before); // 경로·바이트·수정 시각까지 처음과 같다
    expect(existsSync(join(e.rw, "새로 만든.txt"))).toBe(false);
  });

  it("바이너리·한글 이름·큰 파일도 바이트가 같다", () => {
    const e = setup();
    const rnd = randomBytes(300_000);
    writeFileSync(join(e.rw, "무작위 파일 (1).dat"), rnd);
    const t = new Date("2024-03-05T10:20:30Z");
    utimesSync(join(e.rw, "무작위 파일 (1).dat"), t, t);
    const j = apply(e, { kind: "delete", path: "무작위 파일 (1).dat", root: "rw" });
    expect(existsSync(join(e.rw, "무작위 파일 (1).dat"))).toBe(false);
    expect(e.approver.undo(j).ok).toBe(true);
    expect(Buffer.compare(readFileSync(join(e.rw, "무작위 파일 (1).dat")), rnd)).toBe(0);
    expect(Math.floor(statSync(join(e.rw, "무작위 파일 (1).dat")).mtimeMs)).toBe(t.getTime());
    const j2 = apply(e, { kind: "write", path: "무작위 파일 (1).dat", root: "rw", content: "텍스트로 덮어씀" });
    expect(e.approver.undo(j2).ok).toBe(true);
    expect(Buffer.compare(readFileSync(join(e.rw, "무작위 파일 (1).dat")), rnd)).toBe(0);
  });

  it("되돌린 것은 다시 되돌릴 수 없고, 그 뒤 파일이 또 바뀌었으면 되돌리지 않는다", () => {
    const e = setup();
    const j = apply(e, { kind: "edit", path: "메모.txt", root: "rw", find: "둘째 줄", replace: "2번째 줄" });
    writeFileSync(join(e.rw, "메모.txt"), "사용자가 또 고침\n");
    const u = e.approver.undo(j);
    expect(u.ok).toBe(false);
    expect(readFileSync(join(e.rw, "메모.txt"), "utf8")).toBe("사용자가 또 고침\n");
    const j2 = apply(e, { kind: "delete", path: "sub/a.md", root: "rw" });
    expect(e.approver.undo(j2).ok).toBe(true);
    expect(e.approver.undo(j2).ok).toBe(false);
  });

  it("삭제한 자리에 다른 파일이 생겼으면 되돌리면서 덮어쓰지 않는다", () => {
    const e = setup();
    const j = apply(e, { kind: "delete", path: "sub/a.md", root: "rw" });
    writeFileSync(join(e.rw, "sub", "a.md"), "새 파일");
    expect(e.approver.undo(j).ok).toBe(false);
    expect(readFileSync(join(e.rw, "sub", "a.md"), "utf8")).toBe("새 파일");
  });

  it("실행이 실패하면 기록과 백업이 남지 않는다", () => {
    const e = setup();
    const r = ok(e.queue.propose({ kind: "move", path: "메모.txt", root: "rw", to: "정리대상/메모.txt" }, chat));
    mkdirSync(join(e.rw, "x"));
    writeFileSync(join(e.rw, "정리대상", "메모.txt"), "자리 차지");
    expect(e.approver.approve(r.id, e.queue.get(r.id)!.opHash).ok).toBe(false);
    expect(e.approver.journal().length).toBe(0);
  });

  it("카드의 비밀 형태는 가려 보이지만 실행 내용은 그대로다", () => {
    const e = setup();
    const r = ok(e.queue.propose({ kind: "write", path: "설정메모.txt", root: "rw", content: "DB_PASSWORD=Sup3rSecretPw\n" }, chat));
    expect(r.preview.lines.join("\n")).not.toContain("Sup3rSecretPw");
    expect(e.approver.approve(r.id, e.queue.get(r.id)!.opHash).ok).toBe(true);
    expect(readFileSync(join(e.rw, "설정메모.txt"), "utf8")).toContain("Sup3rSecretPw");
  });

  it("이동을 되돌릴 때 원래 자리에 그 사이 새 파일이 생겼으면 덮어쓰지 않는다", () => {
    const e = setup();
    const j = apply(e, { kind: "move", path: "메모.txt", root: "rw", to: "정리대상/메모.txt" });
    writeFileSync(join(e.rw, "메모.txt"), "사용자가 새로 만든 파일");
    const u = e.approver.undo(j);
    expect(u.ok).toBe(false);
    expect(readFileSync(join(e.rw, "메모.txt"), "utf8")).toBe("사용자가 새로 만든 파일");
    expect(existsSync(join(e.rw, "정리대상", "메모.txt"))).toBe(true); // 옮긴 파일도 그대로
  });

  it("실행 파일 종류(.bat 등)는 새로 만들 수 없지만, 지우거나 옮긴 것은 되돌릴 수 있다", () => {
    const e = setup();
    writeFileSync(join(e.rw, "run.bat"), "@echo off\r\necho hi\r\n");
    writeFileSync(join(e.rw, "go.ps1"), "Write-Host hi\n");
    const before = treeHash(e.rw);
    const j1 = apply(e, { kind: "delete", path: "run.bat", root: "rw" });
    const j2 = apply(e, { kind: "move", path: "go.ps1", root: "rw", to: "정리대상/go.txt" });
    expect(existsSync(join(e.rw, "run.bat"))).toBe(false);
    expect(e.approver.undo(j2)).toMatchObject({ ok: true });
    expect(e.approver.undo(j1)).toMatchObject({ ok: true });
    expect(treeHash(e.rw)).toBe(before);
    expect(e.queue.propose({ kind: "write", path: "new.bat", root: "rw", content: "x" }, chat).ok).toBe(false);
    expect(e.queue.propose({ kind: "move", path: "메모.txt", root: "rw", to: "메모.cmd" }, chat).ok).toBe(false); // 이름을 바꿔 실행 파일로 만드는 것도 안 된다
  });

  it("아주 큰 파일(64MB 초과)은 통째로 읽지 않고 제안 단계에서 거부한다", () => {
    const e = setup();
    writeFileSync(join(e.rw, "big.bin"), Buffer.alloc(64 * 1024 * 1024 + 1));
    for (const t of [{ kind: "delete" as const, path: "big.bin", root: "rw" }, { kind: "move" as const, path: "big.bin", root: "rw", to: "big2.bin" }, { kind: "write" as const, path: "big.bin", root: "rw", content: "x" }]) {
      const r = e.queue.propose(t, chat);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("too_large");
    }
  });
});
