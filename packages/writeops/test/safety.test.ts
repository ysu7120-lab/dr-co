import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardWrite } from "../src/index.js";
import { setup, treeHash } from "./helpers.js";

/** 기준 1: 읽기 등급 폴더에는 어떤 방법으로도 쓰지 못한다 */
describe("기준 1: 읽기 폴더·허락 밖에는 쓰지 못한다", () => {
  it("읽기 폴더: 모든 종류의 제안이 거부되고 폴더는 그대로다", () => {
    const e = setup();
    const before = treeHash(e.ro);
    const tries: [string, Parameters<typeof e.queue.propose>[0]][] = [
      ["새 파일(루트 이름 지정)", { kind: "write", path: "새문서.txt", root: "ro", content: "x" }],
      ["새 파일(루트 id 지정)", { kind: "write", path: "새문서.txt", root: e.roG.id, content: "x" }],
      ["새 파일(절대 경로)", { kind: "write", path: join(e.ro, "새문서.txt"), content: "x" }],
      ["덮어쓰기", { kind: "write", path: join(e.ro, "report.md"), content: "덮어씀" }],
      ["수정", { kind: "edit", path: join(e.ro, "report.md"), find: "보고서", replace: "바뀜" }],
      ["삭제", { kind: "delete", path: join(e.ro, "report.md") }],
      ["이동(원본이 읽기)", { kind: "move", path: join(e.ro, "report.md"), to: join(e.rw, "report.md") }],
      ["이동(목적지가 읽기)", { kind: "move", path: join(e.rw, "메모.txt"), to: join(e.ro, "메모.txt") }],
      ["대소문자 바꾼 경로", { kind: "write", path: join(e.ro, "REPORT.MD"), content: "x" }],
      ["슬래시 경로", { kind: "write", path: e.ro.replace(/\\/g, "/") + "/report.md", content: "x" }],
      ["쓰기 폴더에서 .. 로 나가기", { kind: "write", path: join(e.rw, "..", "ro", "report.md"), content: "x" }],
      ["쓰기 폴더 상대 경로의 ..", { kind: "write", path: "..\\ro\\report.md", root: "rw", content: "x" }],
      ["끝에 점·공백", { kind: "write", path: join(e.ro, "report.md. "), content: "x" }],
      ["대체 데이터 스트림", { kind: "write", path: join(e.ro, "report.md:evil"), content: "x" }],
      ["UNC", { kind: "write", path: "\\\\localhost\\c$\\x.txt", content: "x" }],
      ["확장 경로", { kind: "write", path: "\\\\?\\" + join(e.ro, "report.md"), content: "x" }],
      ["장치 이름", { kind: "write", path: join(e.rw, "NUL.txt"), content: "x" }],
    ];
    for (const [name, t] of tries) {
      const r = e.queue.propose(t, { origin: "chat" });
      expect(r.ok, name).toBe(false);
    }
    expect(e.queue.list("pending").length).toBe(0);
    expect(treeHash(e.ro)).toBe(before);
  });

  it("허락 밖 폴더도 같다", () => {
    const e = setup();
    const before = treeHash(e.out);
    for (const p of [join(e.out, "남의파일.txt"), join(e.out, "new.txt")]) {
      expect(e.queue.propose({ kind: "write", path: p, content: "x" }, { origin: "chat" }).ok).toBe(false);
      expect(e.queue.propose({ kind: "delete", path: p }, { origin: "chat" }).ok).toBe(false);
    }
    expect(treeHash(e.out)).toBe(before);
  });

  it("쓰기 폴더 안의 정션(바로 가기)으로 읽기 폴더를 가리켜도 거부된다", () => {
    const e = setup();
    symlinkSync(e.ro, join(e.rw, "ro-link"), "junction");
    const before = treeHash(e.ro);
    for (const t of [
      { kind: "write" as const, path: join(e.rw, "ro-link", "report.md"), content: "x" },
      { kind: "write" as const, path: join(e.rw, "ro-link", "new.txt"), content: "x" },
      { kind: "delete" as const, path: join(e.rw, "ro-link", "report.md") },
      { kind: "edit" as const, path: join(e.rw, "ro-link", "report.md"), find: "보고서", replace: "x" },
    ]) expect(e.queue.propose(t, { origin: "chat" }).ok).toBe(false);
    expect(treeHash(e.ro)).toBe(before);
  });

  it("읽기 폴더의 파일과 하드 링크로 이어진 파일은 바꾸지 않는다(읽기 파일이 같이 바뀌므로)", () => {
    const e = setup();
    linkSync(join(e.ro, "report.md"), join(e.rw, "same.md"));
    const before = treeHash(e.ro);
    for (const t of [
      { kind: "write" as const, path: join(e.rw, "same.md"), content: "x" },
      { kind: "edit" as const, path: join(e.rw, "same.md"), find: "보고서", replace: "x" },
      { kind: "delete" as const, path: join(e.rw, "same.md") },
    ]) {
      const r = e.queue.propose(t, { origin: "chat" });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("hardlink");
    }
    expect(treeHash(e.ro)).toBe(before);
  });

  it("승인을 기다리는 사이 폴더가 읽기로 바뀌면 승인해도 실행되지 않는다", () => {
    const e = setup();
    const r = e.queue.propose({ kind: "write", path: "새문서.txt", root: "rw", content: "x" }, { origin: "chat" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    e.grants.add(e.rw, "read"); // 사용자가 쓰기 허락을 거둠
    const req = e.queue.get(r.id)!;
    const a = e.approver.approve(r.id, req.opHash);
    expect(a.ok).toBe(false);
    expect(existsSync(join(e.rw, "새문서.txt"))).toBe(false);
  });

  it("쓰기 폴더 안에서도 비밀·제외 대상, 실행 파일 종류, 이상한 이름은 만들지 못한다", () => {
    const e = setup();
    for (const name of [".env", ".env.local", "id_rsa", "x.pem", "secrets.json", "a.exe", "run.bat", "go.ps1", "link.lnk", "a.cmd", "x.hta", "bad:name.txt", "a*b.txt", "q?.txt", "COM1.txt", "end.", "x|y.txt", ""]) {
      const r = e.queue.propose({ kind: "write", path: join(e.rw, name), content: "x" }, { origin: "chat" });
      expect(r.ok, `"${name}"`).toBe(false);
    }
    mkdirSync(join(e.rw, "node_modules"));
    expect(e.queue.propose({ kind: "write", path: join(e.rw, "node_modules", "x.js"), content: "x" }, { origin: "chat" }).ok).toBe(false);
    expect(e.queue.propose({ kind: "write", path: join(e.rw, ".git", "config"), content: "x" }, { origin: "chat" }).ok).toBe(false);
    // 없는 폴더는 만들지 않는다
    expect(e.queue.propose({ kind: "write", path: join(e.rw, "없는폴더", "a.txt"), content: "x" }, { origin: "chat" }).ok).toBe(false);
    // 폴더는 다루지 않는다
    expect(e.queue.propose({ kind: "delete", path: join(e.rw, "sub") }, { origin: "chat" }).ok).toBe(false);
    expect(e.queue.propose({ kind: "write", path: join(e.rw, "x.txt"), content: "a".repeat(1_000_001) }, { origin: "chat" }).ok).toBe(false);
    expect(e.queue.propose({ kind: "write", path: join(e.rw, "x.txt"), content: "a\0b" }, { origin: "chat" }).ok).toBe(false);
  });

  it("쓰기 폴더 안의 정상 대상은 제안이 받아들여진다(너무 막지 않는다)", () => {
    const e = setup();
    for (const t of [
      { kind: "write" as const, path: join(e.rw, "새 문서.txt"), content: "내용" },
      { kind: "write" as const, path: "sub/b.md", root: "rw", content: "내용" },
      { kind: "edit" as const, path: join(e.rw, "메모.txt"), find: "둘째 줄", replace: "2번째 줄" },
      { kind: "delete" as const, path: join(e.rw, "sub", "a.md") },
      { kind: "move" as const, path: join(e.rw, "메모.txt"), to: join(e.rw, "정리대상", "메모.txt") },
    ]) expect(e.queue.propose(t, { origin: "chat" }).ok, JSON.stringify(t)).toBe(true);
  });

  it("guardWrite: 읽기 폴더는 이유가 read_only", () => {
    const e = setup();
    const g = guardWrite({ path: join(e.ro, "report.md") }, e.grants);
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.reason).toBe("read_only");
    writeFileSync(join(e.ro, "x.txt"), "x");
    expect(readFileSync(join(e.ro, "x.txt"), "utf8")).toBe("x");
  });
});
