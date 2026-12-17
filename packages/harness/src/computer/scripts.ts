/**
 * 内联 PowerShell 脚本：截图（GDI）、键鼠注入（SendInput）、UIA 观测与窗口控制、
 * 接管提示条与全局急停热键（WPF + RegisterHotKey）。
 *
 * 改写自 computer-user@0.6.3（MIT，https://github.com/jing-hy/computer-user），
 * 见 docs/THIRD_PARTY.md。内联为字符串是为了让桌面端 esbuild 打包与 Web 端
 * 直接运行都不需要额外复制资源文件；运行时写入状态目录的 UTF-8（带 BOM）脚本文件再执行。
 */

/** capture.ps1 */
export const CAPTURE_PS1 = String.raw`# computer-user / capture.ps1 — full-virtual-screen (multi-monitor) screenshot.
# DPI-aware so pixel coordinates match the physical screen (no drift on scaled displays).
# Input:  -Json <base64(UTF8 JSON)>  { "outPath": string, "region": [x0,y0,x1,y1]|null (0..1), "scale": 0.1..1 }
# Output: stdout { ok, path, width, height, virtual_offset:[vx,vy], scale } | { ok:false, error }
param([string]$Json = "")
$ErrorActionPreference = "Stop"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Fail($msg) { Write-Output (ConvertTo-Json -Compress @{ ok = $false; error = $msg }); exit 2 }

try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing -ErrorAction Stop
} catch { Fail("cannot load System.Windows.Forms/System.Drawing: $($_.Exception.Message)") }

# DPI awareness (before reading screen bounds so coordinates match pixels).
try {
  Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class CUdpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }' -ErrorAction Stop
  [CUdpi]::SetProcessDPIAware() | Out-Null
} catch { /* non-fatal: falls back to virtualized coords */ }

if ([string]::IsNullOrWhiteSpace($Json)) { Fail("missing -Json parameter") }
$cfg = $null
try {
  $raw = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Json))
  $cfg = $raw | ConvertFrom-Json
} catch { Fail("bad -Json: $($_.Exception.Message)") }

$outPath = [string]$cfg.outPath
if ([string]::IsNullOrWhiteSpace($outPath)) { Fail("outPath is required") }
try {
  $dir = [System.IO.Path]::GetDirectoryName($outPath)
  if (-not [string]::IsNullOrWhiteSpace($dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }
} catch { Fail("cannot create output dir: $($_.Exception.Message)") }

$scale = 1.0
if ($null -ne $cfg.scale) { $scale = [double]$cfg.scale; if ($scale -le 0 -or $scale -gt 1) { $scale = 1.0 } }

$vb = [System.Windows.Forms.SystemInformation]::VirtualScreen
$vx = [int]$vb.X; $vy = [int]$vb.Y
$vw = [int]$vb.Width; $vh = [int]$vb.Height

$bmp = $null
try {
  $bmp = New-Object System.Drawing.Bitmap($vw, $vh)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($vx, $vy, 0, 0, (New-Object System.Drawing.Size($vw, $vh)))
  } finally { $g.Dispose() }
} catch { if ($bmp) { $bmp.Dispose() }; Fail("CopyFromScreen failed: $($_.Exception.Message)") }

# Optional fractional region crop [x0, y0, x1, y1] (0..1) -> pixel box.
$dst = $bmp; $ownedDst = $false
try {
  if ($null -ne $cfg.region -and $cfg.region.Count -eq 4) {
    $rx0 = [double]$cfg.region[0]; $ry0 = [double]$cfg.region[1]
    $rx1 = [double]$cfg.region[2]; $ry1 = [double]$cfg.region[3]
    $px0 = [int][Math]::Floor($rx0 * $vw); $py0 = [int][Math]::Floor($ry0 * $vh)
    $px1 = [int][Math]::Ceiling($rx1 * $vw); $py1 = [int][Math]::Ceiling($ry1 * $vh)
    if ($px1 -gt $px0 -and $py1 -gt $py0 -and $px0 -ge 0 -and $py0 -ge 0) {
      $pw = $px1 - $px0; $ph = $py1 - $py0
      $crop = New-Object System.Drawing.Bitmap($pw, $ph)
      $cg = [System.Drawing.Graphics]::FromImage($crop)
      try { $cg.DrawImage($bmp, (New-Object System.Drawing.Rectangle(0, 0, $pw, $ph)), (New-Object System.Drawing.Rectangle($px0, $py0, $pw, $ph)), [System.Drawing.GraphicsUnit]::Pixel) }
      finally { $cg.Dispose(); $bmp.Dispose() }
      $dst = $crop; $ownedDst = $true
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
      try { $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $sg.DrawImage($dst, 0, 0, $sw, $sh) }
      finally { $sg.Dispose(); if ($ownedDst) { $dst.Dispose() } }
      $dst = $scaled; $ownedDst = $true
      # 注意：$vw/$vh 保持缩放前的坐标空间尺寸，scale 表示图片 = 坐标空间 × scale；
      # 工具层用 width×scale 推算图片像素并提示模型换算点击坐标，不能把 width 改成缩放后的值。
    }
  }
  $ext = [System.IO.Path]::GetExtension($outPath).ToLowerInvariant()
  if ($ext -eq ".jpg" -or $ext -eq ".jpeg") {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]90)
    $dst.Save($outPath, $codec, $ep)
  } else {
    $dst.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  }
} catch { Fail("image save failed: $($_.Exception.Message)") }
finally { if ($dst) { $dst.Dispose() } }

$result = @{ ok = $true; path = $outPath; width = $vw; height = $vh; virtual_offset = @($vx, $vy); scale = $scale }
Write-Output ([System.Text.Encoding]::UTF8.GetString([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress $result))))
exit 0
`;

/**
 * CUI —— Windows 拟人化键鼠注入（内联进 input.ps1 / worker.ps1 的 Add-Type 一起编译）。
 * 参考 ghost-cursor / HumanCursor / WindMouse 与 macOS mac-input.swift 的 Pace 设计：
 * 鼠标走贝塞尔弧线 + easeInOutCubic 缓动 + 收尾过冲回拉 + 渐弱抖动，点击有瞄准停顿与按压时长，
 * 滚轮分小步拨动，拖拽缓动轨迹，打字逐字随机节奏（标点/换行后停顿，长文本有总预算封顶）。
 * 所有事件都带 EVENT_TAG（dwExtraInfo=0x05C7D1FE），输入监听会忽略，不会误判为用户接管。
 * 注意：本段 C# 代码用 C# 5 语法，避免依赖额外 using（全限定名）。
 */
