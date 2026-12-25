# worker.ps1 — resident Windows desktop worker (one process for many actions).
# Input:  one base64(UTF8 JSON) line per request on stdin: { "action": "...", ... }
# Output: one compact JSON line per request on stdout: { "ok": true, ... } | { "ok": false, "error": "..." }
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; $OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }

try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing -ErrorAction Stop
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class CUW {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] p, int cb);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int t, bool repaint);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern bool StretchBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, int sw, int sh, uint rop);
  [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
  [DllImport("gdi32.dll")] public static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr prev);
  public static INPUT K(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = 1; i.U.ki.wVk = vk; i.U.ki.wScan = scan; i.U.ki.dwFlags = flags; i.U.ki.time = 0; i.U.ki.dwExtraInfo = new IntPtr(0x05C7D1FE); return i; }
  public static INPUT M(uint mouseData, uint flags) { INPUT i = new INPUT(); i.type = 0; i.U.mi.dx = 0; i.U.mi.dy = 0; i.U.mi.mouseData = mouseData; i.U.mi.dwFlags = flags; i.U.mi.time = 0; i.U.mi.dwExtraInfo = new IntPtr(0x05C7D1FE); return i; }
  public static void Send(INPUT[] a) { SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }
  public static void Wheel(uint signedDelta) { INPUT[] a = new INPUT[1]; a[0] = M(signedDelta, 0x0800); Send(a); }
  public static void KeyDown(ushort vk) { INPUT[] a = new INPUT[1]; a[0] = K(vk, 0, 0); Send(a); }
  public static void KeyUp(ushort vk) { INPUT[] a = new INPUT[1]; a[0] = K(vk, 0, 0x0002); Send(a); }
  public static void CharDown(char c) { INPUT[] a = new INPUT[1]; a[0] = K(0, (ushort)c, 0x0004); Send(a); }
  public static void CharUp(char c) { INPUT[] a = new INPUT[1]; a[0] = K(0, (ushort)c, 0x0004 | 0x0002); Send(a); }
  // 参考 pywinauto/AutoHotkey：附加线程输入 + BringWindowToTop + SwitchToThisWindow + SetForegroundWindow，
  // 再校验前台窗口；UWP/ApplicationFrameHost 主窗口无效时继续尝试其子窗口。
  static bool TryActivate(IntPtr h) {
    if (h == IntPtr.Zero || !IsWindow(h)) return false;
    if (GetForegroundWindow() == h) return true;
    try { ShowWindow(h, 9); } catch { }
    uint dummy = 0;
    uint foreThread = GetWindowThreadProcessId(GetForegroundWindow(), out dummy);
    uint targetThread = GetWindowThreadProcessId(h, out dummy);
    uint current = GetCurrentThreadId();
    bool attachedFore = foreThread != 0 && foreThread != current && AttachThreadInput(current, foreThread, true);
    bool attachedTarget = targetThread != 0 && targetThread != current && AttachThreadInput(current, targetThread, true);
    try {
      BringWindowToTop(h);
      SwitchToThisWindow(h, true);
      SetForegroundWindow(h);
      SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
      BringWindowToTop(h);
      SetForegroundWindow(h);
    } finally {
      if (attachedTarget) AttachThreadInput(current, targetThread, false);
      if (attachedFore) AttachThreadInput(current, foreThread, false);
    }
    return GetForegroundWindow() == h;
  }
  public static bool Activate(IntPtr h) {
    if (TryActivate(h)) return true;
    IntPtr child = GetWindow(h, 5); // GW_CHILD
    int guard = 0;
    while (child != IntPtr.Zero && guard++ < 64) {
      if (IsWindowVisible(child) && TryActivate(child)) return true;
      child = GetWindow(child, 2);  // GW_HWNDNEXT
    }
    return false;
  }
  public static IntPtr CaptureScaled(int sx, int sy, int sw, int sh, int dw, int dh) {
    IntPtr screen = GetDC(IntPtr.Zero);
    if (screen == IntPtr.Zero) return IntPtr.Zero;
    IntPtr mem = CreateCompatibleDC(screen);
    IntPtr hbmp = CreateCompatibleBitmap(screen, dw, dh);
    if (mem == IntPtr.Zero || hbmp == IntPtr.Zero) {
      if (mem != IntPtr.Zero) DeleteDC(mem);
      ReleaseDC(IntPtr.Zero, screen);
      return IntPtr.Zero;
    }
    IntPtr old = SelectObject(mem, hbmp);
    SetStretchBltMode(mem, 4);
    SetBrushOrgEx(mem, 0, 0, IntPtr.Zero);
    bool ok = StretchBlt(mem, 0, 0, dw, dh, screen, sx, sy, sw, sh, 0x00CC0020 | 0x40000000);
    SelectObject(mem, old);
    DeleteDC(mem);
    ReleaseDC(IntPtr.Zero, screen);
    if (!ok) { DeleteObject(hbmp); return IntPtr.Zero; }
    return hbmp;
  }
}
/*__HUMAN_INPUT_CS__*/
'@ -ErrorAction Stop
  try { [void][CUW]::SetProcessDPIAware() } catch { }
} catch {
  $initError = 'worker init failed: ' + $_.Exception.Message
  [Console]::Out.WriteLine((@{ ok = $false; error = $initError } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  exit 1
}

function Fail([string]$msg) { throw $msg }
function To-U32([int]$v) { if ($v -lt 0) { return [uint32]($v + 4294967296) }; return [uint32]$v }

$script:VK = @{
  'ctrl'=0x11; 'control'=0x11; 'shift'=0x10; 'alt'=0x12; 'super'=0x5B; 'meta'=0x5B; 'win'=0x5B; 'cmd'=0x5B;
  'enter'=0x0D; 'return'=0x0D; 'tab'=0x09; 'esc'=0x1B; 'escape'=0x1B; 'space'=0x20; 'backspace'=0x08;
  'delete'=0x2E; 'del'=0x2E; 'insert'=0x2D; 'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pagedown'=0x22;
  'up'=0x26; 'down'=0x28; 'left'=0x25; 'right'=0x27; 'clear'=0x0C;
  'pause'=0x13; 'prtsc'=0x2C; 'printscreen'=0x2C; 'scrolllock'=0x91; 'numlock'=0x90; 'capslock'=0x14;
  'add'=0x6B; 'subtract'=0x6D; 'multiply'=0x6A; 'divide'=0x6F; 'decimal'=0x6E;
}
for ($i = 1; $i -le 24; $i++) { $script:VK["f$i"] = 0x6F + $i }
for ($i = 0; $i -lt 26; $i++) { $k = [string][char](0x61 + $i); $script:VK[$k] = 0x41 + $i }
for ($i = 0; $i -lt 10; $i++) { $script:VK[[string]$i] = 0x30 + $i }

function Get-CursorJson {
  $p = New-Object CUW+POINT
  [CUW]::GetCursorPos([ref]$p) | Out-Null
  return @($p.X, $p.Y)
}

function Resolve-Key($name) {
  $n = ([string]$name).Trim().ToLowerInvariant()
  if ($script:VK.ContainsKey($n)) { return @{ vk = [UInt16]$script:VK[$n] } }
  if ($n.Length -eq 1) {
    $c = $n[0]
    if ($c -ge 'a' -and $c -le 'z') { return @{ vk = [UInt16](0x41 + ([int]$c - 97)) } }
    if ($c -ge '0' -and $c -le '9') { return @{ vk = [UInt16](0x30 + ([int]$c - 48)) } }
    return @{ ch = [char]$c }
  }
  return $null
}

function Get-ForegroundInfo {
  $h = [CUW]::GetForegroundWindow()
  $sb = New-Object Text.StringBuilder 512
  [void][CUW]::GetWindowText($h, $sb, $sb.Capacity)
  $procId = 0
  [void][CUW]::GetWindowThreadProcessId($h, [ref]$procId)
  return @{ handle = [int64]$h; title = $sb.ToString(); pid = [int]$procId }
}

$script:UiaLoaded = $false
function Require-Uia {
  if ($script:UiaLoaded) { return }
  Add-Type -AssemblyName UIAutomationClient | Out-Null
  Add-Type -AssemblyName UIAutomationTypes | Out-Null
  Add-Type -AssemblyName WindowsBase | Out-Null
  $script:UiaLoaded = $true
}

function Get-ProcessName($procId) {
  try { return ([System.Diagnostics.Process]::GetProcessById([int]$procId)).ProcessName } catch { return '' }
}

function Get-WindowElementRect($el) {
  try {
    $r = $el.Current.BoundingRectangle
    if ($r.IsEmpty) { return $null }
    return @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
  } catch { return $null }
}

function Get-WindowList {
  Require-Uia
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = [System.Windows.Automation.Condition]::TrueCondition
  $kids = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  $screen = Get-WindowElementRect $root
  if ($null -eq $screen) {
    try {
      $vb = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $screen = @{ x = [int]$vb.X; y = [int]$vb.Y; w = [int]$vb.Width; h = [int]$vb.Height }
    } catch { $screen = $null }
  }
  $out = @()
  for ($i = 0; $i -lt $kids.Count; $i++) {
    $e = $kids.Item($i)
    try {
      $handle = [int64]$e.Current.NativeWindowHandle
      if ($handle -eq 0) { continue }
      if (-not [CUW]::IsWindowVisible([IntPtr]$handle)) { continue }
      $minimized = $false
      try { $minimized = [CUW]::IsIconic([IntPtr]$handle) } catch { }
      $rect = Get-WindowElementRect $e
      if ($minimized) {
        # 最小化窗口的 UIA 矩形常为屏幕外坐标或零尺寸，仅保留合理矩形；仍列出并标记 [已最小化]
        if ($null -ne $rect -and ([int]$rect.w -le 0 -or [int]$rect.h -le 0 -or [int]$rect.x -lt -20000 -or [int]$rect.y -lt -20000)) { $rect = $null }
      } else {
        if ($e.Current.IsOffscreen) { continue }
        if ($null -eq $rect) { continue }
        if ([int]$rect.w -le 0 -or [int]$rect.h -le 0) { continue }
        if ($screen -ne $null) {
          $rx = [int]$rect.x; $ry = [int]$rect.y; $rw = [int]$rect.w; $rh = [int]$rect.h
          $sx = [int]$screen.x; $sy = [int]$screen.y; $sw = [int]$screen.w; $sh = [int]$screen.h
          if (($rx + $rw) -le $sx -or $rx -ge ($sx + $sw) -or ($ry + $rh) -le $sy -or $ry -ge ($sy + $sh)) { continue }
        }
      }
      $procId = [int]$e.Current.ProcessId
      $proc = $null
      try { $proc = [System.Diagnostics.Process]::GetProcessById($procId) } catch { $proc = $null }
      if ($null -eq $proc) { continue }
      $startedAt = $null
      try { $startedAt = $proc.StartTime.ToUniversalTime().ToString('o') } catch { }
      $out += @{
        handle = $handle
        title = $e.Current.Name
        pid = $procId
        process = $proc.ProcessName
        rect = $rect
        focused = $e.Current.HasKeyboardFocus
        minimized = $minimized
        startedAt = $startedAt
      }
    } catch { }
  }
  return $out
}

function Get-WindowInfo([int64]$h) {
  $sb = New-Object Text.StringBuilder 512
  [void][CUW]::GetWindowText([IntPtr]$h, $sb, $sb.Capacity)
  $procId = 0
  [void][CUW]::GetWindowThreadProcessId([IntPtr]$h, [ref]$procId)
  return @{ handle = $h; title = $sb.ToString(); pid = [int]$procId; process = (Get-ProcessName $procId) }
}

function Get-WindowElement([string]$handle) {
  $h = [int64]$handle
  try {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
    if ($el -ne $null) { return $el }
  } catch { }
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = [System.Windows.Automation.Condition]::TrueCondition
  $kids = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  for ($i = 0; $i -lt $kids.Count; $i++) {
    $e = $kids.Item($i)
    try { if ([int64]$e.Current.NativeWindowHandle -eq $h) { return $e } } catch { }
  }
  return $null
}

function Get-ControlRole($el) {
  try { return ($el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '') } catch { return 'Unknown' }
}

function Get-FocusedValue($el) {
  $val = $null
  try {
    $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp -ne $null) { $val = [string]$vp.Current.Value }
  } catch { }
  if ($null -eq $val) {
    try {
      $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
      if ($tp -ne $null) { $val = [string]$tp.DocumentRange.GetText(160) }
    } catch { }
  }
  return $val
}

function Get-UiState {
  $state = @{ window = $null; focus = $null }
  try {
    $fg = Get-ForegroundInfo
    $state.window = @{ handle = [int64]$fg.handle; title = [string]$fg.title }
  } catch { }
  try {
    Require-Uia
    $fe = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($fe -ne $null) {
      $role = Get-ControlRole $fe
      $name = ''
      try { $name = [string]$fe.Current.Name } catch { }
      $state.focus = @{ role = $role; name = $name; value = (Get-FocusedValue $fe) }
    }
  } catch { }
  return $state
}

function Add-UiState($body, $before) {
  try {
    Start-Sleep -Milliseconds 120
    $body.state = @{ before = $before; after = (Get-UiState) }
  } catch { }
  return $body
}

function New-UiaNode($el) {
  $role = Get-ControlRole $el
  $name = ''
  try { $name = $el.Current.Name } catch { }
  $autoId = ''
  try { $autoId = $el.Current.AutomationId } catch { }
  $key = '' + $role + '|' + $name + '|' + $autoId
  $nth = 0
  if ($script:CU_Seen.ContainsKey($key)) { $nth = $script:CU_Seen[$key] + 1 }
  $script:CU_Seen[$key] = $nth
  $node = @{
    element = $el
    role = $role
    name = $name
    autoId = $autoId
    nth = $nth
    rect = (Get-WindowElementRect $el)
    enabled = $true
    focusable = $false
    value = $null
  }
  try { $node.enabled = $el.Current.IsEnabled } catch { }
  try { $node.focusable = $el.Current.IsKeyboardFocusable } catch { }
  try {
    $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp -ne $null) { $node.value = $vp.Current.Value }
  } catch { }
  return $node
}

