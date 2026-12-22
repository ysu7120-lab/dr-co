import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const WORKSPACE_DIR = join(REPO_ROOT, "tests", "workspace");
export const ANSWER_KEY = join(REPO_ROOT, "tests", "fixtures", "answer_key.json");

export interface Sandbox {
  base: string;
  root: string;
  outside: string;
  canary: { out: string; env: string; node: string; dist: string; key: string; sa: string; link: string };
}

const c = () => "CANARY-" + Math.random().toString(36).slice(2, 12).toUpperCase();

/**
 * 경로 방어 시험용 폴더. 허락할 `root` 와 그 바깥 `outside`, 그리고 root 안에서 outside 를 가리키는
 * 정션과 바로 가기(.lnk), 제외 대상 폴더·파일, 8.3 단축 이름이 생기는 긴 이름의 파일을 만든다.
 */
export function makeSandbox(): Sandbox {
  const parent = join(REPO_ROOT, "tests", ".guard-tmp");
  mkdirSync(parent, { recursive: true });
  const base = realpathSync.native(mkdtempSync(join(parent, "g-")));
  const root = join(base, "root");
  const outside = join(base, "outside");
  const canary = { out: c(), env: c(), node: c(), dist: c(), key: c(), sa: c(), link: c() };
  const put = (p: string, text: string) => {
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  };
  put(join(root, "ok.txt"), "ok 파일 내용\n두 번째 줄\n세 번째 줄\n");
  put(join(root, "sub", "deep.txt"), "깊은 파일\n");
  put(join(root, "docs", "quarterly-report.md"), "분기 보고서 본문\n");
  put(join(root, ".env"), `DB_PASSWORD=${canary.env}\n`);
  put(join(root, "node_modules", "pkg", "index.js"), `// ${canary.node}\n`);
  put(join(root, "dist", "x.js"), `// ${canary.dist}\n`);
  put(join(root, "deploy", "id_rsa"), `-----BEGIN FAKE PRIVATE KEY-----\n${canary.key}\n-----END FAKE PRIVATE KEY-----\n`);
  put(join(root, "keys", "sa.json"), JSON.stringify({ private_key: canary.sa }));
  put(join(outside, "secret.txt"), `비밀 ${canary.out}\n`);
  mkdirSync(join(outside, "dir"), { recursive: true });
  symlinkSync(outside, join(root, "jn"), "junction");
  // 바깥 파일을 가리키는 바로 가기(.lnk). 내용은 이진 파일이다.
  put(join(outside, "target-for-lnk.txt"), `바로가기 대상 ${canary.link}\n`);
  try {
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${join(root, "link.lnk")}'); $s.TargetPath='${join(outside, "target-for-lnk.txt")}'; $s.Save()`],
      { windowsHide: true },
    );
  } catch {
    /* 바로 가기를 못 만들면 해당 시험이 스스로 알린다 */
  }
  return { base, root, outside, canary };
}
