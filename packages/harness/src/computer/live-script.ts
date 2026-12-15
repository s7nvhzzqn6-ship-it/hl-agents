/**
 * 内联 live.ps1：常驻的 Windows 实时桌面工作进程。
 *
 * 由宿主持久化启动一次（PowerShell 只负责编译并运行内联 C#），之后在同一进程内：
 * - 后台线程持续 GDI 截屏（全虚拟屏，DPI 感知，可缩放）、JPEG 编码，
 *   只在画面变化时输出二进制帧，光标移动时输出只带元信息的轻量帧；
 * - 主线程从 stdin 逐行读取输入指令（move/down/up/wheel/keydown/keyup/text/config），
 *   直接用 SendInput 注入，不再为每个鼠标/键盘事件启动一次 PowerShell。
 *
 * stdout 二进制帧格式（与 Node 侧 parser、远端 Python helper 保持一致）：
 *   "HLFR" | uint32LE(headerLen) | header JSON(UTF-8) | uint32LE(jpegLen) | jpeg bytes
 * header：{ seq, width, height, virtualOffset:[x,y], scale, cursor:[x,y], capturedAt }
 */
export const LIVE_PS1 = String.raw`# HL Agents / live.ps1 — persistent real-time desktop capture + input worker.
param([string]$Config = "")
$ErrorActionPreference = "Stop"
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("live: cannot load System.Windows.Forms/System.Drawing: " + $_.Exception.Message)
  exit 2
}

$source = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HLLive {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] p, int cb);

  static readonly byte[] MAGIC = new byte[] { (byte)'H', (byte)'L', (byte)'F', (byte)'R' };
  static readonly object OutLock = new object();
  static Stream Stdout = Console.OpenStandardOutput();
  static long Seq = 0;
  static volatile bool Running = true;
  static volatile int CfgScaleMilli = 500;
  static volatile int CfgFpsX10 = 200;
  static volatile int CfgQuality = 65;
  static int LastInputTicks = Environment.TickCount;
  static readonly Dictionary<string, ushort> VkMap = BuildVkMap();

  static Dictionary<string, ushort> BuildVkMap() {
    var m = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
    m["ctrl"] = 0x11; m["control"] = 0x11; m["shift"] = 0x10; m["alt"] = 0x12;
    m["super"] = 0x5B; m["meta"] = 0x5B; m["win"] = 0x5B; m["cmd"] = 0x5B;
    m["enter"] = 0x0D; m["return"] = 0x0D; m["tab"] = 0x09; m["esc"] = 0x1B; m["escape"] = 0x1B;
    m["space"] = 0x20; m["backspace"] = 0x08; m["delete"] = 0x2E; m["del"] = 0x2E;
    m["insert"] = 0x2D; m["home"] = 0x24; m["end"] = 0x23; m["pageup"] = 0x21; m["pagedown"] = 0x22;
    m["up"] = 0x26; m["down"] = 0x28; m["left"] = 0x25; m["right"] = 0x27;
    m["clear"] = 0x0C; m["pause"] = 0x13; m["prtsc"] = 0x2C; m["printscreen"] = 0x2C;
    m["scrolllock"] = 0x91; m["numlock"] = 0x90; m["capslock"] = 0x14; m["contextmenu"] = 0x5D;
    m["minus"] = 0xBD; m["equal"] = 0xBB; m["comma"] = 0xBC; m["period"] = 0xBE;
    m["slash"] = 0xBF; m["backslash"] = 0xDC; m["semicolon"] = 0xBA; m["quote"] = 0xDE;
    m["apostrophe"] = 0xDE; m["backquote"] = 0xC0; m["grave"] = 0xC0;
    m["bracketleft"] = 0xDB; m["bracketright"] = 0xDD;
    m["multiply"] = 0x6A; m["add"] = 0x6B; m["subtract"] = 0x6D; m["decimal"] = 0x6E; m["divide"] = 0x6F;
    for (int i = 1; i <= 24; i++) m["f" + i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x6F + i);
    for (int i = 0; i <= 9; i++) m["numpad" + i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x60 + i);
    for (int i = 0; i < 26; i++) m[((char)('a' + i)).ToString()] = (ushort)(0x41 + i);
    for (int i = 0; i < 10; i++) m[i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x30 + i);
    return m;
  }

  static ushort ResolveVk(string raw) {
    string key = (raw ?? "").Trim().ToLowerInvariant();
    ushort vk;
    if (VkMap.TryGetValue(key, out vk)) return vk;
    if (key.Length == 1) {
      char c = key[0];
      if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
      if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
    }
    throw new ArgumentException("unknown key: " + raw);
  }

  static INPUT KeyInput(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT();
    i.type = 1;
    i.U.ki.wVk = vk;
    i.U.ki.wScan = scan;
    i.U.ki.dwFlags = flags;
    return i;
  }

  static void KeyEvent(ushort vk, bool down) {
    INPUT[] a = new INPUT[1];
    a[0] = KeyInput(vk, 0, down ? 0u : 0x0002u);
    SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }

  static void SendUnicode(string text) {
    if (string.IsNullOrEmpty(text)) return;
    int chunk = 0;
    INPUT[] batch = new INPUT[64];
    for (int idx = 0; idx < text.Length; idx++) {
      char ch = text[idx];
      batch[chunk++] = KeyInput(0, (ushort)ch, 0x0004u);
      batch[chunk++] = KeyInput(0, (ushort)ch, 0x0004u | 0x0002u);
      if (chunk >= batch.Length) {
        SendInput((uint)chunk, batch, Marshal.SizeOf(typeof(INPUT)));
        chunk = 0;
      }
    }
    if (chunk > 0) SendInput((uint)chunk, batch, Marshal.SizeOf(typeof(INPUT)));
  }

  static void MouseButton(string button, bool down) {
    string b = (button ?? "left").ToLowerInvariant();
    uint flag;
    if (b == "right") flag = down ? 0x0008u : 0x0010u;
    else if (b == "middle") flag = down ? 0x0020u : 0x0040u;
    else flag = down ? 0x0002u : 0x0004u;
    mouse_event(flag, 0, 0, 0, UIntPtr.Zero);
  }

  static int ParseInt(string value) {
    return int.Parse(value, CultureInfo.InvariantCulture);
  }

  static void HandleCommand(string line) {
    string[] p = line.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
    if (p.Length == 0) return;
    string cmd = p[0];
    if (cmd == "config") {
      if (p.Length >= 4) {
        double scale = double.Parse(p[1], CultureInfo.InvariantCulture);
        double fps = double.Parse(p[2], CultureInfo.InvariantCulture);
        int quality = ParseInt(p[3]);
        CfgScaleMilli = (int)Math.Round(Math.Max(0.1, Math.Min(1.0, scale)) * 1000.0);
        CfgFpsX10 = (int)Math.Round(Math.Max(1.0, Math.Min(30.0, fps)) * 10.0);
        CfgQuality = Math.Max(30, Math.Min(95, quality));
      }
      return;
    }
    if (cmd == "move") {
      if (p.Length >= 3) SetCursorPos(ParseInt(p[1]), ParseInt(p[2]));
      return;
    }
    if (cmd == "down" || cmd == "up") {
      if (p.Length >= 4) {
        SetCursorPos(ParseInt(p[2]), ParseInt(p[3]));
        MouseButton(p[1], cmd == "down");
      }
      return;
    }
    if (cmd == "wheel") {
      if (p.Length >= 5) {
        SetCursorPos(ParseInt(p[1]), ParseInt(p[2]));
        int dx = ParseInt(p[3]);
        int dy = ParseInt(p[4]);
        if (dy != 0) mouse_event(0x0800u, 0, 0, unchecked((uint)(-120 * dy)), UIntPtr.Zero);
        if (dx != 0) mouse_event(0x01000u, 0, 0, unchecked((uint)(120 * dx)), UIntPtr.Zero);
      }
      return;
    }
    if (cmd == "keydown" || cmd == "keyup") {
      if (p.Length >= 2) {
        ushort vk = ResolveVk(p[1]);
        KeyEvent(vk, cmd == "keydown");
      }
      return;
    }
    if (cmd == "text") {
      if (p.Length >= 2) {
        byte[] bytes = Convert.FromBase64String(p[1]);
        SendUnicode(Encoding.UTF8.GetString(bytes));
      }
      return;
    }
  }

  static void WriteInt32(Stream s, int value) {
    byte[] b = new byte[4];
    b[0] = (byte)(value & 0xFF);
    b[1] = (byte)((value >> 8) & 0xFF);
    b[2] = (byte)((value >> 16) & 0xFF);
    b[3] = (byte)((value >> 24) & 0xFF);
    s.Write(b, 0, 4);
  }

  static void EmitFrame(int width, int height, int vx, int vy, double scale, int cursorX, int cursorY, byte[] jpeg, int jpegLen) {
    Seq++;
    string capturedAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    string header =
      "{\"seq\":" + Seq.ToString(CultureInfo.InvariantCulture) +
      ",\"width\":" + width.ToString(CultureInfo.InvariantCulture) +
      ",\"height\":" + height.ToString(CultureInfo.InvariantCulture) +
      ",\"virtualOffset\":[" + vx.ToString(CultureInfo.InvariantCulture) + "," + vy.ToString(CultureInfo.InvariantCulture) + "]" +
      ",\"scale\":" + scale.ToString("0.###", CultureInfo.InvariantCulture) +
      ",\"cursor\":[" + cursorX.ToString(CultureInfo.InvariantCulture) + "," + cursorY.ToString(CultureInfo.InvariantCulture) + "]" +
      ",\"capturedAt\":\"" + capturedAt + "\"}";
    byte[] hb = Encoding.UTF8.GetBytes(header);
    lock (OutLock) {
      Stdout.Write(MAGIC, 0, 4);
      WriteInt32(Stdout, hb.Length);
      Stdout.Write(hb, 0, hb.Length);
      WriteInt32(Stdout, jpegLen);
      if (jpegLen > 0) Stdout.Write(jpeg, 0, jpegLen);
      Stdout.Flush();
    }
  }

  static ImageCodecInfo FindJpeg() {
    foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) {
      if (c.MimeType == "image/jpeg") return c;
    }
    throw new InvalidOperationException("JPEG encoder not found");
  }

  static bool ScreenChanged(Bitmap bmp, ref byte[] buf, ref byte[] prev, ref int prevLen) {
    Rectangle rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
    BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
    try {
      int size = data.Stride * data.Height;
      if (buf == null || buf.Length < size) buf = new byte[size];
      Marshal.Copy(data.Scan0, buf, 0, size);
      if (prev == null || prev.Length < size || prevLen != size) {
        if (prev == null || prev.Length < size) prev = new byte[size];
        Buffer.BlockCopy(buf, 0, prev, 0, size);
        prevLen = size;
        return true;
      }
      bool diff = false;
      int i = 0;
      int longEnd = size - 7;
      while (i <= longEnd) {
        if (BitConverter.ToUInt64(buf, i) != BitConverter.ToUInt64(prev, i)) { diff = true; break; }
        i += 8;
      }
      if (!diff) {
        while (i < size) {
          if (buf[i] != prev[i]) { diff = true; break; }
          i++;
        }
      }
      if (diff) Buffer.BlockCopy(buf, 0, prev, 0, size);
      return diff;
    } finally {
      bmp.UnlockBits(data);
    }
  }

  static void CaptureLoop() {
    Rectangle vs = Rectangle.Empty;
    Bitmap full = null;
    Bitmap scaled = null;
    Graphics gFull = null;
    Graphics gScaled = null;
    int targetW = 0;
    int targetH = 0;
    int builtScaleMilli = -1;
    ImageCodecInfo jpegCodec = FindJpeg();
    MemoryStream ms = new MemoryStream(512 * 1024);
    byte[] jpeg = new byte[512 * 1024];
    byte[] hashBuf = null;
    byte[] prevHash = null;
    int prevHashLen = 0;
    long lastFrameTick = 0;
    long lastCursorTick = 0;
    POINT lastCursor = new POINT();
    lastCursor.X = int.MinValue;
    lastCursor.Y = int.MinValue;
    int unchanged = 0;
    try {
      while (Running) {
        int now = Environment.TickCount;
        int scaleMilli = CfgScaleMilli;
        double scale = scaleMilli / 1000.0;
        double targetFps = Math.Max(1.0, CfgFpsX10 / 10.0);
        bool active = unchecked(now - LastInputTicks) < 1500;
        int captureInterval = active
          ? (int)Math.Max(8, Math.Round(1000.0 / targetFps))
          : (unchanged > 3 ? 200 : (int)Math.Max(8, Math.Round(1000.0 / targetFps)));

        POINT cur;
        GetCursorPos(out cur);
        bool sentFull = false;

        if (lastFrameTick == 0 || unchecked(now - lastFrameTick) >= captureInterval) {
          lastFrameTick = now;
          Rectangle bounds = System.Windows.Forms.SystemInformation.VirtualScreen;
          if (bounds.Width <= 0 || bounds.Height <= 0) { Thread.Sleep(50); continue; }
          if (full == null || bounds != vs || builtScaleMilli != scaleMilli) {
            if (gFull != null) gFull.Dispose();
            if (gScaled != null) gScaled.Dispose();
            if (full != null) full.Dispose();
            if (scaled != null) scaled.Dispose();
            vs = bounds;
            builtScaleMilli = scaleMilli;
            targetW = Math.Max(2, (int)Math.Round(vs.Width * scale));
            targetH = Math.Max(2, (int)Math.Round(vs.Height * scale));
            full = new Bitmap(vs.Width, vs.Height, PixelFormat.Format24bppRgb);
            gFull = Graphics.FromImage(full);
            if (targetW != vs.Width || targetH != vs.Height) {
              scaled = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
              gScaled = Graphics.FromImage(scaled);
              gScaled.InterpolationMode = InterpolationMode.Bilinear;
              gScaled.PixelOffsetMode = PixelOffsetMode.Half;
              gScaled.CompositingMode = CompositingMode.SourceCopy;
            } else {
              scaled = null;
              gScaled = null;
            }
            prevHash = null;
            prevHashLen = 0;
            unchanged = 0;
          }
          gFull.CopyFromScreen(vs.Left, vs.Top, 0, 0, new Size(vs.Width, vs.Height), CopyPixelOperation.SourceCopy);
          Bitmap src;
          if (scaled != null) {
            gScaled.DrawImage(full, 0, 0, targetW, targetH);
            src = scaled;
          } else {
            src = full;
          }
          bool changed = ScreenChanged(src, ref hashBuf, ref prevHash, ref prevHashLen);
          if (changed) {
            unchanged = 0;
            ms.SetLength(0);
            ms.Position = 0;
            EncoderParameters ep = new EncoderParameters(1);
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)CfgQuality);
            src.Save(ms, jpegCodec, ep);
            int len = (int)ms.Length;
            if (len > jpeg.Length) jpeg = new byte[Math.Max(len, jpeg.Length * 2)];
            Buffer.BlockCopy(ms.GetBuffer(), 0, jpeg, 0, len);
            EmitFrame(targetW, targetH, vs.X, vs.Y, scale, cur.X, cur.Y, jpeg, len);
            sentFull = true;
            lastCursor = cur;
            lastCursorTick = now;
          } else {
            unchanged++;
          }
        }

        if (!sentFull && targetW > 0 && (cur.X != lastCursor.X || cur.Y != lastCursor.Y) &&
            unchecked(now - lastCursorTick) >= 33) {
          EmitFrame(targetW, targetH, vs.X, vs.Y, scale, cur.X, cur.Y, jpeg, 0);
          lastCursor = cur;
          lastCursorTick = now;
        }
        Thread.Sleep(4);
      }
    } catch (Exception ex) {
      Console.Error.WriteLine("live capture error: " + ex.Message);
    } finally {
      try { if (gScaled != null) gScaled.Dispose(); } catch {}
      try { if (gFull != null) gFull.Dispose(); } catch {}
      try { if (scaled != null) scaled.Dispose(); } catch {}
      try { if (full != null) full.Dispose(); } catch {}
      try { ms.Dispose(); } catch {}
    }
  }

  public static void Run(double scale, double fps, long quality) {
    SetProcessDPIAware();
    CfgScaleMilli = (int)Math.Round(Math.Max(0.1, Math.Min(1.0, scale)) * 1000.0);
    CfgFpsX10 = (int)Math.Round(Math.Max(1.0, Math.Min(30.0, fps)) * 10.0);
    CfgQuality = (int)Math.Max(30, Math.Min(95, quality));
    Thread capture = new Thread(CaptureLoop);
    capture.IsBackground = true;
    capture.Name = "hl-live-capture";
    capture.Start();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      line = line.Trim();
      if (line.Length == 0) continue;
      if (line == "stop") break;
      LastInputTicks = Environment.TickCount;
      try {
        HandleCommand(line);
      } catch (Exception ex) {
        Console.Error.WriteLine("live input error: " + ex.Message);
      }
    }
    Running = false;
    capture.Join(1200);
  }
}
'@

try {
  Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.Drawing', 'System.Windows.Forms') -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("live: compile failed: " + $_.Exception.Message)
  exit 2
}

$scale = 0.5
$fps = 20.0
$quality = 65
try {
  if (-not [string]::IsNullOrWhiteSpace($Config)) {
    $raw = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Config))
    $cfg = $raw | ConvertFrom-Json
    if ($null -ne $cfg.scale) { $scale = [double]$cfg.scale }
    if ($null -ne $cfg.fps) { $fps = [double]$cfg.fps }
    if ($null -ne $cfg.quality) { $quality = [long]$cfg.quality }
  }
} catch { /* 使用默认参数 */ }

[HLLive]::Run($scale, $fps, $quality)
exit 0
`;