const HUMAN_INPUT_CS = String.raw`public class CUI {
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
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, INPUT[] p, int cb);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int n);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);

  const long Tag = 0x05C7D1FE;
  const uint MoveAbsFlags = 0x0001u | 0x8000u | 0x4000u;
  const uint MouseLeftDown = 0x0002u;
  const uint MouseLeftUp = 0x0004u;
  const uint MouseRightDown = 0x0008u;
  const uint MouseRightUp = 0x0010u;
  const uint MouseMiddleDown = 0x0020u;
  const uint MouseMiddleUp = 0x0040u;
  const uint MouseWheelFlag = 0x0800u;
  const uint MouseHWheelFlag = 0x01000u;
  const uint KeyUnicode = 0x0004u;
  const uint KeyUpFlag = 0x0002u;
  static readonly System.Random Rng = new System.Random();
  static int InputSize = Marshal.SizeOf(typeof(INPUT));

  public static double Rand(double min, double max) { return min + Rng.NextDouble() * (max - min); }

  // 速度倍数：1 = 常速拟人节奏，2 = 2 倍速（默认），数值越大动作越快；允许 0.5–5、支持 1.1 / 1.2 这类小数。
  static double ClampSpeed(double speed) {
    if (double.IsNaN(speed) || speed <= 0) return 1.0;
    if (speed < 0.5) speed = 0.5;
    if (speed > 5.0) speed = 5.0;
    return speed;
  }

  static INPUT K(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT(); i.type = 1;
    i.U.ki.wVk = vk; i.U.ki.wScan = scan; i.U.ki.dwFlags = flags; i.U.ki.time = 0; i.U.ki.dwExtraInfo = new IntPtr(Tag);
    return i;
  }
  static INPUT M(uint mouseData, uint flags) {
    INPUT i = new INPUT(); i.type = 0;
    i.U.mi.dx = 0; i.U.mi.dy = 0; i.U.mi.mouseData = mouseData; i.U.mi.dwFlags = flags; i.U.mi.time = 0; i.U.mi.dwExtraInfo = new IntPtr(Tag);
    return i;
  }
  static void SendOne(INPUT i) { INPUT[] a = new INPUT[1]; a[0] = i; SendInput(1, a, InputSize); }

  // 可中断的毫秒等待：1ms 定时器精度 + 末段自旋，Thread.Sleep(1) 在默认 15.6ms 粒度下会抖得厉害。
  public static void Sleep(double ms) {
    if (ms <= 0) return;
    System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();
    bool timer = ms >= 1 && timeBeginPeriod(1) == 0;
    try {
      while (true) {
        double remain = ms - sw.Elapsed.TotalMilliseconds;
        if (remain <= 0) break;
        if (remain > 2.0) System.Threading.Thread.Sleep((int)(remain - 1.0));
        else System.Threading.Thread.SpinWait(50);
      }
    } finally { if (timer) timeEndPeriod(1); }
  }

  // 用 SendInput 绝对坐标移动（事件带 TAG）：多屏/负坐标虚拟桌面都能覆盖，且不会被监听误判为用户移动。
  static void MoveAbs(int x, int y) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    if (vw < 2) vw = 2;
    if (vh < 2) vh = 2;
    int nx = (int)Math.Round((double)(x - vx) * 65535.0 / (double)(vw - 1));
    int ny = (int)Math.Round((double)(y - vy) * 65535.0 / (double)(vh - 1));
    if (nx < 0) nx = 0; if (nx > 65535) nx = 65535;
    if (ny < 0) ny = 0; if (ny > 65535) ny = 65535;
    INPUT i = new INPUT(); i.type = 0;
    i.U.mi.dx = nx; i.U.mi.dy = ny; i.U.mi.mouseData = 0; i.U.mi.dwFlags = MoveAbsFlags; i.U.mi.time = 0; i.U.mi.dwExtraInfo = new IntPtr(Tag);
    SendOne(i);
  }

  static double EaseInOutCubic(double t) { return t < 0.5 ? 4.0 * t * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 3) / 2.0; }

  // 拟人轨迹：起止点间三次贝塞尔弧线（垂直方向随机弯曲）+ 缓动 + 末段过冲回拉 + 渐弱随机抖动，步间间隔也带随机。
  static int CurveMove(int sx, int sy, int tx, int ty, bool human, double minMs, double maxMs, double msPerPx, double maxOvershoot, double speed) {
    double dx = tx - sx, dy = ty - sy;
    double dist = Math.Sqrt(dx * dx + dy * dy);
    if (!human || dist < 2.0) { MoveAbs(tx, ty); return 1; }
    double sp = ClampSpeed(speed);
    double duration = Math.Min(maxMs, Math.Max(minMs, minMs + dist * msPerPx)) * Rand(0.88, 1.15) / sp;
    int steps = (int)(duration / 10.0);
    if (steps < 8) steps = 8;
    if (steps > 90) steps = 90;
    double nx = -dy / dist, ny = dx / dist;
    double bendFactor = dist < 40.0 ? Rand(-0.06, 0.06) : Rand(-0.16, 0.16);
    double bend = bendFactor * dist;
    double c1x = sx + dx * 0.30 + nx * bend, c1y = sy + dy * 0.30 + ny * bend;
    double c2x = sx + dx * 0.68 + nx * bend * 0.72, c2y = sy + dy * 0.68 + ny * bend * 0.72;
    double overshoot = maxOvershoot > 0 ? Math.Min(maxOvershoot, dist * 0.03) : 0.0;
    double ux = dx / dist, uy = dy / dist;
    double interval = duration / steps;
    for (int i = 1; i < steps; i++) {
      double t = (double)i / (double)steps;
      double e = EaseInOutCubic(t);
      double mt = 1.0 - e;
      double px = mt * mt * mt * sx + 3.0 * mt * mt * e * c1x + 3.0 * mt * e * e * c2x + e * e * e * tx;
      double py = mt * mt * mt * sy + 3.0 * mt * mt * e * c1y + 3.0 * mt * e * e * c2y + e * e * e * ty;
      if (overshoot > 0 && t > 0.8) {
        double bump = Math.Sin((t - 0.8) / 0.2 * Math.PI) * overshoot;
        px += ux * bump; py += uy * bump;
      }
      double jit = 1.0 + 2.0 * (1.0 - t);
      px += Rand(-jit, jit); py += Rand(-jit, jit);
      MoveAbs((int)Math.Round(px), (int)Math.Round(py));
      Sleep(interval * Rand(0.72, 1.32));
    }
    MoveAbs(tx, ty);
    return steps;
  }

  static void MouseButton(string button, bool down) {
    string b = (button == null ? "left" : button).ToLowerInvariant();
    uint flag;
    if (b == "right") flag = down ? MouseRightDown : MouseRightUp;
    else if (b == "middle") flag = down ? MouseMiddleDown : MouseMiddleUp;
    else flag = down ? MouseLeftDown : MouseLeftUp;
    SendOne(M(0, flag));
  }

  public static int Move(bool human, int x, int y, double speed) {
    POINT p; GetCursorPos(out p);
    return CurveMove(p.X, p.Y, x, y, human, 170.0, 620.0, 0.55, 7.0, speed);
  }

  public static void Click(bool human, int x, int y, string kind, double speed) {
    string k = (kind == null ? "click" : kind).ToLowerInvariant();
    Move(human, x, y, speed);
    if (!human) {
      if (k == "double_click") {
        MouseButton("left", true); Sleep(15.0); MouseButton("left", false); Sleep(30.0);
        MouseButton("left", true); Sleep(15.0); MouseButton("left", false);
        return;
      }
      string fastButton = k == "right_click" ? "right" : (k == "middle_click" ? "middle" : "left");
      MouseButton(fastButton, true); Sleep(15.0); MouseButton(fastButton, false);
      return;
    }
    double sp = ClampSpeed(speed);
    Sleep(Math.Max(8.0, Rand(45.0, 80.0) / sp));  // 移到目标后短暂瞄准再按
    if (k == "right_click" || k == "middle_click") {
      string b = k == "right_click" ? "right" : "middle";
      MouseButton(b, true); Sleep(Math.Max(10.0, Rand(55.0, 88.0) / sp)); MouseButton(b, false);
    } else if (k == "double_click") {
      for (int i = 0; i < 2; i++) {
        if (i > 0) Sleep(Math.Max(15.0, Rand(95.0, 132.0) / sp));
        MouseButton("left", true); Sleep(Math.Max(10.0, Rand(48.0, 76.0) / sp)); MouseButton("left", false);
      }
    } else {
      MouseButton("left", true); Sleep(Math.Max(10.0, Rand(52.0, 88.0) / sp)); MouseButton("left", false);
    }
  }

  public static void Scroll(bool human, int x, int y, string dir, int clicks, double speed) {
    Move(human, x, y, speed);
    if (clicks <= 0) clicks = 1;
    string d = (dir == null ? "down" : dir).ToLowerInvariant();
    bool horiz = d == "left" || d == "right";
    int sign = (d == "up" || d == "left") ? 1 : -1;
    int total = 120 * clicks;
    if (!human) { SendOne(M(unchecked((uint)(sign * total)), horiz ? MouseHWheelFlag : MouseWheelFlag)); return; }
    double sp = ClampSpeed(speed);
    Sleep(Math.Max(8.0, Rand(35.0, 70.0) / sp));
    int chunks = clicks > 8 ? 8 : clicks;
    int sent = 0;
    for (int i = 0; i < chunks; i++) {
      int part = (i == chunks - 1) ? total - sent : total / chunks;
      sent += part;
      SendOne(M(unchecked((uint)(sign * part)), horiz ? MouseHWheelFlag : MouseWheelFlag));
      if (i < chunks - 1) Sleep(Math.Max(6.0, Rand(38.0, 78.0) / sp));
    }
  }

  public static void DragWith(bool human, int sx, int sy, int tx, int ty, ushort[] holdKeys, double speed) {
    double sp = ClampSpeed(speed);
    POINT p; GetCursorPos(out p);
    CurveMove(p.X, p.Y, sx, sy, human, 170.0, 560.0, 0.5, 7.0, speed);
    if (human) Sleep(Math.Max(8.0, Rand(50.0, 95.0) / sp));
    if (holdKeys != null && holdKeys.Length > 0) {
      for (int i = 0; i < holdKeys.Length; i++) {
        SendOne(K(holdKeys[i], 0, 0));
        if (human && i < holdKeys.Length - 1) Sleep(Math.Max(4.0, Rand(18.0, 38.0) / sp));
      }
      Sleep(human ? Math.Max(8.0, Rand(35.0, 65.0) / sp) : 15.0);
    }
    MouseButton("left", true);
    Sleep(human ? Math.Max(10.0, Rand(65.0, 110.0) / sp) : 20.0);
    GetCursorPos(out p);
    CurveMove(p.X, p.Y, tx, ty, human, 260.0, 880.0, 0.7, 0.0, speed);
    Sleep(human ? Math.Max(10.0, Rand(55.0, 100.0) / sp) : 20.0);
    MouseButton("left", false);
    if (holdKeys != null && holdKeys.Length > 0) {
      if (human) Sleep(Math.Max(6.0, Rand(30.0, 60.0) / sp));
      for (int i = holdKeys.Length - 1; i >= 0; i--) SendOne(K(holdKeys[i], 0, KeyUpFlag));
    }
  }

  public static void MouseDown(bool human, int x, int y, string button, double speed) {
    Move(human, x, y, speed);
    if (human) Sleep(Math.Max(8.0, Rand(35.0, 70.0) / ClampSpeed(speed)));
    MouseButton(button, true);
  }

  public static void MouseUp(bool human, int x, int y, string button, double speed) {
    Move(human, x, y, speed);
    if (human) Sleep(Math.Max(6.0, Rand(25.0, 55.0) / ClampSpeed(speed)));
    MouseButton(button, false);
  }

  static void SendChar(char ch, bool down) { SendOne(K(0, (ushort)ch, down ? KeyUnicode : (KeyUnicode | KeyUpFlag))); }

  static bool IsPause(char ch) {
    switch (ch) {
      case ',': case '.': case ';': case ':': case '!': case '?':
      case '\uFF0C': case '\u3002': case '\uFF1B': case '\uFF1A': case '\uFF01': case '\uFF1F': case '\u3001':
      case '\n': case '\r': return true;
      default: return false;
    }
  }

  // 逐字输入：按下时长 + 随机字间间隔（未配置 typingIntervalMs 时用 42ms 基准），
  // 标点/换行后额外停顿，长文本累计超过预算后自动转入快速补完（避免一条消息卡很久）。
  public static int Type(bool human, string text, int intervalMs, bool sendEnter, double speed) {
    if (text == null) text = "";
    int count = 0;
    double sp = ClampSpeed(speed);
    double baseMs = (intervalMs > 0 ? (double)intervalMs : 42.0) / sp;
    double budgetMs = 3000.0;
    double spent = 0.0;
    for (int i = 0; i < text.Length; i++) {
      char ch = text[i];
      bool surrogate = char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]);
      if (!human || spent >= budgetMs) {
        if (surrogate) {
          char lo = text[i + 1];
          INPUT[] batch = new INPUT[4];
          batch[0] = K(0, (ushort)ch, KeyUnicode);
          batch[1] = K(0, (ushort)lo, KeyUnicode);
          batch[2] = K(0, (ushort)lo, KeyUnicode | KeyUpFlag);
          batch[3] = K(0, (ushort)ch, KeyUnicode | KeyUpFlag);
          SendInput(4, batch, InputSize);
          i++;
        } else {
          SendChar(ch, true);
          SendChar(ch, false);
        }
        count++;
        continue;
      }
      double hold = Math.Max(4.0, Rand(14.0, 30.0) / sp);
      if (surrogate) {
        char lo = text[i + 1];
        INPUT[] batch = new INPUT[4];
        batch[0] = K(0, (ushort)ch, KeyUnicode);
        batch[1] = K(0, (ushort)lo, KeyUnicode);
        batch[2] = K(0, (ushort)lo, KeyUnicode | KeyUpFlag);
        batch[3] = K(0, (ushort)ch, KeyUnicode | KeyUpFlag);
        SendInput(4, batch, InputSize);
        i++;
        Sleep(hold);
        count++;
        spent += hold + Math.Max(4.0, Rand(10.0, 26.0) / sp);
        continue;
      }
      SendChar(ch, true);
      Sleep(hold);
      SendChar(ch, false);
      count++;
      double gap = baseMs * Rand(0.68, 1.34) - hold;
      if (IsPause(ch)) gap += Math.Max(10.0, Rand(55.0, 115.0) / sp);
      else if (ch == ' ') gap += Math.Max(2.0, Rand(8.0, 22.0) / sp);
      if (gap < 0) gap = 0;
      if (spent + hold + gap > budgetMs) gap = Math.Max(0, budgetMs - spent - hold);
      if (gap > 0) Sleep(gap);
      spent += hold + gap;
    }
    if (sendEnter) {
      if (human) Sleep(Math.Max(10.0, Rand(70.0, 120.0) / sp));
      SendOne(K(0x0D, 0, 0));
      Sleep(human ? Math.Max(10.0, Rand(45.0, 85.0) / sp) : 10.0);
      SendOne(K(0x0D, 0, KeyUpFlag));
    }
    return count;
  }

  // 组合键：修饰键先按下 → 短停顿 → 主键按下 → 保持 → 主键抬起 → 短停顿 → 修饰键抬起。
  public static void KeyCombo(bool human, ushort[] keys, double speed) {
    if (keys == null || keys.Length == 0) return;
    ushort[] mods = new ushort[keys.Length];
    ushort[] mains = new ushort[keys.Length];
    int mc = 0, nc = 0;
    for (int i = 0; i < keys.Length; i++) {
      ushort vk = keys[i];
      if (vk == 0x11 || vk == 0x10 || vk == 0x12 || vk == 0x5B || vk == 0x5C) mods[mc++] = vk;
      else mains[nc++] = vk;
    }
    if (!human) {
      for (int i = 0; i < mc; i++) SendOne(K(mods[i], 0, 0));
      for (int i = 0; i < nc; i++) SendOne(K(mains[i], 0, 0));
      for (int i = nc - 1; i >= 0; i--) SendOne(K(mains[i], 0, KeyUpFlag));
      for (int i = mc - 1; i >= 0; i--) SendOne(K(mods[i], 0, KeyUpFlag));
      return;
    }
    double sp = ClampSpeed(speed);
    for (int i = 0; i < mc; i++) { SendOne(K(mods[i], 0, 0)); if (i < mc - 1) Sleep(Math.Max(4.0, Rand(15.0, 35.0) / sp)); }
    if (mc > 0) Sleep(Math.Max(8.0, Rand(35.0, 65.0) / sp));
    for (int i = 0; i < nc; i++) { SendOne(K(mains[i], 0, 0)); if (i < nc - 1) Sleep(Math.Max(5.0, Rand(20.0, 40.0) / sp)); }
    Sleep(nc > 0 ? Math.Max(12.0, Rand(45.0, 80.0) / sp) : Math.Max(8.0, Rand(20.0, 40.0) / sp));
    for (int i = nc - 1; i >= 0; i--) { SendOne(K(mains[i], 0, KeyUpFlag)); if (i > 0) Sleep(Math.Max(4.0, Rand(12.0, 28.0) / sp)); }
    if (mc > 0) Sleep(Math.Max(6.0, Rand(22.0, 45.0) / sp));
    for (int i = mc - 1; i >= 0; i--) SendOne(K(mods[i], 0, KeyUpFlag));
  }
}`;

