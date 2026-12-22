import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { ExcludeRules } from "./excludes.js";

export type Access = "read" | "readwrite";

export interface Grant {
  id: string;
  /** 정규화된 실제 경로(링크·단축 이름을 푼 것). 이 경로 기준으로 모든 판단을 한다. */
  path: string;
  name: string;
  access: Access;
  addedAt: string;
}

export class GrantError extends Error {
  constructor(public readonly code: "not_found" | "not_dir" | "network" | "too_broad" | "invalid", message: string) {
    super(message);
  }
}

/** 통째로 허락하면 안 되는 위치. 하위 폴더는 허락할 수 있다. */
function brokenRoot(real: string, env: NodeJS.ProcessEnv): string | null {
  const p = real.toLowerCase();
  if (/^[a-z]:\\?$/.test(p)) return "드라이브 전체는 허락할 수 없다";
  const sysDrive = (env.SystemDrive ?? "C:").toLowerCase();
  const blocked = [
    `${sysDrive}\\windows`, `${sysDrive}\\program files`, `${sysDrive}\\program files (x86)`,
    `${sysDrive}\\programdata`, `${sysDrive}\\users`, `${sysDrive}\\$recycle.bin`, `${sysDrive}\\system volume information`,
  ];
  if (blocked.includes(p)) return "시스템 폴더는 허락할 수 없다";
  const profile = env.USERPROFILE?.toLowerCase();
  if (profile && (p === profile || p === `${profile}\\appdata` || p === `${profile}\\appdata\\local` || p === `${profile}\\appdata\\roaming`)) {
    return "사용자 폴더 전체는 허락할 수 없다. 그 안의 폴더를 고른다";
  }
  return null;
}

interface Persisted {
  version: 1;
  grants: Grant[];
  extraExcludedDirs: string[];
  extraExcludedFiles: string[];
}

/** 허락한 폴더와 제외 규칙. 파일로 저장해 다시 시작해도 남는다. */
export class GrantStore {
  private grants: Grant[] = [];
  private extraDirs: string[] = [];
  private extraFiles: string[] = [];
  private nextId = 1;

  constructor(private readonly file?: string, private readonly env: NodeJS.ProcessEnv = process.env) {
    if (file && existsSync(file)) {
      const d = JSON.parse(readFileSync(file, "utf8")) as Persisted;
      this.grants = d.grants ?? [];
      this.extraDirs = d.extraExcludedDirs ?? [];
      this.extraFiles = d.extraExcludedFiles ?? [];
      this.nextId = this.grants.reduce((m, g) => Math.max(m, Number(g.id.replace(/\D/g, "")) || 0), 0) + 1;
    }
  }

  list(): Grant[] {
    return this.grants.map((g) => ({ ...g }));
  }

  excludes(): ExcludeRules {
    return new ExcludeRules(this.extraDirs, this.extraFiles);
  }

  addExclude(pattern: string, kind: "dir" | "file"): void {
    const list = kind === "dir" ? this.extraDirs : this.extraFiles;
    if (!list.includes(pattern)) list.push(pattern);
    this.save();
  }

  /** 사용자가 더한 제외 규칙(기본 규칙은 포함하지 않는다) */
  extraExcludes(): { dirs: string[]; files: string[] } {
    return { dirs: [...this.extraDirs], files: [...this.extraFiles] };
  }

  removeExclude(pattern: string, kind: "dir" | "file"): boolean {
    const list = kind === "dir" ? this.extraDirs : this.extraFiles;
    const i = list.indexOf(pattern);
    if (i < 0) return false;
    list.splice(i, 1);
    this.save();
    return true;
  }

  add(path: string, access: Access = "read"): Grant {
    if (!path || path.includes("\0")) throw new GrantError("invalid", "경로가 올바르지 않다");
    if (path.startsWith("\\\\") || path.startsWith("//")) throw new GrantError("network", "네트워크·장치 경로는 허락할 수 없다");
    if (!existsSync(path)) throw new GrantError("not_found", "폴더가 없다");
    const real = realpathSync.native(path);
    if (real.startsWith("\\\\")) throw new GrantError("network", "네트워크 경로는 허락할 수 없다");
    if (!statSync(real).isDirectory()) throw new GrantError("not_dir", "폴더가 아니다");
    const why = brokenRoot(real, this.env);
    if (why) throw new GrantError("too_broad", why);
    const same = this.grants.find((g) => g.path.toLowerCase() === real.toLowerCase());
    if (same) {
      same.access = access;
      this.save();
      return { ...same };
    }
    const g: Grant = { id: `r${this.nextId++}`, path: real, name: basename(real) || real, access, addedAt: new Date().toISOString() };
    this.grants.push(g);
    this.save();
    return { ...g };
  }

  remove(id: string): boolean {
    const n = this.grants.length;
    this.grants = this.grants.filter((g) => g.id !== id);
    this.save();
    return this.grants.length !== n;
  }

  /** 가장 구체적인(긴) 루트부터 찾는다 */
  find(real: string): Grant | undefined {
    const p = real.toLowerCase();
    return [...this.grants]
      .sort((a, b) => b.path.length - a.path.length)
      .find((g) => {
        const r = g.path.toLowerCase().replace(/\\$/, "");
        return p === r || p.startsWith(r + "\\");
      });
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const d: Persisted = { version: 1, grants: this.grants, extraExcludedDirs: this.extraDirs, extraExcludedFiles: this.extraFiles };
    writeFileSync(this.file, JSON.stringify(d, null, 2));
  }
}

export const normalizeSlashes = (p: string): string => p.replace(/\//g, "\\");
