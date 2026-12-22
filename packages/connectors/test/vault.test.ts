import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WindowsCredentialVault } from "../src/vault.js";

describe("Windows 자격 증명 관리자 보관소 (실제 자격 증명 관리자)", () => {
  it("저장·읽기·삭제가 되고, 다른 PowerShell 프로세스(새 보관소 객체)에서도 읽힌다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "drco-vault-"));
    const key = `test:${Date.now()}`;
    const secret = "tok-시험용-" + "x".repeat(300) + "-END";
    const v1 = new WindowsCredentialVault(dir, "DrCoTest:");
    await v1.set(key, secret);
    const v2 = new WindowsCredentialVault(dir, "DrCoTest:"); // 캐시 없는 새 객체
    expect(await v2.get(key)).toBe(secret);
    const list = execFileSync("cmdkey", ["/list"], { encoding: "utf8" });
    expect(list).toContain(`DrCoTest:${key}`);
    expect(list).not.toContain("tok-시험용"); // 목록에는 비밀이 나오지 않는다
    // 스크립트 폴더(디스크)에 비밀이 없다
    for (const n of readdirSync(dir)) expect(readFileSync(join(dir, n), "utf8")).not.toContain("tok-시험용");
    await v2.delete(key);
    expect(await new WindowsCredentialVault(dir, "DrCoTest:").get(key)).toBeNull();
    expect(execFileSync("cmdkey", ["/list"], { encoding: "utf8" })).not.toContain(`DrCoTest:${key}`);
    void statSync;
  }, 60_000);
});