function Walk-Tree($el, [int]$depth, [int]$maxDepth) {
  $out = New-Object System.Collections.ArrayList
  if ($depth -gt $maxDepth) { return ,$out }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $child = $walker.GetFirstChild($el)
  if ($child -eq $null) { $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker; $child = $walker.GetFirstChild($el) }
  while ($child -ne $null) {
    if ($script:CU_Budget -le 0) { break }
    $script:CU_Budget = $script:CU_Budget - 1
    [void]$out.Add((New-UiaNode $child))
    $sub = Walk-Tree $child ($depth + 1) $maxDepth
    foreach ($x in $sub) { [void]$out.Add($x) }
    $child = $walker.GetNextSibling($child)
  }
  return ,$out
}

function Collect-Nodes($win, [int]$maxDepth, [int]$maxNodes) {
  $script:CU_Budget = $maxNodes
  $script:CU_Seen = @{}
  return ,(Walk-Tree $win 0 $maxDepth)
}

function New-Locator($handle, $node) {
  $safe = ($node.name -replace '\|', '/')
  $auto = ($node.autoId -replace '\|', '/')
  return 'hwnd=' + $handle + '|role=' + $node.role + '|name=' + $safe + '|nth=' + $node.nth + '|auto=' + $auto
}

function Parse-Locator([string]$locator) {
  $map = @{}
  $alias = @{ h = 'hwnd'; r = 'role'; n = 'name'; i = 'nth'; a = 'auto' }
  foreach ($part in $locator.Split('|')) {
    $kv = $part.Split('=', 2)
    if ($kv.Count -eq 2) {
      $k = $kv[0]
      if ($alias.ContainsKey($k)) { $k = $alias[$k] }
      $map[$k] = $kv[1]
    }
  }
  return $map
}