/** input.ps1 */
export const INPUT_PS1 = String.raw`# computer-user / input.ps1 — mouse & keyboard automation via SendInput.
# DPI-aware (SetProcessDPIAware) so virtual-screen pixel coordinates map to physical pixels.
# Input:  -Json <base64(UTF8 JSON)>
#    { "action": "move|click|rightclick|double|drag|scroll|type|keypress|getpos",
#      "coordinate": [x,y], "from": [x,y], "to": [x,y],
#      "action2": "click|right_click|double_click",
#      "text": string, "sendEnter": bool,
#      "keys": [names], "holdKeys": [names],
#      "direction": "up|down|left|right", "clicks": int,
#      "typingIntervalMs": int, "human": bool, "inputSpeed": number }
# Output: stdout JSON { ok, cursor:[x,y], ... } | { ok:false, error }
param([string]$Json = "")
$ErrorActionPreference = "Stop"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Fail($msg) { Write-Output (ConvertTo-Json -Compress @{ ok = $false; error = $msg }); exit 2 }
function To-U32([int]$v) { if ($v -lt 0) { return [uint32]($v + 4294967296) }; return [uint32]$v }

Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class CU {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] p, int cb);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  public static INPUT K(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = 1; i.U.ki.wVk = vk; i.U.ki.wScan = scan; i.U.ki.dwFlags = flags; i.U.ki.time = 0; i.U.ki.dwExtraInfo = new IntPtr(0x05C7D1FE); return i; }
  public static INPUT M(uint mouseData, uint flags) { INPUT i = new INPUT(); i.type = 0; i.U.mi.dx = 0; i.U.mi.dy = 0; i.U.mi.mouseData = mouseData; i.U.mi.dwFlags = flags; i.U.mi.time = 0; i.U.mi.dwExtraInfo = new IntPtr(0x05C7D1FE); return i; }
  public static void Send(INPUT[] a) { SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }
  public static void Wheel(uint signedDelta) { INPUT[] a = new INPUT[1]; a[0] = M(signedDelta, 0x0800); Send(a); }
  public static void KeyDown(ushort vk) { INPUT[] a = new INPUT[1]; a[0] = K(vk, 0, 0); Send(a); }
  public static void KeyUp(ushort vk)   { INPUT[] a = new INPUT[1]; a[0] = K(vk, 0, 0x0002); Send(a); }
  public static void CharDown(char c)   { INPUT[] a = new INPUT[1]; a[0] = K(0, (ushort)c, 0x0004); Send(a); }
  public static void CharUp(char c)     { INPUT[] a = new INPUT[1]; a[0] = K(0, (ushort)c, 0x0004 | 0x0002); Send(a); }
}
${HUMAN_INPUT_CS}
'@ -ErrorAction Stop

# DPI awareness so coordinates = physical pixels.
try { Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class CUdpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }' -ErrorAction Stop; [CUdpi]::SetProcessDPIAware() | Out-Null } catch {}

if ([string]::IsNullOrWhiteSpace($Json)) { Fail("missing -Json parameter") }
$cfg = $null
try { $cfg = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Json)) | ConvertFrom-Json) } catch { Fail("bad -Json: $($_.Exception.Message)") }
$action = [string]$cfg.action
if ([string]::IsNullOrWhiteSpace($action)) { Fail("action is required") }

$VK = @{
  'ctrl'=0x11; 'control'=0x11; 'shift'=0x10; 'alt'=0x12; 'super'=0x5B; 'meta'=0x5B; 'win'=0x5B; 'cmd'=0x5B;
  'enter'=0x0D; 'return'=0x0D; 'tab'=0x09; 'esc'=0x1B; 'escape'=0x1B; 'space'=0x20; 'backspace'=0x08;
  'delete'=0x2E; 'del'=0x2E; 'insert'=0x2D; 'home'=0x24; 'end'=0x23; 'pageup'=0x21; 'pagedown'=0x22;
  'up'=0x26; 'down'=0x28; 'left'=0x25; 'right'=0x27; 'clear'=0x0C;
  'pause'=0x13; 'prtsc'=0x2C; 'printscreen'=0x2C; 'scrolllock'=0x91; 'numlock'=0x90; 'capslock'=0x14;
  'add'=0x6B; 'subtract'=0x6D; 'multiply'=0x6A; 'divide'=0x6F; 'decimal'=0x6E;
}
for ($i = 1; $i -le 24; $i++) { $VK["f$i"] = 0x6F + $i }   # F1=0x70
for ($i = 0; $i -lt 26; $i++) { $VK[[char](0x61 + $i)] = 0x41 + $i } # a-z -> A..Z VK
for ($i = 0; $i -lt 10; $i++) { $VK[[string]$i] = 0x30 + $i }        # 0-9

function Get-CursorJson { $p = New-Object CU+POINT; [CU]::GetCursorPos([ref]$p) | Out-Null; return @($p.X, $p.Y) }

function Resolve-Key($name) {
  $n = ([string]$name).Trim().ToLowerInvariant()
  if ($VK.ContainsKey($n)) { return @{ vk = [UInt16]$VK[$n] } }
  # single letters/digits map to VIRTUAL KEYS so they combine with modifiers
  # (ctrl+a must be VK_A, not an injected Unicode 'a' which never triggers shortcuts).
  if ($n.Length -eq 1) {
    $c = $n[0]
    if ($c -ge 'a' -and $c -le 'z') { return @{ vk = [UInt16](0x41 + ([int]$c - 97)) } }
    if ($c -ge '0' -and $c -le '9') { return @{ vk = [UInt16](0x30 + ([int]$c - 48)) } }
    return @{ ch = [char]$c }
  }
  return $null
}

$human = ($cfg.human -eq $true)
$speed = 2.0
if ($null -ne $cfg.inputSpeed) { try { $speed = [double]$cfg.inputSpeed } catch { $speed = 2.0 } }
if ($speed -lt 0.5) { $speed = 0.5 }
if ($speed -gt 5.0) { $speed = 5.0 }
switch ($action) {
  "getpos" {
    $c = Get-CursorJson
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; cursor = $c })
    exit 0
  }
  "move" {
    $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
    [CUI]::Move($human, $x, $y, $speed) | Out-Null
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; cursor = @($x, $y) })
    exit 0
  }
  "click" {
    $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
    $a = [string]$cfg.action2; if ([string]::IsNullOrWhiteSpace($a)) { $a = "click" }
    [CUI]::Click($human, $x, $y, $a, $speed)
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; cursor = @($x, $y); action = $a })
    exit 0
  }
  "drag" {
    $sx = [int]$cfg.from[0]; $sy = [int]$cfg.from[1]
    $tx = [int]$cfg.to[0];   $ty = [int]$cfg.to[1]
    $holdVks = New-Object System.Collections.Generic.List[UInt16]
    if ($null -ne $cfg.holdKeys -and @($cfg.holdKeys).Count -gt 0) {
      foreach ($hk in @($cfg.holdKeys)) { $r = Resolve-Key $hk; if ($null -ne $r -and $r.ContainsKey("vk")) { $holdVks.Add([UInt16]$r.vk) } }
    }
    [CUI]::DragWith($human, $sx, $sy, $tx, $ty, $holdVks.ToArray(), $speed)
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; from = @($sx, $sy); to = @($tx, $ty); cursor = @($tx, $ty) })
    exit 0
  }
  "scroll" {
    $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
    $dir = [string]$cfg.direction; if ([string]::IsNullOrWhiteSpace($dir)) { $dir = "down" }
    $clicks = [int]$cfg.clicks; if ($clicks -le 0) { $clicks = 1 }
    [CUI]::Scroll($human, $x, $y, $dir, $clicks, $speed)
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; cursor = @($x, $y); direction = $dir; clicks = $clicks })
    exit 0
  }
  "type" {
    $text = [string]$cfg.text
    $interval = [int]$cfg.typingIntervalMs; if ($interval -lt 0) { $interval = 0 }
    $count = [CUI]::Type($human, $text, $interval, [bool]$cfg.sendEnter, $speed)
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; chars = $count; sendEnter = [bool]$cfg.sendEnter; cursor = (Get-CursorJson) })
    exit 0
  }
  "keypress" {
    $keys = @($cfg.keys)
    if ($keys.Count -eq 0) { Fail("keypress requires at least one key") }
    $down = @()
    foreach ($k in $keys) { $r = Resolve-Key $k; if ($null -eq $r) { Fail("unknown key: $k") }; $down += ,$r }
    $allVk = $true
    foreach ($r in $down) { if (-not $r.ContainsKey("vk")) { $allVk = $false } }
    if ($allVk) {
      $vks = @(); foreach ($r in $down) { $vks += [UInt16]$r.vk }
      [CUI]::KeyCombo($human, [UInt16[]]$vks, $speed)
    } else {
      foreach ($r in $down) { if ($r.ContainsKey("vk")) { [CU]::KeyDown($r.vk) } else { [CU]::CharDown($r.ch) } }
      Start-Sleep -Milliseconds 50
      $up = @($down); [array]::Reverse($up)
      foreach ($r in $up) { if ($r.ContainsKey("vk")) { [CU]::KeyUp($r.vk) } else { [CU]::CharUp($r.ch) } }
    }
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; keys = ($keys -join "+"); cursor = (Get-CursorJson) })
    exit 0
  }
  "mousedown" {
    $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
    $button = [string]$cfg.button
    [CUI]::MouseDown($human, $x, $y, $button, $speed)
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = "down"; button = $button; cursor = @($x, $y) })
    exit 0
  }
  "mouseup" {
    $x = [int]$cfg.coordinate[0]; $y = [int]$cfg.coordinate[1]
    $button = [string]$cfg.button
    [CUI]::MouseUp($human, $x, $y, $button, $speed)
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = "up"; button = $button; cursor = @($x, $y) })
    exit 0
  }
  "keydown" {
    $keys = @($cfg.keys)
    if ($keys.Count -eq 0) { Fail("keydown requires at least one key") }
    foreach ($k in $keys) {
      $r = Resolve-Key $k
      if ($null -eq $r) { Fail("unknown key: $k") }
      if ($r.ContainsKey("vk")) { [CU]::KeyDown($r.vk) } else { [CU]::CharDown($r.ch) }
    }
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = "down"; keys = ($keys -join "+") })
    exit 0
  }
  "keyup" {
    $keys = @($cfg.keys)
    if ($keys.Count -eq 0) { Fail("keyup requires at least one key") }
    $up = @($keys); [array]::Reverse($up)
    foreach ($k in $up) {
      $r = Resolve-Key $k
      if ($null -eq $r) { Fail("unknown key: $k") }
      if ($r.ContainsKey("vk")) { [CU]::KeyUp($r.vk) } else { [CU]::CharUp($r.ch) }
    }
    Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = "up"; keys = ($keys -join "+") })
    exit 0
  }
  default { Fail("unknown action: $action") }
}
`;

