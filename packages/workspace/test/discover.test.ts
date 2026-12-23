import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GrantStore, defaultPlaces, discoverWorkFolders } from "../src/index.js";

const OLD = new Date(Date.now() - 800 * 86_400_000);
function pc(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), "drco-discover-")));
}
function file(dir: string, name: string, old = false): void {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, "x");
  if (old) utimesSync(p, OLD, OLD);
}
const names = (l: { name: string }[]) => l.map((f) => f.name).sort();

describe("일하는 폴더 자동 찾기", () => {
  it("최근에 문서나 프로젝트가 움직인 폴더만 고르고, 사용자가 고르지 않아도 된다", async () => {
    const root = pc();
    for (const n of ["계약서.docx", "견적.xlsx", "보고.pptx", "회의록.md"]) file(join(root, "업무", "2026"), n);
    file(join(root, "코드", "api"), "package.json");
    file(join(root, "코드", "api", "src"), "index.ts");
    for (const n of ["a.docx", "b.xlsx", "c.pdf", "d.hwp"]) file(join(root, "옛자료"), n, true);
    for (const n of ["1.jpg", "2.png", "3.mp4"]) file(join(root, "사진"), n);
    for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(root, "Downloads"), n);
    for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(root, ".숨김"), n);
    const r = await discoverWorkFolders({ places: [{ path: root, mode: "children", skip: ["downloads"] }] });
    expect(names(r)).toEqual(["업무", "코드"]);
    expect(r.find((f) => f.name === "업무")?.reason).toContain("최근 바뀐 문서 4개");
    expect(r.find((f) => f.name === "코드")?.reason).toContain("프로젝트 1개");
  });

  it("비밀이 모이는 폴더와 의존성 폴더 안의 파일은 세지 않는다", async () => {
    const root = pc();
    for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(root, "금고", "secrets"), n);
    for (const n of ["a.md", "b.md", "c.md"]) file(join(root, "금고", "node_modules", "x"), n);
    for (const n of ["a.md", "b.md", "c.md"]) file(join(root, "금고", ".ssh"), n);
    expect(await discoverWorkFolders({ places: [{ path: root, mode: "children" }] })).toEqual([]);
  });

  it("이미 허락했거나 사용자가 뺀 폴더는 다시 내놓지 않는다", async () => {
    const root = pc();
    for (const d of ["가", "나", "다"]) for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(root, d), n);
    const r = await discoverWorkFolders({ places: [{ path: root, mode: "children" }], skip: [join(root, "가"), join(root, "나").toUpperCase()] });
    expect(names(r)).toEqual(["다"]);
  });

  it("바깥 폴더가 뽑히면 그 안쪽 폴더는 따로 두지 않고, 개수 한도를 지킨다", async () => {
    const root = pc();
    for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(root, "문서", "프로젝트"), n);
    const r = await discoverWorkFolders({ places: [{ path: join(root, "문서"), mode: "self" }, { path: join(root, "문서"), mode: "children" }] });
    expect(r.map((f) => f.path)).toEqual([join(root, "문서")]);

    const many = pc();
    for (let i = 0; i < 12; i++) for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(many, `팀${i}`), n);
    expect((await discoverWorkFolders({ places: [{ path: many, mode: "children" }] })).length).toBe(8);
    expect((await discoverWorkFolders({ places: [{ path: many, mode: "children" }], limit: 3 })).length).toBe(3);
  });

  it("없는 곳·읽을 수 없는 곳은 조용히 건너뛴다", async () => {
    const root = pc();
    expect(await discoverWorkFolders({ places: [{ path: join(root, "없음"), mode: "children" }, { path: join(root, "없음2"), mode: "self" }] })).toEqual([]);
  });

  it("살펴볼 곳: 바탕 화면·문서·OneDrive 는 그대로, 사용자 폴더와 드라이브는 바로 아래 폴더를 본다", () => {
    const p = defaultPlaces({ USERPROFILE: "C:\\Users\\kim", OneDrive: "C:\\Users\\kim\\OneDrive" }, ["C:", "D:"]);
    expect(p.filter((x) => x.mode === "self").map((x) => x.path)).toEqual(["C:\\Users\\kim\\Desktop", "C:\\Users\\kim\\Documents", "C:\\Users\\kim\\OneDrive"]);
    const kids = p.filter((x) => x.mode === "children");
    expect(kids.map((x) => x.path)).toEqual(["C:\\Users\\kim", "C:\\", "D:\\"]);
    expect(kids[0]?.skip).toEqual(expect.arrayContaining(["appdata", "downloads", "pictures", "onedrive*"]));
    expect(kids[1]?.skip).toEqual(expect.arrayContaining(["windows", "program files", "users"]));
  });

  it("찾은 폴더는 허락 규칙을 그대로 통과해야 한다(드라이브·시스템·사용자 폴더 전체는 여전히 허락되지 않는다)", async () => {
    const root = pc();
    for (const n of ["a.docx", "b.docx", "c.docx"]) file(join(root, "업무"), n);
    const [f] = await discoverWorkFolders({ places: [{ path: root, mode: "children" }] });
    const s = new GrantStore();
    expect(s.add(f!.path).access).toBe("read");
    expect(() => s.add("C:\\")).toThrow();
    expect(() => s.add(process.env.USERPROFILE as string)).toThrow();
  });
});
