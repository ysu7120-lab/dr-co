import { lstatSync, readdirSync, type Dirent } from "node:fs";
import type { ExcludeRules, Grant } from "@drco/workspace";

export type WalkEvent =
  | { type: "dir"; rel: string; markers: string[]; subdirs: number }
  | { type: "file"; rel: string; abs: string; name: string; size: number; mtimeMs: number; ino: number }
  | { type: "link"; rel: string }
  | { type: "excluded"; kind: "dir" | "file" }
  | { type: "error"; rel: string; code: string };

/** 프로젝트 표지가 되는 이름. 제외 대상인 .git 도 "있다"는 사실만 본다(안은 열지 않는다). */
export const PROJECT_MARKERS = [
  ".git", "package.json", "pyproject.toml", "setup.py", "requirements.txt", "Cargo.toml", "go.mod", "pom.xml",
  "build.gradle", "build.gradle.kts", "composer.json", "Gemfile", "CMakeLists.txt", "pubspec.yaml", "deno.json",
];
const MARKER_SET = new Set(PROJECT_MARKERS.map((m) => m.toLowerCase()));
const MARKER_GLOBS = [/\.sln$/i, /\.csproj$/i];

const MAX_DEPTH = 60;

/**
 * 허락된 루트 하나를 훑는다. 폴더 목록을 읽은 이름이 곧 실제 이름이므로 단축 이름(8.3)은 만나지 않는다.
 * 링크(정션·심볼릭 링크)는 따라가지 않고, 제외 규칙에 걸린 것은 열지 않으며 개수만 센다(이름은 남기지 않는다).
 * 오류가 나도 멈추지 않고 이벤트로 알린다.
 */
export function* walkRoot(root: Grant, rules: ExcludeRules): Generator<WalkEvent> {
  const stack: { abs: string; rel: string; depth: number }[] = [{ abs: root.path, rel: "", depth: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop() as { abs: string; rel: string; depth: number };
    let entries: Dirent[];
    try {
      entries = readdirSync(cur.abs, { withFileTypes: true });
    } catch (e) {
      yield { type: "error", rel: cur.rel, code: (e as NodeJS.ErrnoException).code ?? "UNKNOWN" };
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const markers = entries
      .filter((d) => MARKER_SET.has(d.name.toLowerCase()) || MARKER_GLOBS.some((r) => r.test(d.name)))
      .map((d) => d.name);
    const subdirs: { abs: string; rel: string; depth: number }[] = [];
    const files: WalkEvent[] = [];
    for (const d of entries) {
      const rel = cur.rel ? `${cur.rel}/${d.name}` : d.name;
      const abs = `${cur.abs}\\${d.name}`;
      if (d.isSymbolicLink()) {
        files.push({ type: "link", rel });
        continue;
      }
      if (d.isDirectory()) {
        if (rules.isExcludedName(d.name)) {
          files.push({ type: "excluded", kind: "dir" });
          continue;
        }
        if (cur.depth + 1 > MAX_DEPTH) continue;
        subdirs.push({ abs, rel, depth: cur.depth + 1 });
        continue;
      }
      if (!d.isFile()) continue;
      if (rules.isExcludedName(d.name)) {
        files.push({ type: "excluded", kind: "file" });
        continue;
      }
      try {
        const st = lstatSync(abs, { bigint: false });
        if (st.isSymbolicLink()) {
          files.push({ type: "link", rel });
          continue;
        }
        files.push({ type: "file", rel, abs, name: d.name, size: st.size, mtimeMs: Math.floor(st.mtimeMs), ino: st.ino });
      } catch (e) {
        files.push({ type: "error", rel, code: (e as NodeJS.ErrnoException).code ?? "UNKNOWN" });
      }
    }
    yield { type: "dir", rel: cur.rel, markers, subdirs: subdirs.length };
    for (const f of files) yield f;
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i] as { abs: string; rel: string; depth: number });
  }
}
