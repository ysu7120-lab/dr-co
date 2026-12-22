import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GrantStore } from "@drco/workspace";
import { classify, detectProjects, walkRoot, type FileKind } from "../src/index.js";
import type { DirInfo, FileInfo } from "../src/projects.js";
import { ANSWER_KEY, WORKSPACE_DIR } from "./helpers.js";

const f = (rel: string, mtimeMs = 1): FileInfo => ({ rel, ...classify(rel.split("/").pop() as string), mtimeMs });
const d = (rel: string, markers: string[] = []): DirInfo => ({ rel, markers });

describe("프로젝트 식별 규칙 (단위)", () => {
  it("표지가 있는 폴더는 코드 프로젝트다", () => {
    const p = detectProjects([d(""), d("app", ["package.json"])], [f("app/package.json"), f("app/index.js")], "root");
    expect(p.map((x) => [x.rel, x.kind])).toEqual([["app", "code"]]);
  });
  it("문서 3개 이상인 폴더는 문서 묶음, 2개는 아니다", () => {
    const p = detectProjects(
      [d(""), d("a"), d("b")],
      [f("a/1.md"), f("a/2.docx"), f("a/3.xlsx"), f("b/1.md"), f("b/2.md")],
      "root",
    );
    expect(p.map((x) => [x.rel, x.kind])).toEqual([["a", "documents"]]);
  });
  it("코드 프로젝트 안의 문서는 따로 묶음이 되지 않는다", () => {
    const p = detectProjects([d(""), d("app", [".git"]), d("app/docs")], [f("app/docs/1.md"), f("app/docs/2.md"), f("app/docs/3.md")], "root");
    expect(p.map((x) => x.rel)).toEqual(["app"]);
  });
  it("안쪽에 또 있으면 하위 프로젝트로 센다", () => {
    const p = detectProjects([d(""), d("mono", [".git"]), d("mono/pkg", ["package.json"])], [f("mono/pkg/a.js")], "root");
    expect(p.find((x) => x.rel === "mono/pkg")?.parent).toBe("mono");
  });
  it("코드 프로젝트가 섞인 상자 폴더는 아래 폴더를 따로 본다", () => {
    const p = detectProjects(
      [d(""), d("work"), d("work/code", ["package.json"]), d("work/papers")],
      [f("work/code/a.js"), f("work/papers/1.pdf"), f("work/papers/2.pdf"), f("work/papers/3.pdf")],
      "root",
    );
    expect(p.map((x) => [x.rel, x.kind]).sort()).toEqual([["work/code", "code"], ["work/papers", "documents"]]);
  });
  it("루트 자체에 표지가 있으면 루트가 프로젝트다", () => {
    const p = detectProjects([d("", ["go.mod"])], [f("main.go")], "root");
    expect(p.map((x) => x.rel)).toEqual([""]);
  });
  it("아무것도 없으면 프로젝트가 없다", () => {
    expect(detectProjects([d("")], [f("a.jpg")], "root")).toEqual([]);
  });
});

describe("기준 1: 시험용 워크스페이스의 프로젝트를 전부 식별한다", () => {
  const key = JSON.parse(readFileSync(ANSWER_KEY, "utf8")) as { projects: { path: string; kind: string }[] };
  const grants = new GrantStore();
  const root = grants.add(WORKSPACE_DIR);
  const dirs: DirInfo[] = [];
  const files: FileInfo[] = [];
  for (const ev of walkRoot(root, grants.excludes())) {
    if (ev.type === "dir") dirs.push({ rel: ev.rel, markers: ev.markers });
    if (ev.type === "file") files.push({ rel: ev.rel, ...classify(ev.name), mtimeMs: ev.mtimeMs });
  }
  const found = detectProjects(dirs, files, root.name);
  it("정답 3개를 모두 찾는다(종류까지 일치)", () => {
    expect(found.map((p) => ({ path: p.rel, kind: p.kind })).sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [...key.projects].map((p) => ({ path: p.path, kind: p.kind })).sort((a, b) => a.path.localeCompare(b.path)),
    );
  });
  it("정답에 없는 프로젝트를 만들지 않는다", () => {
    expect(found).toHaveLength(key.projects.length);
  });
  it("제외 폴더(node_modules, dist 등) 안의 것은 프로젝트로 보지 않는다", () => {
    expect(found.some((p) => /node_modules|dist/.test(p.rel))).toBe(false);
  });
});

describe("파일 종류 분류", () => {
  const cases: [string, FileKind][] = [
    ["a.md", "text"], ["a.py", "text"], [".gitignore", "text"], ["README", "text"], ["Makefile", "text"], ["noext", "other"], ["a.docx", "docx"], ["a.xlsx", "xlsx"], ["a.pptx", "pptx"], ["a.pdf", "pdf"],
    ["a.hwpx", "hwpx"], ["a.hwp", "hwp"], ["a.doc", "legacy_office"], ["a.db", "sqlite"], ["a.jpg", "image"], ["a.zip", "archive"], ["a.exe", "executable"], ["a.mp4", "media"],
  ];
  for (const [name, kind] of cases) it(`${name} → ${kind}`, () => expect(classify(name).kind).toBe(kind));
});
