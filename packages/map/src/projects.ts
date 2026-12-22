import type { FileKind } from "./extract/index.js";

export interface DirInfo {
  rel: string;
  markers: string[];
}
export interface FileInfo {
  rel: string;
  kind: FileKind;
  ext: string;
  mtimeMs: number;
}
export interface Project {
  rel: string;
  name: string;
  kind: "code" | "documents";
  markers: string[];
  parent: string | null;
  fileCount: number;
  docCount: number;
  lastMtimeMs: number;
}

const DOC_KINDS = new Set<FileKind>(["docx", "xlsx", "pptx", "pdf", "hwpx", "hwp", "legacy_office", "sqlite"]);
const DOC_TEXT_EXT = new Set(["md", "markdown", "txt", "csv", "tsv", "rst"]);
export const isDocument = (f: { kind: FileKind; ext: string }): boolean => DOC_KINDS.has(f.kind) || (f.kind === "text" && DOC_TEXT_EXT.has(f.ext));

/** 문서 묶음으로 보려면 최소 이 개수의 문서가 있어야 한다(규칙은 구현 전에 정했다). */
export const MIN_DOCS_FOR_COLLECTION = 3;

const parentOf = (rel: string): string => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
const inside = (rel: string, dir: string): boolean => (dir === "" ? true : rel === dir || rel.startsWith(dir + "/"));

/**
 * 프로젝트를 찾는다.
 *  - 코드 프로젝트: 프로젝트 표지(.git, package.json, pyproject.toml ...)가 있는 폴더. 안쪽에 또 있으면 하위 프로젝트로 센다.
 *  - 문서 묶음: 코드 프로젝트 밖의 폴더로, 문서(Office·PDF·HWP·DB·md·txt·csv)가 3개 이상이고 안에 코드 프로젝트가 없는 것.
 *    안에 코드 프로젝트가 섞인 폴더는 묶음이 아니라 상자로 보고 아래 폴더를 따로 판단한다.
 *  - 루트 자체는 표지가 있을 때만 프로젝트다.
 */
export function detectProjects(dirs: DirInfo[], files: FileInfo[], rootName: string): Project[] {
  const codeRoots = dirs.filter((d) => d.markers.length > 0).map((d) => d.rel).sort((a, b) => a.length - b.length);
  const projects: Project[] = [];
  const stats = (dir: string) => {
    const inDir = files.filter((f) => inside(f.rel, dir));
    return { fileCount: inDir.length, docCount: inDir.filter(isDocument).length, last: inDir.reduce((m, f) => Math.max(m, f.mtimeMs), 0) };
  };
  const mk = (rel: string, kind: Project["kind"], markers: string[], parent: string | null): Project => {
    const s = stats(rel);
    return { rel, name: rel === "" ? rootName : rel.slice(rel.lastIndexOf("/") + 1), kind, markers, parent, fileCount: s.fileCount, docCount: s.docCount, lastMtimeMs: s.last };
  };
  for (const rel of codeRoots) {
    const parent = [...codeRoots].filter((p) => p !== rel && inside(rel, p)).sort((a, b) => b.length - a.length)[0] ?? null;
    projects.push(mk(rel, "code", dirs.find((d) => d.rel === rel)?.markers ?? [], parent));
  }
  const inCode = (rel: string) => codeRoots.some((c) => inside(rel, c));
  const hasCodeBelow = (dir: string) => codeRoots.some((c) => c !== "" && c !== dir && inside(c, dir));
  const children = (dir: string) => dirs.filter((d) => d.rel !== "" && parentOf(d.rel) === dir).map((d) => d.rel);
  const visit = (dir: string) => {
    for (const child of children(dir)) {
      if (inCode(child)) continue;
      if (hasCodeBelow(child)) {
        visit(child); // 코드 프로젝트가 섞인 상자: 아래 폴더를 따로 본다
        continue;
      }
      if (stats(child).docCount >= MIN_DOCS_FOR_COLLECTION) projects.push(mk(child, "documents", [], null));
    }
  };
  visit("");
  return projects.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** 파일이 속한 가장 가까운(가장 깊은) 프로젝트 */
export function projectOf(rel: string, projects: Project[]): Project | undefined {
  return [...projects].filter((p) => inside(rel, p.rel)).sort((a, b) => b.rel.length - a.rel.length)[0];
}
