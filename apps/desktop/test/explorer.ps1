param([string]$Folder, [string]$Mode = "open")
$shell = New-Object -ComObject Shell.Application
if ($Mode -eq "open") {
  Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class DrcoEx { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, int flags, int extra); }
"@
  Start-Process explorer.exe -ArgumentList "`"$Folder`""
  $hwnd = $null
  for ($i = 0; $i -lt 20 -and -not $hwnd; $i++) {
    Start-Sleep -Milliseconds 300
    foreach ($win in @($shell.Windows())) { try { if ($win.Document.Folder.Self.Path -eq $Folder) { $hwnd = [IntPtr][int64]$win.HWND } } catch {} }
  }
  if ($hwnd) {
    # 다른 프로그램이 앞에 있을 때 창을 앞으로 가져오려면 사용자 입력이 있었던 것처럼 Alt 를 한 번 누른다(시험 도우미)
    [DrcoEx]::keybd_event(0x12, 0, 0, 0); [DrcoEx]::keybd_event(0x12, 0, 2, 0)
    [void][DrcoEx]::SetForegroundWindow($hwnd)
  }
  Start-Sleep -Milliseconds 800
} else {
  foreach ($win in @($shell.Windows())) { try { if ($win.Document.Folder.Self.Path -eq $Folder) { $win.Quit() } } catch {} }
}
