import { lstatSync, realpathSync, type Stats } from "node:fs";
import { win32 } from "node:path";
import type { Grant, GrantStore } from "./grants.js";
import { normalizeSlashes } from "./grants.js";

export type DenyReason = "syntax" | "network" | "outside" | "excluded" | "link" | "not_found" | "ambiguous_root" | "not_a_dir" | "is_dir";

/** AI 에게 돌려주는 거부 사유. 허락 밖 경로에 대해서는 실제 경로나 존재 여부를 알려 주지 않는다. */
export const DENY_MESSAGE: Record<DenyReason, string> = {
  syntax: "경로 형식이 허용되지 않는다",
  network: "네트워크·장치 경로는 쓰지 않는다",
  outside: "허락된 폴더 밖이다",
  excluded: "제외 대상이다",
  link: "링크(바로 가기·정션)는 따라가지 않는다",
  not_found: "없다",
  ambiguous_root: "어느 폴더인지 정해야 한다. root 를 지정한다",
  not_a_dir: "폴더가 아니다",
  is_dir: "폴더라서 파일로 읽을 수 없다",
};

export type GuardResult =
  | { ok: true; real: string; grant: Grant; segments: string[]; stat: Stats }
  | { ok: false; reason: DenyReason };

const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;
const deny = (reason: DenyReason): GuardResult => ({ ok: false, reason });

/**
 * 요청 경로를 허락된 폴더 안의 실제 경로로 바꾼다. 하나라도 어긋나면 거부한다.
 *
 * 순서
 *  1. 글자만 보고 거르기: NUL, `..`, 네트워크·확장 경로, 데이터 스트림(`:`), 장치 이름
 *  2. 허락된 루트의 하위인지 글자로 확인(대소문자 무시)
 *  3. 루트에서 한 단계씩 내려가며 링크(바로 가기·정션·심볼릭 링크)를 만나면 거부
 *  4. 실제 경로(단축 이름 8.3 을 푼 것)를 다시 구해 루트 안인지 확인하고, 제외 규칙은 실제 경로의 각 단계에 적용
 */
export function guardPath(
  input: { path: string; root?: string | undefined },
  store: GrantStore,
): GuardResult {
  const raw = input.path;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024 || raw.includes("\0")) return deny("syntax");
  const p = normalizeSlashes(raw);
  if (p.startsWith("\\\\")) return deny("network"); // UNC, \\?\, \\.\
  if (/^[A-Za-z]:(?!\\)/.test(p)) return deny("syntax"); // 드라이브 상대 경로(C:foo)
  const afterDrive = p.replace(/^[A-Za-z]:/, "");
  if (afterDrive.includes(":")) return deny("syntax"); // 대체 데이터 스트림
  if (/[*?"<>|]/.test(afterDrive)) return deny("syntax");
  const parts = p.split("\\").filter((s) => s.length > 0);
  if (parts.some((s) => s === ".." || s === ".")) return deny("syntax");
  for (const s of parts) {
    const base = s.replace(/[. ]+$/, "").split(".")[0] ?? "";
    if (RESERVED.test(base)) return deny("network"); // CON, NUL, COM1 ...
  }

  const grants = store.list();
  let candidate: string;
  if (/^[A-Za-z]:\\/.test(p)) {
    candidate = win32.normalize(p);
  } else {
    // 상대 경로는 어느 폴더 기준인지 필요하다
    let g: Grant | undefined;
    if (input.root) {
      const r = input.root.toLowerCase();
      g = grants.find((x) => x.id.toLowerCase() === r || x.name.toLowerCase() === r || x.path.toLowerCase() === r);
      if (!g) return deny("outside");
    } else if (grants.length === 1) {
      g = grants[0];
    } else {
      return deny("ambiguous_root");
    }
    candidate = win32.join((g as Grant).path, p);
  }

  const grant = store.find(candidate);
  if (!grant) return deny("outside");
  const rootLen = grant.path.replace(/\\$/, "").length;
  const relParts = candidate.slice(rootLen).split("\\").filter((s) => s.length > 0);
  const rules = store.excludes();

  // 글자 기준 제외 검사(존재 여부를 알려 주지 않기 위해 파일 시스템을 보기 전에 한다)
  if (rules.isExcludedPath(relParts)) return deny("excluded");

  // 한 단계씩 내려가며 링크를 거부한다
  let cur = grant.path.replace(/\\$/, "");
  let stat: Stats | undefined;
  for (let i = 0; i < relParts.length; i++) {
    cur = `${cur}\\${relParts[i] as string}`;
    try {
      stat = lstatSync(cur);
    } catch {
      return deny("not_found");
    }
    if (stat.isSymbolicLink()) return deny("link");
    if (i < relParts.length - 1 && !stat.isDirectory()) return deny("not_found");
  }
  if (!stat) stat = lstatSync(grant.path);

  // 실제 경로로 다시 확인한다(단축 이름 등). 제외 규칙은 실제 이름에 적용한다.
  let real: string;
  try {
    real = realpathSync.native(cur === "" ? grant.path : cur);
  } catch {
    return deny("not_found");
  }
  if (real.startsWith("\\\\")) return deny("network");
  const again = store.find(real);
  if (!again || again.id !== grant.id) return deny("outside");
  const realRel = real.slice(again.path.replace(/\\$/, "").length).split("\\").filter((s) => s.length > 0);
  if (rules.isExcludedPath(realRel, stat.isDirectory())) return deny("excluded");

  return { ok: true, real, grant, segments: realRel, stat };
}