/**
 * worker.ps1 — Windows 常驻工作进程：键鼠注入、截图、前台窗口与窗口列表。
 * 启动时一次性加载程序集并编译 Win32 桥接，之后逐行读取 base64 JSON 请求，
 * 每个请求输出一行紧凑 JSON。避免每个动作都冷启动 powershell.exe 并重新 Add-Type。
 * 请求/响应字段与 input.ps1 / capture.ps1 / observe.ps1 保持一致。
 */
export const WIN_WORKER_PS1 = String.raw`# worker.ps1 — resident Windows desktop worker (one process for many actions).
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
${HUMAN_INPUT_CS}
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
`;

/** observe.ps1 */
export const OBSERVE_PS1 = String.raw`# observe.ps1 — UIA observation, window control, and targeted control actions.
#
# Protocol matches capture.ps1/input.ps1: take a base64 JSON payload in -Json,
# print one compact JSON object with a boolean "ok".
#
# Actions:
#   probe       environment self-check (PowerShell, UIA assemblies, temp dir)
#   windows     list top-level windows (handle, title, pid, process, rect)
#   snapshot    bounded UIA tree of one window + a stable locator per element
#   act         run one control action (invoke | set_value | focus | select)
#   window      window control (activate | move | close)
#   wait        poll for a window / locator / title substring
#   foreground  read the current foreground window (stale-observation check)
#
# Locators are stable, replayable strings: hwnd=<h>|role=<Role>|name=<Name>|nth=<n>
# (the short form h=|r=|n=|i= is accepted too). They are resolved against a
# fresh tree on every call, so a stale locator fails loudly instead of clicking
# whatever now sits at the old coordinates.
param([string]$Json)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; $OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }

function Out($o) { $o | ConvertTo-Json -Depth 12 -Compress }

function Get-Payload {
  $raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Json))
  return ($raw | ConvertFrom-Json)
}

function Require-Uia {
  Add-Type -AssemblyName UIAutomationClient | Out-Null
  Add-Type -AssemblyName UIAutomationTypes | Out-Null
  Add-Type -AssemblyName WindowsBase | Out-Null
}

function Require-Win32 {
  $sig = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CuWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int t, bool repaint);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
'@
  if (-not ('CuWin' -as [type])) { Add-Type -TypeDefinition $sig | Out-Null }
}

function Get-Role($el) {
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
      $role = Get-Role $fe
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

function Get-Rect($el) {
  try {
    $r = $el.Current.BoundingRectangle
    if ($r.IsEmpty) { return $null }
    return @{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
  } catch { return $null }
}

function Get-ForegroundInfo {
  Require-Win32
  $h = [CuWin]::GetForegroundWindow()
  $sb = New-Object Text.StringBuilder 512
  [void][CuWin]::GetWindowText($h, $sb, $sb.Capacity)
  $procId = 0
  [void][CuWin]::GetWindowThreadProcessId($h, [ref]$procId)
  return @{ handle = [int64]$h; title = $sb.ToString(); pid = $procId }
}

function Get-ProcessName($procId) {
  try { return (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { return '' }
}

function Get-WindowInfo([int64]$h) {
  Require-Win32
  $sb = New-Object Text.StringBuilder 512
  [void][CuWin]::GetWindowText([IntPtr]$h, $sb, $sb.Capacity)
  $procId = 0
  [void][CuWin]::GetWindowThreadProcessId([IntPtr]$h, [ref]$procId)
  return @{ handle = $h; title = $sb.ToString(); pid = $procId; process = (Get-ProcessName $procId) }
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

function Get-WindowList {
  Require-Uia
  Require-Win32
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = [System.Windows.Automation.Condition]::TrueCondition
  $kids = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  $screen = Get-Rect $root
  $out = @()
  for ($i = 0; $i -lt $kids.Count; $i++) {
    $e = $kids.Item($i)
    try {
      $handle = [int64]$e.Current.NativeWindowHandle
      if ($handle -eq 0) { continue }
      if (-not [CuWin]::IsWindowVisible([IntPtr]$handle)) { continue }
      $minimized = $false
      try { $minimized = [CuWin]::IsIconic([IntPtr]$handle) } catch { }
      $rect = Get-Rect $e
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

function New-UiaNode($el) {
  $role = Get-Role $el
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
    rect = (Get-Rect $el)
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
    # An automation id pins the control even when the occurrence index drifts
    # between a shallow snapshot and a deeper re-walk.
    if ($map.ContainsKey('auto') -and $map['auto'] -ne '') {
      if ([string]$n.autoId -ne $map['auto']) { continue }
      return @{ window = $win; element = $n.element; node = $n }
    }
    if ($map.ContainsKey('nth') -and ([string]$n.nth) -ne $map['nth']) { continue }
    return @{ window = $win; element = $n.element; node = $n }
  }
  return $null
}

try {
  $p = Get-Payload
  $action = [string]$p.action

  switch ($action) {
    'probe' {
      $uiaOk = $false
      $uiaError = ''
      try { Require-Uia; $uiaOk = $true } catch { $uiaError = $_.Exception.Message }
      $temp = Join-Path $env:TEMP 'hl-computer'
      if ($p.stateDir) { $temp = [string]$p.stateDir }
      $writable = $false
      try {
        New-Item -ItemType Directory -Force -Path $temp | Out-Null
        $probeFile = Join-Path $temp 'probe.tmp'
        'ok' | Out-File -FilePath $probeFile -Encoding ascii
        $writable = (Test-Path $probeFile)
        Remove-Item $probeFile -Force
      } catch { }
      $videoH264 = $false
      try { $videoH264 = Test-Path 'HKLM:\SOFTWARE\Classes\CLSID\{6CA50344-051A-4DED-9779-A43305165E35}' } catch { }
      Out @{
        ok = $true
        powershell = $PSVersionTable.PSVersion.ToString()
        edition = $PSVersionTable.PSEdition
        uia = $uiaOk
        uiaError = $uiaError
        tempDir = $temp
        tempWritable = $writable
        os = [Environment]::OSVersion.VersionString
        videoH264 = $videoH264
      }
      exit 0
    }
    'windows' {
      Require-Uia
      Out @{ ok = $true; windows = @(Get-WindowList) }
      exit 0
    }
    'foreground' {
      Require-Uia
      Out @{ ok = $true; foreground = (Get-ForegroundInfo) }
      exit 0
    }
    'snapshot' {
      Require-Uia
      $fg = Get-ForegroundInfo
      $handle = $p.handle
      if ($handle -eq $null -or [int64]$handle -eq 0) { $handle = $fg.handle }
      $win = Get-WindowElement $handle
      if ($win -eq $null) { Out @{ ok = $false; error = ('window not found: hwnd=' + $handle) }; exit 0 }
      $winInfo = Get-WindowInfo ([int64]$handle)
      $maxDepth = 6
      if ($p.maxDepth) { $maxDepth = [int]$p.maxDepth }
      $maxNodes = 80
      if ($p.maxNodes) { $maxNodes = [int]$p.maxNodes }
      $nodes = Collect-Nodes $win $maxDepth $maxNodes
      $trimmed = @()
      foreach ($n in $nodes) {
        $trimmed += @{
          id = (New-Locator $handle $n)
          role = $n.role
          name = $n.name
          autoId = $n.autoId
          rect = $n.rect
          enabled = $n.enabled
          focusable = $n.focusable
          value = $n.value
        }
      }
      Out @{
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
      exit 0
    }
    'act' {
      Require-Uia
      $kind = [string]$p.kind
      $fg = Get-ForegroundInfo
      $hit = Find-ElementByLocator ([string]$p.locator)
      if ($hit -eq $null) { Out @{ ok = $false; error = ('target not found (stale or invalid locator): ' + [string]$p.locator) }; exit 0 }
      $el = $hit.element
      # Index the parsed hashtable only after the call returns: in PowerShell
      # argument mode \`Fn $arg['k']\` treats ['k'] as an extra argument, so
      # \`Parse-Locator (...)[...]\` hands back the whole hashtable (#9).
      $locator = Parse-Locator ([string]$p.locator)
      $winHandle = [int64]$locator['hwnd']
      if ($p.requireForeground -eq $true -and $fg.handle -ne $winHandle) {
        Out @{ ok = $false; error = ('stale observation: foreground is hwnd=' + $fg.handle + ' but the target belongs to hwnd=' + $winHandle) }
        exit 0
      }
      $before = Get-UiState
      switch ($kind) {
        'invoke' {
          $ip = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $ip.Invoke()
          Out (Add-UiState @{ ok = $true; action = 'invoke'; window = @{ handle = $winHandle; title = $hit.window.Current.Name } } $before)
          exit 0
        }
        'focus' {
          $el.SetFocus()
          Out (Add-UiState @{ ok = $true; action = 'focus'; window = @{ handle = $winHandle; title = $hit.window.Current.Name } } $before)
          exit 0
        }
        'set_value' {
          $v = [string]$p.value
          $vp = $null
          try { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) } catch { }
          if ($null -eq $vp) { Out @{ ok = $false; error = 'target does not support ValuePattern'; code = 'VALUE_PATTERN_UNSUPPORTED' }; exit 0 }
          if ($vp.Current.IsReadOnly) { Out @{ ok = $false; error = 'target value is read-only' }; exit 0 }
          $vp.SetValue($v)
          Out (Add-UiState @{ ok = $true; action = 'set_value'; value = $v; window = @{ handle = $winHandle; title = $hit.window.Current.Name } } $before)
          exit 0
        }
        'select' {
          $sp = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
          $sp.Select()
          Out (Add-UiState @{ ok = $true; action = 'select'; window = @{ handle = $winHandle; title = $hit.window.Current.Name } } $before)
          exit 0
        }
        default { Out @{ ok = $false; error = ('unknown act kind: ' + $kind) }; exit 0 }
      }
    }
    'window' {
      Require-Uia
      Require-Win32
      $h = [int64]$p.handle
      if (-not [CuWin]::IsWindow([IntPtr]$h)) { Out @{ ok = $false; error = ('window not found: hwnd=' + $h) }; exit 0 }
      switch ([string]$p.kind) {
        'activate' { [void][CuWin]::SetForegroundWindow([IntPtr]$h); Out @{ ok = $true; action = 'activate'; handle = $h }; exit 0 }
        'move' {
          $r = $p.rect
          [void][CuWin]::MoveWindow([IntPtr]$h, [int]$r.x, [int]$r.y, [int]$r.w, [int]$r.h, $true)
          Start-Sleep -Milliseconds 60
          # Window geometry can differ from the request (DPI, min size); re-read the actual rect
          $actual = $r
          try {
            $el = Get-WindowElement ([string]$h)
            if ($el -ne $null) { $gr = Get-Rect $el; if ($gr -ne $null) { $actual = $gr } }
          } catch { }
          Out @{
            ok = $true
            action = 'move'
            handle = $h
            rect = @{ x = [int]$actual.x; y = [int]$actual.y; w = [int]$actual.w; h = [int]$actual.h }
            requested = @{ x = [int]$r.x; y = [int]$r.y; w = [int]$r.w; h = [int]$r.h }
          }
          exit 0
        }
        'close' { [void][CuWin]::PostMessage([IntPtr]$h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); Out @{ ok = $true; action = 'close'; handle = $h }; exit 0 }
        default { Out @{ ok = $false; error = ('unknown window kind: ' + [string]$p.kind) }; exit 0 }
      }
    }
    'wait' {
      Require-Uia
      $timeout = 15000
      if ($p.timeoutMs) { $timeout = [int]$p.timeoutMs }
      $deadline = (Get-Date).AddMilliseconds($timeout)
      $found = $true
      while ((Get-Date) -lt $deadline) {
        $found = $false
        if ($p.handle) {
          if ((Get-WindowElement $p.handle) -ne $null) { $found = $true }
        } elseif ($p.locator) {
          if ((Find-ElementByLocator ([string]$p.locator)) -ne $null) { $found = $true }
        } elseif ($p.titleContains) {
          foreach ($w in (Get-WindowList)) { if ($w.title -like ('*' + $p.titleContains + '*')) { $found = $true } }
        }
        if ($found) { break }
        Start-Sleep -Milliseconds 250
      }
      Out @{ ok = $true; found = $found }
      exit 0
    }
    default { Out @{ ok = $false; error = ('unknown action: ' + $action) }; exit 0 }
  }
} catch {
  Out @{ ok = $false; error = $_.Exception.Message }
  exit 0
}
`;

