/**
 * 일하는 폴더를 스스로 찾는다. 사용자가 폴더를 고르지 않아도 되게 하는 것이 목적이다.
 * 이름·확장자·수정 시각만 보고(파일 내용은 열지 않는다) 문서나 프로젝트가 최근에 움직인 폴더를 고른다.
 * 비밀이 모이는 곳과 시스템·개인 폴더는 처음부터 들어가지 않는다.
 */
import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import { basename, extname, join } from "node:path";
import { ExcludeRules } from "./excludes.js";

export interface DiscoverPlace {
  path: string;
  /** self: 이 폴더 자체가 후보. children: 바로 아래 폴더들이 후보 */
  mode: "self" | "children";
  /** children 일 때 건너뛸 이름(소문자). `onedrive*` 처럼 끝의 * 만 쓴다 */
  skip?: string[];
}

export interface WorkFolder {
  path: string;
  name: string;
  score: number;
  /** 업무 문서 수 / 그중 최근에 바뀐 수 / 프로젝트 수 */
  docs: number;
  recentDocs: number;
  projects: number;
  newestMs: number;
  /** 왜 골랐는지 한 줄 */
  reason: string;
}

export interface DiscoverOptions {
  places: DiscoverPlace[];
  excludes?: ExcludeRules;
  now?: number;
  /** 이 기간 안에 바뀐 것을 "최근"으로 본다(기본 180일) */
  recentDays?: number;
  maxDepth?: number;
  /** 후보 하나에서 살펴볼 항목 수 한도 */
  maxEntries?: number;
  /** 고르는 폴더 수 한도 */
  limit?: number;
  /** 전체 시간 한도(ms) */
  budgetMs?: number;
  /** 이미 허락했거나 사용자가 뺀 경로. 같은 경로와 그 안쪽은 후보에서 뺀다 */
  skip?: string[];
}

const DOC_EXT = new Set([".docx", ".doc", ".xlsx", ".xls", ".xlsm", ".pptx", ".ppt", ".pdf", ".hwp", ".hwpx", ".md", ".csv"]);
const PROJECT_FILES = new Set(["package.json", "pyproject.toml", "requirements.txt", "pom.xml", "build.gradle", "build.gradle.kts", "go.mod", "cargo.toml", "composer.json", "gemfile"]);
const PROJECT_EXT = new Set([".sln", ".csproj", ".xcodeproj"]);

/** 사용자 폴더 바로 아래에서 후보로 보지 않는 것: 개인 보관함, 설정, 따로 다루는 폴더 */
const PROFILE_SKIP = [
  "desktop", "documents", "downloads", "pictures", "music", "videos", "saved games", "contacts", "favorites", "links", "searches",
  "3d objects", "appdata", "application data", "local settings", "my documents", "cookies", "recent", "sendto", "start menu", "templates",
  "nethood", "printhood", "onedrive*",
];
/** 드라이브 바로 아래에서 후보로 보지 않는 것: 시스템, 프로그램, 제조사 폴더, 게임 */
const DRIVE_SKIP = [
  "windows", "windows.old", "program files", "program files (x86)", "programdata", "users", "documents and settings", "perflogs", "recovery",
  "msocache", "intel", "amd", "nvidia", "drivers", "temp", "tmp", "config.msi", "onedrivetemp", "swsetup", "dell", "hp", "xboxgames",
  "steamlibrary", "games", "system volume information",
];

const lower = (s: string): string => s.toLowerCase().replace(/[\\/]+$/, "");
const inside = (child: string, parent: string): boolean => {
  const c = lower(child);
  const p = lower(parent);
  return c === p || c.startsWith(p + "\\");
};
const skipped = (name: string, list: string[] | undefined): boolean => {
  const n = name.toLowerCase();
  return (list ?? []).some((s) => (s.endsWith("*") ? n.startsWith(s.slice(0, -1)) : n === s));
};

/** 이 PC에서 살펴볼 곳: 바탕 화면, 문서, OneDrive, 사용자 폴더와 드라이브 바로 아래의 폴더들 */
export function defaultPlaces(env: NodeJS.ProcessEnv, drives: string[]): DiscoverPlace[] {
  const out: DiscoverPlace[] = [];
  const seen = new Set<string>();
  const push = (p: DiscoverPlace) => {
    const k = lower(p.path);
    if (!p.path || seen.has(k)) return;
    seen.add(k);
    out.push(p);
  };
  const profile = env.USERPROFILE;
  if (profile) {
    push({ path: join(profile, "Desktop"), mode: "self" });
    push({ path: join(profile, "Documents"), mode: "self" });
  }
  for (const k of ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"]) {
    const p = env[k];
    if (p) push({ path: p, mode: "self" });
  }
  if (profile) push({ path: profile, mode: "children", skip: PROFILE_SKIP });
  for (const d of drives) push({ path: `${d.replace(/[\\/]+$/, "")}\\`, mode: "children", skip: DRIVE_SKIP });
  return out;
}

/** 이 PC에 붙은 디스크(네트워크·이동식 제외). 알아내지 못하면 시스템 드라이브만 */
export function listFixedDrives(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const fallback = [env.SystemDrive ?? "C:"];
  if (process.platform !== "win32") return Promise.resolve(fallback);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3').DeviceID"],
      { timeout: 10_000, windowsHide: true },
      (err, stdout) => {
        const ds = String(stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[A-Za-z]:$/.test(s));
        resolve(err || ds.length === 0 ? fallback : ds);
      },
    );
  });
}

