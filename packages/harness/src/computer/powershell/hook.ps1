
$TAG = 0
if ($env:TAG) { $TAG = [int64]$env:TAG }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HlHook {
  public delegate IntPtr Proc(int nCode, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct KBD { public uint vk; public uint scan; public uint flags; public uint time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct MS { public POINT pt; public uint data; public uint flags; public uint time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }
  [DllImport("user32.dll")] public static extern IntPtr SetWindowsHookEx(int id, Proc p, IntPtr h, uint t);
  [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr h, uint f, uint l);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
}
'@
$script:keyHook = [IntPtr]::Zero
$script:mouseHook = [IntPtr]::Zero
$emit = { param($kind,$tagged,$escape) $o = [ordered]@{ kind=$kind; tagged=[bool]$tagged; escape=[bool]$escape }; [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)) }
$keyProc = [HlHook+Proc]{ param($n,$w,$l)
  if ($n -ge 0) {
    $k = [Runtime.InteropServices.Marshal]::PtrToStructure($l, [type][HlHook+KBD])
    $code = [int]$w
    if ($code -eq 0x0100 -or $code -eq 0x0104) { & $emit "key_down" ($k.extra.ToUInt64() -eq [uint64]$TAG) ($k.vk -eq 0x1B) }
    elseif ($code -eq 0x0101 -or $code -eq 0x0105) { & $emit "key_up" ($k.extra.ToUInt64() -eq [uint64]$TAG) $false }
  }
  [HlHook]::CallNextHookEx($script:keyHook,$n,$w,$l)
}
$mouseProc = [HlHook+Proc]{ param($n,$w,$l)
  if ($n -ge 0) {
    $m = [Runtime.InteropServices.Marshal]::PtrToStructure($l, [type][HlHook+MS])
    $code = [int]$w
    $tagged = $m.extra.ToUInt64() -eq [uint64]$TAG
    if ($code -eq 0x0200) { & $emit "mouse_move" $tagged $false }
    elseif ($code -eq 0x0201 -or $code -eq 0x0204 -or $code -eq 0x0207 -or $code -eq 0x020B) { & $emit "mouse_down" $tagged $false }
    elseif ($code -eq 0x0202 -or $code -eq 0x0205 -or $code -eq 0x0208 -or $code -eq 0x020C) { & $emit "mouse_up" $tagged $false }
    elseif ($code -eq 0x020A -or $code -eq 0x020E -or $code -eq 0x020E) { & $emit "scroll" $tagged $false }
  }
  [HlHook]::CallNextHookEx($script:mouseHook,$n,$w,$l)
}
$script:keyHook = [HlHook]::SetWindowsHookEx(13,$keyProc,[IntPtr]::Zero,0)
$script:mouseHook = [HlHook]::SetWindowsHookEx(14,$mouseProc,[IntPtr]::Zero,0)
if ($script:keyHook -eq [IntPtr]::Zero -or $script:mouseHook -eq [IntPtr]::Zero) { Write-Output "{\"kind\":\"error\",\"tagged\":false}"; exit 1 }
while ($true) { $msg = New-Object HlHook+MSG; $r = [HlHook]::GetMessage([ref]$msg,[IntPtr]::Zero,0,0); if ($r -le 0) { break } }
[HlHook]::UnhookWindowsHookEx($script:keyHook) | Out-Null
[HlHook]::UnhookWindowsHookEx($script:mouseHook) | Out-Null