/** guard.ps1 */
export const GUARD_PS1 = String.raw`# guard.ps1 — always-on-top takeover pill (WPF) plus a global stop hotkey.
#
# Runs as its own process so the stop key still lands while the input backend is
# busy. While it runs, a small pill says the agent is driving the machine;
# pressing the hotkey (default Ctrl+Alt+Esc), clicking Stop, or reaching the
# timeout writes a stop flag that every subsequent computer_* call honours.
#
# The pill follows virtual-desktop switches: a normal window belongs to the
# desktop it was created on, so when the user flips desktops the window rebuilds
# itself on the current one (public IVirtualDesktopManager check — no
# undocumented COM). It also re-asserts topmost so another always-on-top window
# cannot bury it.
param([string]$Json)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; $OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }

function Out($o) { $o | ConvertTo-Json -Depth 6 -Compress }

function Get-Payload {
  if ([string]::IsNullOrEmpty($Json)) { return @{} }
  $raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Json))
  return ($raw | ConvertFrom-Json)
}

$payload = Get-Payload
$stateDir = Join-Path $env:TEMP 'hl-computer'
if ($payload.stateDir) { $stateDir = [string]$payload.stateDir }
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$stopFlag = Join-Path $stateDir 'stop.flag'
$pidFile = Join-Path $stateDir 'guard.pid'

function Stop-Guard([string]$reason) {
  try { ('reason=' + $reason + ' at=' + (Get-Date).ToString('o')) | Out-File -FilePath $stopFlag -Encoding utf8 } catch { }
  try { if (Test-Path $pidFile) { Remove-Item $pidFile -Force } } catch { }
  try { $info = Join-Path $stateDir 'guard.json'; if (Test-Path $info) { Remove-Item $info -Force } } catch { }
  try { $lock = Join-Path $stateDir 'guard.lock'; if (Test-Path $lock) { Remove-Item $lock -Force } } catch { }
}

try {
  $mode = [string]$payload.mode
  if ($mode -eq 'status') {
    $running = $false
    if (Test-Path $pidFile) {
      $raw = (Get-Content $pidFile -Raw -ErrorAction SilentlyContinue)
      $probe = 0
      if ([int]::TryParse(($raw -as [string]).Trim(), [ref]$probe)) {
        $running = $null -ne (Get-Process -Id $probe -ErrorAction SilentlyContinue)
      }
    }
    Out @{ ok = $true; running = $running; stopped = (Test-Path $stopFlag); stateDir = $stateDir }
    exit 0
  }
  if ($mode -eq 'clear') {
    if (Test-Path $stopFlag) { Remove-Item $stopFlag -Force }
    Out @{ ok = $true; cleared = $true }
    exit 0
  }
  if ($mode -eq 'stop') {
    Stop-Guard 'external'
    Out @{ ok = $true; stopped = $true }
    exit 0
  }

  $script:dbgPath = Join-Path $stateDir 'guard.debug.log'
  function Dbg([string]$m) {
    try { ((Get-Date).ToString('HH:mm:ss.fff') + ' ' + $m) | Out-File -FilePath $script:dbgPath -Append -Encoding utf8 } catch { }
  }
  Dbg 'start'

  $hotkey = 'ctrl+alt+esc'
  if ($payload.hotkey) { $hotkey = [string]$payload.hotkey }
  $title = 'HL Agents 正在操控你的电脑'
  if ($payload.message) { $title = [string]$payload.message }
  $hintTemplate = '请勿操作鼠标 · 按 {key} 停止'
  if ($payload.hint) { $hintTemplate = [string]$payload.hint }
  $timeoutMs = 0
  if ($payload.timeoutMs) { $timeoutMs = [int]$payload.timeoutMs }
  $stopAfterMs = 0
  if ($payload.stopAfterMs) { $stopAfterMs = [int]$payload.stopAfterMs }
  $hintText = ($hintTemplate -replace '\{key\}', $hotkey)
  $showBanner = $true
  if ($payload.PSObject.Properties.Name -contains 'visible') { $showBanner = [bool]$payload.visible }

  $mods = 0
  $vk = 0x1B
  foreach ($part in $hotkey.ToLower().Split('+')) {
    $k = $part.Trim()
    if ($k -eq 'ctrl' -or $k -eq 'control') { $mods = $mods -bor 0x0002 }
    elseif ($k -eq 'alt') { $mods = $mods -bor 0x0001 }
    elseif ($k -eq 'shift') { $mods = $mods -bor 0x0004 }
    elseif ($k -eq 'win' -or $k -eq 'super') { $mods = $mods -bor 0x0008 }
    elseif ($k -match '^f([1-9]|1[0-9]|2[0-4])$') { $vk = 0x6F + [int]$k.Substring(1) }
    elseif ($k -eq 'esc' -or $k -eq 'escape') { $vk = 0x1B }
    elseif ($k -eq 'space') { $vk = 0x20 }
    elseif ($k.Length -eq 1) { $vk = [int][char]$k.ToUpper() }
    else { $vk = 0x1B }
  }

  Add-Type -AssemblyName PresentationFramework | Out-Null
  Add-Type -AssemblyName PresentationCore | Out-Null
  Add-Type -AssemblyName WindowsBase | Out-Null
  $native = @'
using System;
using System.Runtime.InteropServices;
public static class CuGuard {
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] public static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);
  public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOACTIVATE = 0x0010;
  public static void Raise(IntPtr h) { SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE); }
  /// Drain pending messages and report how often the stop hotkey fired.
  /// Done here because PowerShell marshals struct out-parameters unreliably
  /// and would throw on the second tick, killing the timer.
  public static int Pump(int hotkeyId) {
    int hits = 0;
    MSG msg;
    int guard = 0;
    while (guard++ < 64 && PeekMessage(out msg, IntPtr.Zero, 0, 0, 1)) {
      if (msg.message == 0x0312 && msg.wParam.ToInt64() == hotkeyId) hits++;
    }
    return hits;
  }
}
[ComImport, Guid("A5CD92FF-29BE-454C-8D04-D82879FB3F1B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IVirtualDesktopManager {
  int IsWindowOnCurrentVirtualDesktop(IntPtr hwnd, out int onCurrentDesktop);
  int GetWindowDesktopId(IntPtr hwnd, out Guid desktopId);
  int MoveWindowToDesktop(IntPtr hwnd, ref Guid desktopId);
}
[ComImport, Guid("AA509086-5CA9-4C25-8F95-589D3C07B48A")]
public class VirtualDesktopManagerCoClass { }
public static class CuDesktop {
  static IVirtualDesktopManager manager;
  static IVirtualDesktopManager Manager {
    get {
      if (manager == null) manager = (IVirtualDesktopManager)new VirtualDesktopManagerCoClass();
      return manager;
    }
  }
  public static bool IsOnCurrent(IntPtr hwnd) {
    try {
      int ok;
      manager = Manager;
      int hr = manager.IsWindowOnCurrentVirtualDesktop(hwnd, out ok);
      if (hr != 0) return true;
      return ok != 0;
    } catch { return true; }
  }
}
'@
  if (-not ('CuGuard' -as [type])) { Add-Type -TypeDefinition $native | Out-Null }

  $xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ResizeMode="NoResize"
        WindowStartupLocation="Manual" Width="744" Height="112" Opacity="1">
  <Grid Margin="22,18,22,18">
  <Border CornerRadius="18" Background="#1B66F0" Padding="20,0">
    <Border.Effect>
      <DropShadowEffect BlurRadius="28" ShadowDepth="6" Opacity="0.35" Color="#000000"/>
    </Border.Effect>
    <Grid>
      <Grid.ColumnDefinitions>
        <ColumnDefinition Width="Auto"/>
        <ColumnDefinition Width="*"/>
        <ColumnDefinition Width="Auto"/>
      </Grid.ColumnDefinitions>
      <Border Grid.Column="0" Width="10" Height="10" CornerRadius="5" Background="#E8F0FF"
              VerticalAlignment="Center" Margin="0,0,16,0"/>
      <StackPanel Grid.Column="1" VerticalAlignment="Center">
        <TextBlock x:Name="TitleText" Foreground="#FFFFFF" FontFamily="Microsoft YaHei UI, Segoe UI" FontSize="16"
                   FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
        <TextBlock x:Name="HintText" Foreground="#CFE0FF" FontFamily="Microsoft YaHei UI, Segoe UI" FontSize="12.5"
                   Margin="0,3,0,0"/>
      </StackPanel>
      <Border x:Name="StopButton" Grid.Column="2" Background="#FFFFFF" CornerRadius="16"
              Padding="20,8" VerticalAlignment="Center" Cursor="Hand">
        <TextBlock Text="停止" Foreground="#1B66F0" FontFamily="Microsoft YaHei UI, Segoe UI" FontSize="13.5" FontWeight="SemiBold"/>
      </Border>
    </Grid>
  </Border>
  </Grid>
</Window>
'@

  $makeWindow = {
    $reader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($xaml))
    $w = [System.Windows.Markup.XamlReader]::Load($reader)
    $w.FindName('TitleText').Text = $title
    $w.FindName('HintText').Text = $hintText
    if (-not $showBanner) {
      # 隐藏提示条但仍保留 HWND/消息循环：热键与超时守护照常工作，画面和截图都不受干扰
      $w.Opacity = 0
      $w.Width = 1
      $w.Height = 1
      $w.Left = -32000
      $w.Top = -32000
      $w.IsHitTestVisible = $false
      $w.Focusable = $false
      $w.Topmost = $false
    }
    $w.Left = [Math]::Round(([System.Windows.SystemParameters]::PrimaryScreenWidth - $w.Width) / 2)
    $w.Top = 6
    $script:currentWindow = $w
    Dbg ('window-built left=' + $w.Left + ' top=' + $w.Top + ' size=' + $w.Width + 'x' + $w.Height)
    $w.FindName('StopButton').Add_MouseLeftButtonUp({ $script:reason = 'button'; $script:currentWindow.Close() })
    return $w
  }

  $script:reason = 'timeout'
  $script:desktopSwitch = $false
  $script:hotkeyId = 0xC0DE
  $script:started = Get-Date
  $pidFileWritten = $false

  while ($true) {
    $script:desktopSwitch = $false
    $script:registered = $false
    $win = & $makeWindow
    $thisWin = $win

    $win.Add_SourceInitialized({
      try {
        $helper = New-Object System.Windows.Interop.WindowInteropHelper($thisWin)
        $script:hwnd = $helper.Handle
        try { [void][CuGuard]::SetWindowDisplayAffinity($script:hwnd, [CuGuard]::WDA_EXCLUDEFROMCAPTURE) } catch { }
        $script:registered = [CuGuard]::RegisterHotKey($script:hwnd, $script:hotkeyId, [uint32]$mods, [uint32]$vk)
        $info = @{
          pid = [int]$PID
          hotkey = $hotkey
          registered = [bool]$script:registered
          startedAt = (Get-Date).ToString('o')
        }
        ($info | ConvertTo-Json -Compress) | Out-File -FilePath (Join-Path $stateDir 'guard.json') -Encoding utf8
        # WM_HOTKEY arrives on this window's message loop; hooking it keeps the
        # dispatcher free instead of polling (and stealing) its messages.
        $src = [System.Windows.Interop.HwndSource]::FromHwnd($script:hwnd)
        if ($src -ne $null) {
          $script:hotkeyHook = [System.Windows.Interop.HwndSourceHook]{
            param($h, $m, $w, $l, [ref]$handled)
            if ($m -eq 0x0312 -and $w.ToInt64() -eq 0xC0DE) {
              $script:reason = 'hotkey'
              if ($script:currentWindow) { $script:currentWindow.Close() }
            }
            $handled = $false
            return [IntPtr]::Zero
          }
          $src.AddHook($script:hotkeyHook)
        }
      } catch { }
    })

    # Keep the timer in script scope: a PowerShell-local DispatcherTimer is
    # collected while ShowDialog blocks, and the pill then ticks once and dies.
    $script:timer = New-Object System.Windows.Threading.DispatcherTimer
    $script:timer.Interval = [TimeSpan]::FromMilliseconds(150)
    $script:tick = 0
    $script:timer.Add_Tick({
      # Hotkeys arrive through the window hook below. Do NOT drain the Win32
      # queue here: PeekMessage(PM_REMOVE) swallowed the dispatcher's own
      # messages, so the pill rendered once and then froze as an invisible window.
      $script:tick = $script:tick + 1
      if ($script:tick -le 3) { Dbg ('tick ' + $script:tick + ' hwnd=' + $script:hwnd) }
      if ($script:hwnd -and ($script:tick % 10) -eq 0) {
        try {
          $onCurrent = [CuDesktop]::IsOnCurrent($script:hwnd)
          try {
            $logPath = Join-Path $stateDir 'guard.desktop.log'
            $line = 'tick=' + $script:tick + ' hwnd=' + $script:hwnd + ' onCurrent=' + $onCurrent + ' at=' + (Get-Date).ToString('HH:mm:ss.fff')
            $line | Out-File -FilePath $logPath -Append -Encoding utf8
            if ((Get-Item $logPath).Length -gt 262144) { $line | Out-File -FilePath $logPath -Encoding utf8 }
          } catch { }
          if (-not $onCurrent) {
            $script:reason = 'desktop-switch'
            $script:desktopSwitch = $true
            $script:currentWindow.Close()
            return
          }
          if ($showBanner) { [CuGuard]::Raise($script:hwnd) }
        } catch { }
      }
      $elapsed = ((Get-Date) - $script:started).TotalMilliseconds
      if ($stopAfterMs -gt 0 -and $elapsed -ge $stopAfterMs) { $script:reason = 'self-test'; $script:currentWindow.Close() }
      if ($timeoutMs -gt 0 -and $elapsed -ge $timeoutMs) { $script:reason = 'timeout'; $script:currentWindow.Close() }
    })
    $script:timer.Start()
    Dbg 'timer-started'

    if (-not $pidFileWritten) {
      ([int]$PID) | Out-File -FilePath $pidFile -Encoding ascii -Force
      $pidFileWritten = $true
    }

    Dbg 'showdialog-enter'
    [void]$win.ShowDialog()
    Dbg ('showdialog-exit reason=' + $script:reason)
    $script:timer.Stop()
    if ($script:registered -and $script:hwnd) { [void][CuGuard]::UnregisterHotKey($script:hwnd, $script:hotkeyId) }

    if ($script:desktopSwitch) {
      Start-Sleep -Milliseconds 120
      continue
    }
    break
  }

  Stop-Guard $script:reason
  Out @{ ok = $true; stopped = $true; reason = $script:reason }
  exit 0
} catch {
  Stop-Guard 'error'
  Out @{ ok = $false; error = $_.Exception.Message }
  exit 0
}
`;