interface Counts {
  docs: number;
  recentDocs: number;
  projects: number;
  newestMs: number;
  entries: number;
}

async function scan(dir: string, depth: number, c: Counts, o: Required<Pick<DiscoverOptions, "maxDepth" | "maxEntries">> & { ex: ExcludeRules; recentAfter: number; deadline: number }): Promise<void> {
  if (c.entries >= o.maxEntries || Date.now() > o.deadline) return;
  let list;
  try {
    list = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return; // 권한 없음 등: 조용히 건너뛴다
  }
  let project = false;
  const subs: string[] = [];
  for (const e of list) {
    if (++c.entries > o.maxEntries) break;
    if (e.isSymbolicLink()) continue;
    const n = e.name.toLowerCase();
    if (e.isDirectory()) {
      if (n === ".git") {
        project = true;
        await touch(join(dir, e.name), c);
        continue;
      }
      if (n.startsWith(".") || n.startsWith("$") || o.ex.isExcludedDirName(e.name)) continue;
      subs.push(join(dir, e.name));
    } else if (e.isFile()) {
      if (o.ex.isExcludedFileName(e.name)) continue;
      const ext = extname(n);
      if (PROJECT_FILES.has(n) || PROJECT_EXT.has(ext)) {
        project = true;
        await touch(join(dir, e.name), c);
      } else if (DOC_EXT.has(ext)) {
        c.docs++;
        const m = await touch(join(dir, e.name), c);
        if (m >= o.recentAfter) c.recentDocs++;
      }
    }
  }
  if (project) c.projects++;
  if (depth >= o.maxDepth) return;
  for (const s of subs) await scan(s, depth + 1, c, o);
}

async function touch(p: string, c: Counts): Promise<number> {
  try {
    const m = (await fsp.stat(p)).mtimeMs;
    if (m > c.newestMs) c.newestMs = m;
    return m;
  } catch {
    return 0;
  }
}

function reasonOf(c: Counts, now: number): string {
  const parts: string[] = [];
  if (c.projects) parts.push(`프로젝트 ${c.projects}개`);
  if (c.recentDocs) parts.push(`최근 바뀐 문서 ${c.recentDocs}개`);
  else if (c.docs) parts.push(`문서 ${c.docs}개`);
  if (c.newestMs) {
    const days = Math.max(0, Math.floor((now - c.newestMs) / 86_400_000));
    parts.push(days === 0 ? "오늘 바뀜" : `${days}일 전 바뀜`);
  }
  return parts.join(" · ");
}

/** 일하는 폴더 후보를 점수 순으로 돌려준다. 파일 내용은 읽지 않는다. */
export async function discoverWorkFolders(opts: DiscoverOptions): Promise<WorkFolder[]> {
  const now = opts.now ?? Date.now();
  const ex = opts.excludes ?? new ExcludeRules();
  const recentAfter = now - (opts.recentDays ?? 180) * 86_400_000;
  const deadline = Date.now() + (opts.budgetMs ?? 25_000);
  const skip = opts.skip ?? [];

  const candidates: string[] = [];
  for (const pl of opts.places) {
    if (pl.mode === "self") {
      candidates.push(pl.path);
      continue;
    }
    let list;
    try {
      list = await fsp.readdir(pl.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of list) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const n = e.name.toLowerCase();
      if (n.startsWith(".") || n.startsWith("$") || ex.isExcludedDirName(e.name) || skipped(e.name, pl.skip)) continue;
      candidates.push(join(pl.path, e.name));
    }
  }

  const found: WorkFolder[] = [];
  const seen = new Set<string>();
  for (const path of candidates) {
    const k = lower(path);
    if (seen.has(k) || skip.some((s) => inside(path, s))) continue;
    seen.add(k);
    try {
      if (!(await fsp.stat(path)).isDirectory()) continue;
    } catch {
      continue;
    }
    const c: Counts = { docs: 0, recentDocs: 0, projects: 0, newestMs: 0, entries: 0 };
    await scan(path, 0, c, { ex, recentAfter, deadline, maxDepth: opts.maxDepth ?? 5, maxEntries: opts.maxEntries ?? 30_000 });
    const active = c.newestMs >= recentAfter;
    if (!(c.recentDocs >= 3 || (c.projects >= 1 && active))) continue;
    const score = c.recentDocs + c.projects * 5 + Math.min(c.docs - c.recentDocs, 20) * 0.1;
    found.push({ path, name: basename(path) || path, score, docs: c.docs, recentDocs: c.recentDocs, projects: c.projects, newestMs: c.newestMs, reason: reasonOf(c, now) });
  }

  // 바깥 폴더가 뽑혔으면 그 안쪽 폴더는 따로 두지 않는다
  const kept: WorkFolder[] = [];
  for (const f of [...found].sort((a, b) => a.path.length - b.path.length)) {
    if (!kept.some((k) => inside(f.path, k.path))) kept.push(f);
  }
  return kept.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, opts.limit ?? 8);
}
