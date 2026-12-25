public class CUI {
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
}