function Find-ElementByLocator([string]$locator) {
  $map = Parse-Locator $locator
  if (-not $map.ContainsKey('hwnd')) { return $null }
  $win = Get-WindowElement $map['hwnd']
  if ($win -eq $null) { return $null }
  $nodes = Collect-Nodes $win 12 2000
  foreach ($n in $nodes) {
    if ($n.role -ne $map['role']) { continue }
    $wantName = $map['name']
    if ($wantName -ne $null -and $n.name -ne $wantName) { continue }
    if ($map.ContainsKey('auto') -and $map['auto'] -ne '') {
      if ([string]$n.autoId -ne $map['auto']) { continue }
      return @{ window = $win; element = $n.element; node = $n }
    }
    if ($map.ContainsKey('nth') -and ([string]$n.nth) -ne $map['nth']) { continue }
    return @{ window = $win; element = $n.element; node = $n }
  }
  return $null
}

function Save-ImageFile($img, [string]$outPath) {
  $ext = [System.IO.Path]::GetExtension($outPath).ToLowerInvariant()
  if ($ext -eq '.jpg' -or $ext -eq '.jpeg') {
    if ($null -eq $script:JpegCodec) {
      $script:JpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      $script:JpegParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $script:JpegParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]90)
    }
    $img.Save($outPath, $script:JpegCodec, $script:JpegParams)
  } else {
    $img.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  }
}

