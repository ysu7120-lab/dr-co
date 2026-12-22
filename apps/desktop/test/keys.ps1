param([int]$N = 1, [int]$GapMs = 1500, [string]$Out)
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class DrcoKeys { [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, int flags, int extra); }
"@
for ($i = 0; $i -lt $N; $i++) {
  Start-Sleep -Milliseconds $GapMs
  $t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  Add-Content -Path $Out -Value $t
  [DrcoKeys]::keybd_event(0x11, 0, 0, 0); [DrcoKeys]::keybd_event(0x12, 0, 0, 0); [DrcoKeys]::keybd_event(0x44, 0, 0, 0)
  Start-Sleep -Milliseconds 40
  [DrcoKeys]::keybd_event(0x44, 0, 2, 0); [DrcoKeys]::keybd_event(0x12, 0, 2, 0); [DrcoKeys]::keybd_event(0x11, 0, 2, 0)
}
