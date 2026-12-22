import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog, GrantStore, createWorkspaceTools, redactSecrets } from "../src/index.js";
import { REPO_ROOT } from "./sandbox.js";

function root() {
  const parent = join(REPO_ROOT, "tests", ".guard-tmp");
  mkdirSync(parent, { recursive: true });
  const dir = realpathSync.native(mkdtempSync(join(parent, "rf-")));
  const grants = new GrantStore();
  grants.add(dir);
  const audit = new AuditLog();
  const tools = createWorkspaceTools({ grants, audit });
  const call = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args);
  return { dir, grants, audit, call };
}

describe("점검에서 찾아 고친 것: 비밀 가림", () => {
  it("JSON 처럼 이름에 따옴표가 있어도, 값이 따옴표 안에 있고 공백이 있어도 가린다", () => {
    for (const [text, secret] of [
      ['{"api_key": "abcd1234efgh5678"}', "abcd1234efgh5678"],
      ['"password": "hunter2222",', "hunter2222"],
      ['PASSWORD="my secret pass"', "my secret pass"],
      ["db_password: 'p@ss word!'", "p@ss word!"],
      ["API_KEY=plainvalue123", "plainvalue123"],
      ['{ "client_secret" : "zzzzYYYY1111" }', "zzzzYYYY1111"],
    ] as const) {
      const r = redactSecrets(text);
      expect(r.text, text).not.toContain(secret);
      expect(r.count, text).toBeGreaterThan(0);
    }
    // 비밀이 아닌 것은 건드리지 않는다
    expect(redactSecrets('{"name": "홍길동", "title": "토큰 경제"}').count).toBe(0);
    // 한 번 가린 글을 다시 가려도 달라지지 않는다
    const once = redactSecrets('"api_key": "abcd1234efgh5678"').text;
    expect(redactSecrets(once).text).toBe(once);
  });

  it("여러 줄짜리 키의 가운데부터 읽어도 키 본문이 나오지 않는다", async () => {
    const r = root();
    const body = Array.from({ length: 12 }, (_, i) => `KEYBODYLINE${i}AAAABBBBCCCCDDDDEEEE`).join("\n");
    writeFileSync(join(r.dir, "notes.txt"), `설정 메모\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\n끝\n`);
    const whole = await r.call("workspace_read", { path: "notes.txt" });
    expect(whole.text).not.toContain("KEYBODYLINE");
    const middle = await r.call("workspace_read", { path: "notes.txt", offset: 4, limit: 5 });
    expect(middle.text).not.toContain("KEYBODYLINE");
    expect(r.audit.allOutboundText()).not.toContain("KEYBODYLINE");
  });

  it("제외 규칙은 이름이 폴더 규칙이든 파일 규칙이든 걸리면 목록에도 나오지 않는다", async () => {
    const r = root();
    writeFileSync(join(r.dir, "secrets"), "API 비밀 모음"); // 확장자 없는 파일. 폴더 규칙(secrets)에 걸리는 이름
    writeFileSync(join(r.dir, "private"), "x");
    mkdirSync(join(r.dir, "credentials")); // 파일 규칙(credentials)에 걸리는 이름의 폴더
    writeFileSync(join(r.dir, "credentials", "a.txt"), "x");
    writeFileSync(join(r.dir, "보통문서.txt"), "보통 문서");
    const list = (await r.call("workspace_list", { path: ".", depth: 2 })).text;
    expect(list).toContain("보통문서.txt");
    for (const hidden of ["secrets", "private", "credentials"]) expect(list, hidden).not.toContain(hidden);
    expect((await r.call("workspace_read", { path: "secrets" })).isError).toBe(true);
  });
});
