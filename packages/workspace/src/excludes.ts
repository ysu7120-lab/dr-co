/**
 * 기본 제외 규칙. 허락된 폴더 안이라도 이 규칙에 걸리면 목록에도 나오지 않고 읽을 수도 없다.
 * 이름만 보고 판단하며(대소문자 무시), 판단은 항상 실제(정규화된) 경로의 각 단계에 적용한다.
 */

/** 이 이름의 폴더는 통째로 제외한다 */
export const DEFAULT_EXCLUDED_DIRS = [
  // 빌드 산출물·의존성·버전 관리 내부
  "node_modules", "dist", "build", "out", "target", ".git", ".svn", ".hg", ".venv*", "venv", "env", "site-packages", "__pycache__",
  ".next", ".nuxt", ".cache", ".gradle", ".vs", ".tox", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".terraform",
  // 비밀·인증 정보가 모이는 곳
  ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".config", "secrets", ".secrets", "keys", "private",
  // 운영체제·브라우저 내부
  "$recycle.bin", "system volume information", "user data", "appdata",
];

/** 이 패턴의 파일은 제외한다. `*` 와 `?` 만 쓴다. */
export const DEFAULT_EXCLUDED_FILES = [
  ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.ppk", "*.kdbx",
  "id_rsa*", "id_ed25519*", "id_ecdsa*", "id_dsa*", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".htpasswd",
  "credentials", "credentials.*", "service-account*.json", "secrets.*", "*.secret", "*.secrets", "auth.json", "auth.json.lock",
  "ntuser.dat*", "login data", "cookies", "web data",
];

/** 제외 패턴에 걸리지만 비밀이 없는 예시 파일 */
const ALLOWED_EXCEPTIONS = [/^\.env\.(example|sample|template|dist)$/i];

export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

export class ExcludeRules {
  private readonly dirs: Set<string>;
  private readonly dirGlobs: RegExp[];
  private readonly files: RegExp[];

  constructor(extraDirs: string[] = [], extraFiles: string[] = []) {
    const all = [...DEFAULT_EXCLUDED_DIRS, ...extraDirs].map((d) => d.toLowerCase());
    this.dirs = new Set(all.filter((d) => !/[*?]/.test(d)));
    this.dirGlobs = all.filter((d) => /[*?]/.test(d)).map(globToRegExp);
    this.files = [...DEFAULT_EXCLUDED_FILES, ...extraFiles].map(globToRegExp);
  }

  /** 폴더 이름 하나가 제외 대상인가 */
  isExcludedDirName(name: string): boolean {
    const n = name.toLowerCase();
    return this.dirs.has(n) || this.dirGlobs.some((r) => r.test(n));
  }

  /** 파일 이름 하나가 제외 대상인가 */
  isExcludedFileName(name: string): boolean {
    if (ALLOWED_EXCEPTIONS.some((r) => r.test(name))) return false;
    return this.files.some((r) => r.test(name));
  }

  /** 이름 하나가 폴더 규칙이든 파일 규칙이든 걸리는가. 경로 방어·색인·목록이 모두 이 기준을 쓴다(종류에 따라 달리 보면 한쪽에서 새어 나간다). */
  isExcludedName(name: string): boolean {
    return this.isExcludedDirName(name) || this.isExcludedFileName(name);
  }

  /**
   * 루트 아래의 상대 경로(정규화된 단계 목록)가 제외 대상인가.
   * 마지막 단계가 폴더인지 파일인지 모르면 둘 다로 본다.
   */
  isExcludedPath(segments: string[], lastIsDir?: boolean): boolean {
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i] as string;
      const last = i === segments.length - 1;
      if (this.isExcludedDirName(seg) && (!last || lastIsDir !== false)) return true;
      if (this.isExcludedFileName(seg) && (!last || lastIsDir !== true)) return true;
    }
    return false;
  }
}
