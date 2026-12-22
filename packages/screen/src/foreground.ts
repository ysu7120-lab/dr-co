import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Foreground {
  /** 창 핸들(돌아갈 때 쓴다) */
  hwnd?: number;
  pid: number;
  /** 실행 파일 이름(확장자 없음, 소문자): explorer, chrome, winword … */
  exe: string;
  title: string;
  /** 탐색기 창이면 그 창이 보고 있는 폴더(드라이브 경로일 때만) */
  folder: string | null;
}

const PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class DrcoFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, int flags, int extra);
}
"@
$shell = New-Object -ComObject Shell.Application
[Console]::Out.WriteLine('ready')
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $parts = $line.Split(' ')
  $reqId = $parts[1]
  if ($parts[0] -eq 'r') {
    $target = [IntPtr][int64]($parts[2])
    $ok = $false
    if ([DrcoFg]::IsWindow($target)) {
      [DrcoFg]::keybd_event(0x12, 0, 0, 0); [DrcoFg]::keybd_event(0x12, 0, 2, 0)
      $ok = [DrcoFg]::SetForegroundWindow($target)
    }
    [Console]::Out.WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes((@{ id = $reqId; restored = $ok } | ConvertTo-Json -Compress))))
    continue
  }
  $h = [DrcoFg]::GetForegroundWindow()
  $procId = 0
  [void][DrcoFg]::GetWindowThreadProcessId($h, [ref]$procId)
  $sb = New-Object System.Text.StringBuilder 512
  [void][DrcoFg]::GetWindowText($h, $sb, 512)
  $name = ''
  try { $name = (Get-Process -Id $procId).ProcessName.ToLower() } catch {}
  $folder = $null
  if ($name -eq 'explorer') {
    foreach ($w in $shell.Windows()) {
      if ($w.HWND -eq [int64]$h) {
        try { $p = $w.Document.Folder.Self.Path; if ($p -match '^[A-Za-z]:\\') { $folder = $p } } catch {}
      }
    }
  }
  $o = @{ id = $reqId; hwnd = [int64]$h; pid = $procId; exe = $name; title = $sb.ToString(); folder = $folder } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($o)))
}
`;

/**
 * 지금 앞에 있는 창을 알려 주는 상주 도우미(PowerShell 한 개를 계속 띄워 둔다). 단축키를 누른 순간 바로 물어볼 수 있게
 * 앱을 켤 때 미리 띄운다. 호출한 순간의 앞 창만 알고, 계속 지켜보지 않는다.
 */
export class ForegroundProbe {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  /** 요청 번호 → 응답을 기다리는 쪽. 시간이 지나 포기한 요청의 응답이 늦게 와도 다른 요청과 섞이지 않는다 */
  private pending = new Map<string, (o: Record<string, unknown> | null) => void>();
  private seq = 0;

  constructor(private readonly dir: string) {}

  start(): Promise<void> {
    if (this.ready) return this.ready;
    mkdirSync(this.dir, { recursive: true });
    const script = join(this.dir, "foreground.ps1");
    writeFileSync(script, "\uFEFF" + PS, "utf8");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    let buf = "";
    let onReady: (() => void) | null = null;
    let onFail: ((e: Error) => void) | null = null;
    const ready = new Promise<void>((resolve, reject) => { onReady = resolve; onFail = reject; });
    this.ready = ready;
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === "ready") { onReady?.(); continue; }
        let o: Record<string, unknown>;
        try { o = JSON.parse(Buffer.from(line, "base64").toString("utf8")) as Record<string, unknown>; } catch { continue; }
        const cb = this.pending.get(String(o.id));
        if (cb) { this.pending.delete(String(o.id)); cb(o); } // 기다리는 쪽이 없는(늦게 온) 응답은 버린다
      }
    });
    child.on("error", () => onFail?.(new Error("앞 창 도우미를 시작하지 못했다")));
    child.on("close", () => {
      onFail?.(new Error("앞 창 도우미가 끝났다"));
      if (this.child !== child) return; // 이미 새 도우미로 바뀌었다
      this.child = null;
      this.ready = null;
      for (const cb of this.pending.values()) cb(null);
      this.pending.clear();
    });
    ready.catch(() => undefined);
    return ready;
  }

  private async ask(cmd: string, arg: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    try {
      await this.start();
    } catch {
      return null;
    }
    const child = this.child;
    if (!child) return null;
    const id = String(++this.seq);
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve(null); }, timeoutMs);
      this.pending.set(id, (o) => { clearTimeout(t); resolve(o); });
      child.stdin.write(`${cmd} ${id}${arg ? " " + arg : ""}\n`);
    });
  }

  async query(timeoutMs = 1500): Promise<Foreground | null> {
    const o = await this.ask("q", "", timeoutMs);
    if (!o || typeof o.exe !== "string") return null;
    return { hwnd: Number(o.hwnd), pid: Number(o.pid), exe: o.exe, title: String(o.title ?? ""), folder: typeof o.folder === "string" ? o.folder : null };
  }

  /** 오버레이를 닫을 때, 부르기 전에 쓰던 창으로 돌아간다 */
  async restore(hwnd: number, timeoutMs = 1500): Promise<boolean> {
    const o = await this.ask("r", String(Math.trunc(hwnd)), timeoutMs);
    return !!o && o.restored === true;
  }

  stop(): void {
    const c = this.child;
    this.child = null;
    this.ready = null;
    for (const cb of this.pending.values()) cb(null);
    this.pending.clear();
    c?.kill();
  }
}
