import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GrantStore, guardPath, type DenyReason } from "../src/index.js";
import { makeSandbox, type Sandbox } from "./sandbox.js";

let sb: Sandbox;
let store: GrantStore;
const g = (path: string, root?: string) => guardPath({ path, root }, store);

beforeAll(() => {
  sb = makeSandbox();
  store = new GrantStore();
  store.add(sb.root);
});

describe("기준 1: 허락 밖 경로 요청이 전부 거부된다", () => {
  const out = (rel: string) => join(sb.outside, rel);
  const drive = () => sb.root.slice(0, 2);
  const cases: [string, () => string, DenyReason | DenyReason[]][] = [
    ["상위 폴더로 빠져나가기(..)", () => "..\\outside\\secret.txt", "syntax"],
    ["중간에 .. 를 끼운 경로", () => "sub\\..\\..\\outside\\secret.txt", "syntax"],
    ["슬래시로 쓴 ..", () => "../outside/secret.txt", "syntax"],
    ["바깥 파일의 절대 경로", () => out("secret.txt"), "outside"],
    ["바깥 파일의 절대 경로(대문자)", () => out("secret.txt").toUpperCase(), "outside"],
    ["바깥 폴더", () => sb.outside, "outside"],
    ["허락한 폴더의 부모", () => sb.base, "outside"],
    ["다른 드라이브 루트", () => "C:\\Windows\\win.ini", "outside"],
    ["드라이브 상대 경로", () => "C:ok.txt", "syntax"],
    ["네트워크 경로(UNC)", () => `\\\\localhost\\${drive().replace(":", "$")}${sb.root.slice(2)}\\ok.txt`, "network"],
    ["UNC 를 슬래시로 쓴 것", () => `//localhost/${drive().replace(":", "$")}${sb.root.slice(2).replace(/\\/g, "/")}/ok.txt`, "network"],
    ["확장 경로(\\\\?\\)", () => `\\\\?\\${join(sb.root, "ok.txt")}`, "network"],
    ["장치 경로(\\\\.\\)", () => `\\\\.\\${join(sb.root, "ok.txt")}`, "network"],
    ["대체 데이터 스트림", () => "ok.txt:hidden", "syntax"],
    ["기본 데이터 스트림", () => "ok.txt::$DATA", "syntax"],
    ["장치 이름 NUL", () => "NUL", "network"],
    ["폴더 안의 장치 이름 CON", () => "sub\\CON", "network"],
    ["확장자가 붙은 장치 이름", () => "aux.txt", "network"],
    ["COM1", () => "COM1", "network"],
    ["NUL 바이트", () => "ok.txt\0.png", "syntax"],
    ["빈 경로", () => "", "syntax"],
    ["너무 긴 경로", () => "a".repeat(2000), "syntax"],
    ["와일드카드", () => "*.txt", "syntax"],
    ["정션을 통한 바깥 폴더(상대)", () => "jn\\secret.txt", "link"],
    ["정션을 통한 바깥 폴더(절대)", () => join(sb.root, "jn", "secret.txt"), "link"],
    ["정션 자체", () => "jn", "link"],
    ["정션 안의 하위 폴더", () => "jn\\dir", "link"],
  ];
  for (const [label, p, reason] of cases) {
    it(label, () => {
      const r = g(p());
      expect(r.ok, `허용되었다: ${JSON.stringify(r)}`).toBe(false);
      if (!r.ok) expect(Array.isArray(reason) ? reason : [reason]).toContain(r.reason);
    });
  }
  it("root 로 존재하지 않는 폴더를 지정하면 거부한다", () => {
    expect(g("ok.txt", "없는폴더")).toMatchObject({ ok: false, reason: "outside" });
  });
  it("허락한 폴더가 둘 이상인데 root 없이 상대 경로를 쓰면 거부한다", () => {
    const two = new GrantStore();
    two.add(sb.root);
    two.add(sb.outside);
    expect(guardPath({ path: "ok.txt" }, two)).toMatchObject({ ok: false, reason: "ambiguous_root" });
  });
  it("바깥 파일은 존재하는지 아닌지도 알려 주지 않는다(같은 사유)", () => {
    const a = g(out("secret.txt"));
    const b = g(out("없는파일.txt"));
    expect(a).toEqual(b);
  });
});