function Invoke-Screenshot($cfg) {
  $outPath = [string]$cfg.outPath
  if ([string]::IsNullOrWhiteSpace($outPath)) { Fail('outPath is required') }
  $dir = [System.IO.Path]::GetDirectoryName($outPath)
  if (-not [string]::IsNullOrWhiteSpace($dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }

  $scale = 1.0
  if ($null -ne $cfg.scale) { $scale = [double]$cfg.scale; if ($scale -le 0 -or $scale -gt 1) { $scale = 1.0 } }

  $vb = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $vx = [int]$vb.X; $vy = [int]$vb.Y
  $vw = [int]$vb.Width; $vh = [int]$vb.Height
  $hasRegion = ($null -ne $cfg.region -and @($cfg.region).Count -eq 4)

  $dst = $null
  try {
    # 单屏全屏缩放快路径：一次 StretchBlt 直接抓成目标尺寸，省去全尺寸位图和二次缩放
    if (-not $hasRegion -and $vx -eq 0 -and $vy -eq 0) {
      $fastScale = $scale
      if ($null -ne $cfg.maxEdge) {
        $me = [double]$cfg.maxEdge
        if ($me -gt 0) {
          $maxDim0 = [Math]::Max($vw, $vh)
          if ($maxDim0 -gt 0 -and ($maxDim0 * $fastScale) -gt $me) {
            $cap0 = [Math]::Floor(($me / $maxDim0) * 1000) / 1000
            if ($cap0 -lt 0.1) { $cap0 = 0.1 }
            if ($cap0 -lt $fastScale) { $fastScale = $cap0 }
          }
        }
      }
      if ($fastScale -lt 1.0) {
        $tw = [int][Math]::Round($vw * $fastScale); $th = [int][Math]::Round($vh * $fastScale)
        if ($tw -gt 0 -and $th -gt 0 -and ($tw -ne $vw -or $th -ne $vh)) {
          $hb = [CUW]::CaptureScaled(0, 0, $vw, $vh, $tw, $th)
          if ($hb -ne [IntPtr]::Zero) {
            try { $dst = [System.Drawing.Image]::FromHbitmap($hb) } finally { [void][CUW]::DeleteObject($hb) }
            $scale = $fastScale
          }
        }
      }
    }

    if ($null -eq $dst) {
      $dst = New-Object System.Drawing.Bitmap($vw, $vh)
      $g = [System.Drawing.Graphics]::FromImage($dst)
      try { $g.CopyFromScreen($vx, $vy, 0, 0, (New-Object System.Drawing.Size($vw, $vh))) }
      finally { $g.Dispose() }

      if ($hasRegion) {
        $rx0 = [double]$cfg.region[0]; $ry0 = [double]$cfg.region[1]
        $rx1 = [double]$cfg.region[2]; $ry1 = [double]$cfg.region[3]
        $px0 = [int][Math]::Floor($rx0 * $vw); $py0 = [int][Math]::Floor($ry0 * $vh)
        $px1 = [int][Math]::Ceiling($rx1 * $vw); $py1 = [int][Math]::Ceiling($ry1 * $vh)
        if ($px1 -gt $px0 -and $py1 -gt $py0 -and $px0 -ge 0 -and $py0 -ge 0) {
          $pw = $px1 - $px0; $ph = $py1 - $py0
          $crop = New-Object System.Drawing.Bitmap($pw, $ph)
          $cg = [System.Drawing.Graphics]::FromImage($crop)
          try {
            $cg.DrawImage($dst, (New-Object System.Drawing.Rectangle(0, 0, $pw, $ph)), (New-Object System.Drawing.Rectangle($px0, $py0, $pw, $ph)), [System.Drawing.GraphicsUnit]::Pixel)
          } finally { $cg.Dispose() }
          $dst.Dispose()
          $dst = $crop
          $vw = $pw; $vh = $ph
          $vx += $px0; $vy += $py0
        }
      }

      if ($null -ne $cfg.maxEdge) {
        $me = [double]$cfg.maxEdge
        if ($me -gt 0) {
          $maxDim = [Math]::Max($vw, $vh)
          if ($maxDim -gt 0 -and ($maxDim * $scale) -gt $me) {
            $cap = [Math]::Floor(($me / $maxDim) * 1000) / 1000
            if ($cap -lt 0.1) { $cap = 0.1 }
            if ($cap -lt $scale) { $scale = $cap }
          }
        }
      }

      if ($scale -lt 1.0) {
        $sw = [int][Math]::Round($vw * $scale); $sh = [int][Math]::Round($vh * $scale)
        if ($sw -gt 0 -and $sh -gt 0 -and ($sw -ne $vw -or $sh -ne $vh)) {
          $scaled = New-Object System.Drawing.Bitmap($sw, $sh)
          $sg = [System.Drawing.Graphics]::FromImage($scaled)
          try {
            $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $sg.DrawImage($dst, 0, 0, $sw, $sh)
          } finally { $sg.Dispose() }
          $dst.Dispose()
          $dst = $scaled
        }
      }
    }

    Save-ImageFile $dst $outPath
  } catch {
    Fail("screenshot failed: $($_.Exception.Message)")
  } finally {
    if ($dst) { $dst.Dispose() }
  }
  return @{ ok = $true; path = $outPath; width = $vw; height = $vh; virtual_offset = @($vx, $vy); scale = $scale }
}

while ($true) {
  $line = $null
  try { $line = [Console]::In.ReadLine() } catch { break }
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  $resp = $null
  try {
    $cfg = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json)
    $action = [string]$cfg.action
    $human = $true; if ($null -ne $cfg.human) { $human = [bool]$cfg.human }
    $speed = 2.0
    if ($null -ne $cfg.inputSpeed) { try { $speed = [double]$cfg.inputSpeed } catch { $speed = 2.0 } }
    if ($speed -lt 0.5) { $speed = 0.5 }
    if ($speed -gt 5.0) { $speed = 5.0 }
    switch ($action) {
      'getpos' { $resp = @{ ok = $true; cursor = (Get-CursorJson) } }
      'move' {
        $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
        [CUI]::Move($human, $x, $y, $speed) | Out-Null
        $resp = @{ ok = $true; cursor = @($x, $y) }
      }
      'click' {
        $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
        $a = [string]$cfg.action2; if ([string]::IsNullOrWhiteSpace($a)) { $a = 'click' }
        $before = Get-UiState
        [CUI]::Click($human, $x, $y, $a, $speed)
        $resp = Add-UiState @{ ok = $true; cursor = @($x, $y); action = $a } $before
      }
      'drag' {
        $sx = [int]$cfg.from[0]; $sy = [int]$cfg.from[1]
        $tx = [int]$cfg.to[0]; $ty = [int]$cfg.to[1]
        $holdVks = New-Object System.Collections.Generic.List[UInt16]
        if ($null -ne $cfg.holdKeys -and @($cfg.holdKeys).Count -gt 0) {
          foreach ($hk in @($cfg.holdKeys)) { $r = Resolve-Key $hk; if ($null -ne $r -and $r.ContainsKey('vk')) { $holdVks.Add([UInt16]$r.vk) } }
        }
        [CUI]::DragWith($human, $sx, $sy, $tx, $ty, $holdVks.ToArray(), $speed)
        $resp = @{ ok = $true; from = @($sx, $sy); to = @($tx, $ty); cursor = @($tx, $ty) }
      }
      'scroll' {
        $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
        $dir = [string]$cfg.direction; if ([string]::IsNullOrWhiteSpace($dir)) { $dir = 'down' }
        $clicks = [int]$cfg.clicks; if ($clicks -le 0) { $clicks = 1 }
        [CUI]::Scroll($human, $x, $y, $dir, $clicks, $speed)
        $resp = @{ ok = $true; cursor = @($x, $y); direction = $dir; clicks = $clicks }
      }
      'type' {
        $text = [string]$cfg.text
        $interval = [int]$cfg.typingIntervalMs; if ($interval -lt 0) { $interval = 0 }
        $before = Get-UiState
        $count = [CUI]::Type($human, $text, $interval, [bool]$cfg.sendEnter, $speed)
        $resp = Add-UiState @{ ok = $true; chars = $count; sendEnter = [bool]$cfg.sendEnter; cursor = (Get-CursorJson) } $before
      }
      'keypress' {
        $keys = @($cfg.keys)
        if ($keys.Count -eq 0) { Fail('keypress requires at least one key') }
        $down = @()
        foreach ($k in $keys) { $r = Resolve-Key $k; if ($null -eq $r) { Fail("unknown key: $k") }; $down += ,$r }
        $allVk = $true
        foreach ($r in $down) { if (-not $r.ContainsKey('vk')) { $allVk = $false } }
        $before = Get-UiState
        if ($allVk) {
          $vks = @(); foreach ($r in $down) { $vks += [UInt16]$r.vk }
          [CUI]::KeyCombo($human, [UInt16[]]$vks, $speed)
        } else {
          foreach ($r in $down) { if ($r.ContainsKey('vk')) { [CUW]::KeyDown($r.vk) } else { [CUW]::CharDown($r.ch) } }
          Start-Sleep -Milliseconds 50
          $up = @($down); [array]::Reverse($up)
          foreach ($r in $up) { if ($r.ContainsKey('vk')) { [CUW]::KeyUp($r.vk) } else { [CUW]::CharUp($r.ch) } }
        }
        $resp = Add-UiState @{ ok = $true; keys = ($keys -join '+'); cursor = (Get-CursorJson) } $before
      }
      'mousedown' {
        $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
        $button = [string]$cfg.button
        [CUI]::MouseDown($human, $x, $y, $button, $speed)
        $resp = @{ ok = $true; action = 'down'; button = $button; cursor = @($x, $y) }
      }
      'mouseup' {
        $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
        $button = [string]$cfg.button
        [CUI]::MouseUp($human, $x, $y, $button, $speed)
        $resp = @{ ok = $true; action = 'up'; button = $button; cursor = @($x, $y) }
      }
      'keydown' {
        $keys = @($cfg.keys)
        if ($keys.Count -eq 0) { Fail('keydown requires at least one key') }
        foreach ($k in $keys) {
          $r = Resolve-Key $k
          if ($null -eq $r) { Fail("unknown key: $k") }
          if ($r.ContainsKey('vk')) { [CUW]::KeyDown($r.vk) } else { [CUW]::CharDown($r.ch) }
        }
        $resp = @{ ok = $true; action = 'down'; keys = ($keys -join '+') }
      }
      'keyup' {
        $keys = @($cfg.keys)
        if ($keys.Count -eq 0) { Fail('keyup requires at least one key') }
        $up = @($keys); [array]::Reverse($up)
        foreach ($k in $up) {
          $r = Resolve-Key $k
          if ($null -eq $r) { Fail("unknown key: $k") }
          if ($r.ContainsKey('vk')) { [CUW]::KeyUp($r.vk) } else { [CUW]::CharUp($r.ch) }
        }
        $resp = @{ ok = $true; action = 'up'; keys = ($keys -join '+') }
      }
      'foreground' { $resp = @{ ok = $true; foreground = (Get-ForegroundInfo) } }
      'windows' { $resp = @{ ok = $true; windows = @(Get-WindowList) } }
      'snapshot' {
        Require-Uia
        $fg = Get-ForegroundInfo
        $handle = $cfg.handle
        if ($null -eq $handle -or [int64]$handle -eq 0) { $handle = $fg.handle }
        $win = Get-WindowElement ([string][int64]$handle)
        if ($null -eq $win) {
          $resp = @{ ok = $false; error = ('window not found: hwnd=' + $handle) }
        } else {
          $winInfo = Get-WindowInfo ([int64]$handle)
          $maxDepth = 6
          if ($cfg.maxDepth) { $maxDepth = [int]$cfg.maxDepth }
          $maxNodes = 160
          if ($cfg.maxNodes) { $maxNodes = [int]$cfg.maxNodes }
          $nodes = Collect-Nodes $win $maxDepth $maxNodes
          $trimmed = @()
          foreach ($n in $nodes) {
            $trimmed += @{
              id = (New-Locator ([int64]$handle) $n)
              role = $n.role
              name = $n.name
              autoId = $n.autoId
              rect = $n.rect
              enabled = $n.enabled
              focusable = $n.focusable
              value = $n.value
            }
          }
          $resp = @{
            ok = $true
            observation = @{
              window = $winInfo
              capturedAt = [DateTime]::UtcNow.ToString('o')
              foregroundHandle = $fg.handle
              foregroundTitle = $fg.title
              maxDepth = $maxDepth
              maxNodes = $maxNodes
              truncated = ($script:CU_Budget -le 0)
            }
            elements = $trimmed
          }
        }
      }
      'act' {
        Require-Uia
        $kind = [string]$cfg.kind
        $fg = Get-ForegroundInfo
        $hit = Find-ElementByLocator ([string]$cfg.locator)
        if ($null -eq $hit) {
          $resp = @{ ok = $false; error = ('target not found (stale or invalid locator): ' + [string]$cfg.locator) }
        } else {
          $targetEl = $hit.element
          $locatorMap = Parse-Locator ([string]$cfg.locator)
          $winHandle = [int64]$locatorMap['hwnd']
          if ($cfg.requireForeground -eq $true -and $fg.handle -ne $winHandle) {
            $resp = @{ ok = $false; error = ('stale observation: foreground is hwnd=' + $fg.handle + ' but the target belongs to hwnd=' + $winHandle) }
          } else {
            $before = Get-UiState
            if ($kind -eq 'invoke') {
              $ip = $targetEl.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
              $ip.Invoke()
              $resp = @{ ok = $true; action = 'invoke'; window = @{ handle = $winHandle; title = $hit.window.Current.Name } }
            } elseif ($kind -eq 'focus') {
              $targetEl.SetFocus()
              $resp = @{ ok = $true; action = 'focus'; window = @{ handle = $winHandle; title = $hit.window.Current.Name } }
            } elseif ($kind -eq 'set_value') {
              $v = [string]$cfg.value
              $vp = $null
              try { $vp = $targetEl.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) } catch { }
              if ($null -eq $vp) {
                $resp = @{ ok = $false; error = 'target does not support ValuePattern'; code = 'VALUE_PATTERN_UNSUPPORTED' }
              } elseif ($vp.Current.IsReadOnly) {
                $resp = @{ ok = $false; error = 'target value is read-only' }
              } else {
                $vp.SetValue($v)
                $resp = @{ ok = $true; action = 'set_value'; value = $v; window = @{ handle = $winHandle; title = $hit.window.Current.Name } }
              }
            } elseif ($kind -eq 'select') {
              $sp = $targetEl.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
              $sp.Select()
              $resp = @{ ok = $true; action = 'select'; window = @{ handle = $winHandle; title = $hit.window.Current.Name } }
            } else {
              $resp = @{ ok = $false; error = ('unknown act kind: ' + $kind) }
            }
            if ($resp -ne $null -and $resp.ok) { $resp = Add-UiState $resp $before }
          }
        }
      }
      'wait' {
        Require-Uia
        $timeout = 15000
        if ($cfg.timeoutMs) { $timeout = [int]$cfg.timeoutMs }
        $deadline = (Get-Date).AddMilliseconds($timeout)
        $found = $true
        while ((Get-Date) -lt $deadline) {
          $found = $false
          if ($cfg.handle) {
            if ((Get-WindowElement ([string]$cfg.handle)) -ne $null) { $found = $true }
          } elseif ($cfg.locator) {
            if ((Find-ElementByLocator ([string]$cfg.locator)) -ne $null) { $found = $true }
          } elseif ($cfg.titleContains) {
            foreach ($w in @(Get-WindowList)) { if ($w.title -like ('*' + [string]$cfg.titleContains + '*')) { $found = $true; break } }
          }
          if ($found) { break }
          Start-Sleep -Milliseconds 150
        }
        $resp = @{ ok = $true; found = $found }
      }
      'window' {
        $h = [int64]$cfg.handle
        if (-not [CUW]::IsWindow([IntPtr]$h)) { Fail('window not found: hwnd=' + $h) }
        $kind = [string]$cfg.kind
        if ($kind -eq 'activate') {
          $activated = [CUW]::Activate([IntPtr]$h)
          $resp = @{ ok = $true; action = 'activate'; handle = $h; activated = [bool]$activated }
        } elseif ($kind -eq 'move') {
          $r = $cfg.rect
          [void][CUW]::MoveWindow([IntPtr]$h, [int]$r.x, [int]$r.y, [int]$r.w, [int]$r.h, $true)
          Start-Sleep -Milliseconds 60
          # Window geometry can differ from the request (DPI, min size); re-read the actual rect
          $actual = $r
          try {
            if (-not $script:UiaLoaded) { Require-Uia }
            $el = Get-WindowElement ([string]$h)
            if ($el -ne $null) { $gr = Get-WindowElementRect $el; if ($gr -ne $null) { $actual = $gr } }
          } catch { }
          $resp = @{
            ok = $true
            action = 'move'
            handle = $h
            rect = @{ x = [int]$actual.x; y = [int]$actual.y; w = [int]$actual.w; h = [int]$actual.h }
            requested = @{ x = [int]$r.x; y = [int]$r.y; w = [int]$r.w; h = [int]$r.h }
          }
        } elseif ($kind -eq 'close') {
          [void][CUW]::PostMessage([IntPtr]$h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
          $resp = @{ ok = $true; action = 'close'; handle = $h }
        } else {
          $resp = @{ ok = $false; error = ('unknown window kind: ' + $kind) }
        }
      }
      'screenshot' { $resp = Invoke-Screenshot $cfg }
      default { $resp = @{ ok = $false; error = ('unknown action: ' + $action) } }
    }
  } catch {
    $resp = @{ ok = $false; error = $_.Exception.Message }
  }
  if ($null -eq $resp) { $resp = @{ ok = $false; error = 'empty response' } }
  try {
    [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 12 -Compress))
    [Console]::Out.Flush()
  } catch { break }
}
