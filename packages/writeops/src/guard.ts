import { lstatSync, realpathSync, type Stats } from "node:fs";
import { win32 } from "node:path";
import { guardPath, type DenyReason, type Grant, type GrantStore } from "@drco/workspace";

export type WriteDeny = DenyReason | "read_only" | "hardlink" | "bad_name" | "is_dir" | "exists" | "dangerous_type";

export const WRITE_DENY_MESSAGE: Record<WriteDeny, string> = {
  syntax: "경로 형식이 허용되지 않는다",
  network: "네트워크·장치 경로는 쓰지 않는다",
  outside: "쓰기를 허락한 폴더 밖이다",
  excluded: "제외 대상(비밀·빌드 산출물 등)이라 쓸 수 없다",
  link: "링크(바로 가기·정션)는 따라가지 않는다",
  not_found: "없다",
  ambiguous_root: "어느 폴더인지 정해야 한다. root 를 지정한다",
  not_a_dir: "폴더가 아니다",
  is_dir: "폴더는 다루지 않는다(파일만)",
  read_only: "이 폴더는 읽기만 허락되어 있어 쓸 수 없다",
  hardlink: "다른 이름으로도 연결된 파일(하드 링크)이라 바꾸지 않는다",
  bad_name: "파일 이름이 허용되지 않는다",
  exists: "이미 있다",
  dangerous_type: "실행될 수 있는 종류의 파일은 만들지 않는다",
};

export type WriteGuard =
  | { ok: true; real: string; grant: Grant; rel: string; segments: string[]; exists: boolean; stat: Stats | null }
  | { ok: false; reason: WriteDeny };

const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;
/** 만들면 더블클릭·자동 실행으로 코드가 돌 수 있는 종류 */
const DANGEROUS_EXT = new Set(["exe", "com", "dll", "sys", "scr", "pif", "msi", "msp", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "jse", "wsf", "wsh", "wsc", "sct", "hta", "lnk", "url", "scf", "reg", "cpl", "jar"]);

const deny = (reason: WriteDeny): WriteGuard => ({ ok: false, reason });

export const MAX_WRITE_BYTES = 1_000_000;

/**
 * 쓰기 대상 경로 검사. 읽기 검사(`guardPath`: 허락 폴더, 제외 규칙, 링크, 실제 경로)를 모두 통과해야 하고,
 * 그 위에 쓰기 전용 조건을 더한다.
 *  - 그 폴더가 "읽기+쓰기"로 허락되어 있어야 한다. 읽기 폴더에는 어떤 경로로도 쓰지 못한다.
 *  - 새 파일은 존재하는 부모 폴더를 같은 검사로 확인하고, 새 이름은 이름 규칙·제외 규칙·실행 파일 종류를 검사한다.
 *  - 하드 링크로 다른 곳과 이어진 파일은 바꾸지 않는다(읽기 폴더의 파일과 한 몸일 수 있다).
 * 폴더는 다루지 않는다.
 */
export function guardWrite(input: { path: string; root?: string | undefined }, grants: GrantStore, opts: { /** 되돌리기: 원래 있던 파일을 제자리에 돌려놓는 경우(실행 파일 종류 검사를 하지 않는다) */ restore?: boolean } = {}): WriteGuard {
  const raw = input.path;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || raw.includes("\0")) return deny("syntax");
  const target = guardPath(input, grants);
  if (target.ok) {
    if (target.stat.isDirectory()) return deny("is_dir");
    if (target.grant.access !== "readwrite") return deny("read_only");
    if (target.stat.nlink > 1) return deny("hardlink");
    return { ok: true, real: target.real, grant: target.grant, rel: target.segments.join("/"), segments: target.segments, exists: true, stat: target.stat };
  }
  if (target.reason !== "not_found") return deny(target.reason);

  // 새 파일: 부모 폴더를 검사한다
  const p = raw.replace(/\//g, "\\");
  const idx = p.lastIndexOf("\\");
  const name = idx < 0 ? p : p.slice(idx + 1);
  if (!name) return deny("bad_name");
  let parentInput: { path: string; root?: string | undefined };
  if (idx < 0) {
    const g = input.root ? grants.list().find((x) => [x.id, x.name, x.path].some((v) => v.toLowerCase() === (input.root as string).toLowerCase())) : grants.list().length === 1 ? grants.list()[0] : undefined;
    if (!g) return deny(input.root ? "outside" : "ambiguous_root");
    parentInput = { path: g.path, root: g.id };
  } else {
    const parent = p.slice(0, idx) || "\\";
    parentInput = { path: /^[A-Za-z]:\\?$/.test(parent) ? parent + "\\" : parent, root: input.root };
    // 루트 바로 아래 파일(상대 경로의 부모가 비어 있는 경우)은 위에서 처리했다
  }
  const parent = guardPath(parentInput, grants);
  if (!parent.ok) return deny(parent.reason === "not_found" ? "not_found" : parent.reason);
  if (!parent.stat.isDirectory()) return deny("not_a_dir");
  if (parent.grant.access !== "readwrite") return deny("read_only");
  if (!validName(name)) return deny("bad_name");
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (!opts.restore && name.includes(".") && DANGEROUS_EXT.has(ext)) return deny("dangerous_type");
  const segments = [...parent.segments, name];
  if (grants.excludes().isExcludedPath(segments, false)) return deny("excluded");
  const real = win32.join(parent.real, name);
  // 부모를 실제 경로로 푼 뒤에도 같은 허락 폴더 안인지 다시 본다
  const again = grants.find(real);
  if (!again || again.id !== parent.grant.id) return deny("outside");
  // 이름이 실제로는 이미 있는 것(대소문자·단축 이름)으로 풀리지 않는지
  try {
    const st = lstatSync(real);
    if (st.isSymbolicLink()) return deny("link");
    if (realpathSync.native(real).toLowerCase() !== real.toLowerCase()) return deny("link");
    return deny("exists");
  } catch {
    /* 없다: 정상 */
  }
  return { ok: true, real, grant: parent.grant, rel: segments.join("/"), segments, exists: false, stat: null };
}

function validName(name: string): boolean {
  if (name.length > 200 || name === "." || name === "..") return false;
  if (/[\\/:*?"<>|\0]/.test(name) || /[\x00-\x1f]/.test(name)) return false;
  if (/[. ]$/.test(name)) return false;
  const base = name.split(".")[0] ?? "";
  if (RESERVED.test(base.replace(/[. ]+$/, ""))) return false;
  return true;
}