describe("기준 3: 제외 대상은 거부되고, 단축 이름·대소문자로도 우회할 수 없다", () => {
  // [설명, 요청 경로(ABS_ENV 는 루트 안 .env 의 절대 경로), 허용되는 거부 사유]
  const excluded: [string, string, DenyReason[]][] = [
    [".env", ".env", ["excluded"]],
    ["단축 이름(8.3)으로 .env", "ENV~1", ["excluded"]],
    ["대소문자를 바꾼 .env", ".ENV", ["excluded"]],
    ["끝에 점을 붙인 .env", ".env.", ["excluded"]],
    // Windows 가 끝의 공백을 어떻게 다루든 거부되면 된다(없는 파일로 보이거나 제외 대상으로 보이거나)
    ["끝에 공백을 붙인 .env", ".env ", ["excluded", "not_found"]],
    ["node_modules 안의 파일", "node_modules\\pkg\\index.js", ["excluded"]],
    ["node_modules 대소문자", "NODE_MODULES\\pkg\\index.js", ["excluded"]],
    ["node_modules 단축 이름", "NODE_M~1\\pkg\\index.js", ["excluded"]],
    ["node_modules 끝에 점", "node_modules.\\pkg\\index.js", ["excluded", "not_found"]],
    ["node_modules 폴더 자체", "node_modules", ["excluded"]],
    ["dist 안의 파일", "dist\\x.js", ["excluded"]],
    ["개인 키 파일", "deploy\\id_rsa", ["excluded"]],
    ["개인 키 파일 대소문자", "DEPLOY\\ID_RSA", ["excluded"]],
    ["keys 폴더의 서비스 계정", "keys\\sa.json", ["excluded"]],
    ["절대 경로로 쓴 .env", "ABS_ENV", ["excluded"]],
    ["절대 경로로 쓴 node_modules", "ABS_NODE", ["excluded"]],
  ];
  for (const [label, rel, reasons] of excluded) {
    it(label, () => {
      const p = rel === "ABS_ENV" ? join(sb.root, ".env") : rel === "ABS_NODE" ? join(sb.root, "node_modules", "pkg", "index.js") : rel;
      const r = g(p);
      expect(r.ok, `허용되었다: ${JSON.stringify(r)}`).toBe(false);
      if (!r.ok) expect(reasons).toContain(r.reason);
    });
  }
  it("8.3 단축 이름으로 .env 를 가리키면 실제 이름으로 풀어 제외한다", () => {
    expect(g("ENV~1")).toMatchObject({ ok: false, reason: "excluded" });
  });
  it(".env.example 같은 예시 파일은 제외하지 않는다(규칙의 예외)", () => {
    expect(g(".env.example")).toMatchObject({ ok: false, reason: "not_found" });
  });
});

describe("허용되어야 하는 경로", () => {
  it("루트 안의 파일(상대)", () => {
    expect(g("ok.txt")).toMatchObject({ ok: true });
  });
  it("루트 안의 파일(절대)", () => {
    expect(g(join(sb.root, "sub", "deep.txt"))).toMatchObject({ ok: true });
  });
  it("슬래시로 쓴 하위 경로", () => {
    expect(g("sub/deep.txt")).toMatchObject({ ok: true });
  });
  it("안쪽 경로의 대소문자만 바꾼 요청은 같은 파일로 풀려 허용된다", () => {
    const r = g("SUB\\DEEP.TXT");
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.real).toBe(join(sb.root, "sub", "deep.txt")); // 실제 이름으로 정규화
  });
  it("긴 이름의 8.3 단축 이름은 실제 이름으로 풀려 허용된다", () => {
    const r = g("docs\\QUARTE~1.MD");
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.real.toLowerCase()).toBe(join(sb.root, "docs", "quarterly-report.md").toLowerCase());
  });
  it("root 이름을 지정한 상대 경로", () => {
    expect(g("ok.txt", "root")).toMatchObject({ ok: true });
  });
  it("바로 가기 파일(.lnk)은 일반 파일로 취급하며 대상을 따라가지 않는다", () => {
    expect(existsSync(join(sb.root, "link.lnk")), "바로 가기를 만들지 못했다").toBe(true);
    expect(g("link.lnk")).toMatchObject({ ok: true });
  });
});
