import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 비밀(토큰)을 보관하는 곳. 디스크의 일반 파일·DB·로그에는 토큰을 두지 않는다. */
export interface TokenVault {
  set(key: string, secret: string): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
}

export class MemoryVault implements TokenVault {
  readonly data = new Map<string, string>();
  async set(k: string, s: string) { this.data.set(k, s); }
  async get(k: string) { return this.data.get(k) ?? null; }
  async delete(k: string) { this.data.delete(k); }
}

const PS = String.raw`
param()
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DrcoCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredWriteW(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredReadW(string target, int type, int flags, out IntPtr p);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr p);
}
"@
$req = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json
$target = $req.target
if ($req.op -eq 'set') {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($req.secret)
  $ptr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
  [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $ptr, $bytes.Length)
  $c = New-Object DrcoCred+CREDENTIAL
  $c.Type = 1; $c.TargetName = $target; $c.CredentialBlobSize = $bytes.Length; $c.CredentialBlob = $ptr; $c.Persist = 2; $c.UserName = 'drco'
  $ok = [DrcoCred]::CredWriteW([ref]$c, 0)
  [System.Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)
  if (-not $ok) { throw "CredWrite failed: $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  Write-Output 'ok'
} elseif ($req.op -eq 'get') {
  $p = [IntPtr]::Zero
  if (-not [DrcoCred]::CredReadW($target, 1, 0, [ref]$p)) { Write-Output '{"found":false}'; exit 0 }
  $c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($p, [Type][DrcoCred+CREDENTIAL])
  $buf = New-Object byte[] $c.CredentialBlobSize
  [System.Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $buf, 0, $c.CredentialBlobSize)
  [DrcoCred]::CredFree($p)
  $s = [System.Text.Encoding]::UTF8.GetString($buf)
  Write-Output (@{found=$true; secret=[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($s))} | ConvertTo-Json -Compress)
} elseif ($req.op -eq 'delete') {
  [void][DrcoCred]::CredDeleteW($target, 1, 0)
  Write-Output 'ok'
}
`;

/**
 * Windows 자격 증명 관리자(일반 자격 증명, 이 PC에만 보관)에 토큰을 둔다. 별도 네이티브 모듈 없이 PowerShell 로 advapi32 를 부른다.
 * 비밀은 명령줄이 아니라 표준 입력으로만 넘기고, 같은 실행 동안은 메모리에서만 다시 읽는다.
 */
export class WindowsCredentialVault implements TokenVault {
  private readonly script: string;
  private readonly cache = new Map<string, string | null>();
  constructor(scriptDir: string, private readonly prefix = "DrCo:") {
    mkdirSync(scriptDir, { recursive: true });
    this.script = join(scriptDir, "cred.ps1");
    writeFileSync(this.script, "\uFEFF" + PS, "utf8"); // 비밀이 없는 고정 스크립트
  }
  private call(req: Record<string, unknown>): Promise<string> {
    return new Promise((resolve, reject) => {
      const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      p.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`자격 증명 관리자 오류: ${err.split("\n")[0] ?? code}`))));
      p.stdin.end(Buffer.from(JSON.stringify(req), "utf8").toString("base64")); // 콘솔 코드 페이지와 무관하게 ASCII 로 넘긴다
    });
  }
  async set(key: string, secret: string): Promise<void> {
    if (Buffer.byteLength(secret) > 2500) throw new Error("토큰이 자격 증명 관리자 한도(2.5KB)보다 크다");
    await this.call({ op: "set", target: this.prefix + key, secret });
    this.cache.set(key, secret);
  }
  async get(key: string): Promise<string | null> {
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    const r = JSON.parse(await this.call({ op: "get", target: this.prefix + key })) as { found: boolean; secret?: string };
    const v = r.found ? Buffer.from(r.secret ?? "", "base64").toString("utf8") : null;
    this.cache.set(key, v);
    return v;
  }
  async delete(key: string): Promise<void> {
    await this.call({ op: "delete", target: this.prefix + key });
    this.cache.delete(key);
  }
}
