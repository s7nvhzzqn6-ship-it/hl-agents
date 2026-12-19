import { spawn, type ChildProcess } from "node:child_process";

/** 与 OpenSky 相同的事件标记：Agent 自己注入的输入带这个 tag，监听时忽略。 */
export const USER_INPUT_TAG = 0x05c7d1fe;

export type UserInputKind = "key_down" | "key_up" | "mouse_down" | "mouse_up" | "mouse_move" | "scroll";
export interface UserInputEvent {
  kind: UserInputKind;
  tagged: boolean;
  escape?: boolean;
  t: number;
}
export type UserInputDecision = "ignore" | "interrupt" | "kill";

/** 平台无关的输入仲裁：对齐 OpenSky safety.rs / Swift InputArbiter。 */
export class InputArbiter {
  private killed = false;
  private lastEscape: number | null = null;
  private moves: number[] = [];
  private interruptRequested = false;
  private static readonly ESC_WINDOW_S = 1.0;
  private static readonly MOVE_WINDOW_S = 0.25;
  private static readonly MOVE_COUNT = 3;

  observe(e: UserInputEvent, agentBusy: boolean): UserInputDecision {
    if (e.tagged) return "ignore";
    if (e.kind === "key_down" && e.escape) {
      if (
        this.lastEscape !== null &&
        e.t - this.lastEscape >= 0 &&
        e.t - this.lastEscape <= InputArbiter.ESC_WINDOW_S
      ) {
        this.killed = true;
        this.lastEscape = null;
        return "kill";
      }
      this.lastEscape = e.t;
      return agentBusy ? "interrupt" : "ignore";
    }
    if (!agentBusy) return "ignore";
    if (e.kind === "key_down" || e.kind === "mouse_down" || e.kind === "scroll") {
      this.interruptRequested = true;
      return "interrupt";
    }
    if (e.kind === "mouse_move") {
      this.moves = this.moves.filter((t) => e.t - t <= InputArbiter.MOVE_WINDOW_S);
      this.moves.push(e.t);
      if (this.moves.length >= InputArbiter.MOVE_COUNT) {
        this.interruptRequested = true;
        return "interrupt";
      }
    }
    return "ignore";
  }

  /** runtime 每次动作前调用；返回后清除，避免一次用户动作打断多轮。 */
  consumeInterrupt(): boolean {
    const value = this.interruptRequested || this.killed;
    this.interruptRequested = false;
    return value;
  }

  isKilled(): boolean {
    return this.killed;
  }

  reset(): void {
    this.killed = false;
    this.lastEscape = null;
    this.moves = [];
    this.interruptRequested = false;
  }
}

const WINDOWS_HOOK_PS = String.raw`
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
`;

export interface WindowsInputMonitorOptions {
  agentBusy: () => boolean;
  onKill?: () => void;
}

/** Windows 监听式低层 hook；自己注入的事件通过 dwExtraInfo=EVENT_TAG 忽略。 */
export function createWindowsInputMonitor(options: WindowsInputMonitorOptions): {
  arbiter: InputArbiter;
  userInterrupt: () => Promise<boolean>;
  close: () => void;
} {
  const arbiter = new InputArbiter();
  let child: ChildProcess | undefined;
  let buffer = "";
  const start = (): void => {
    if (child || process.platform !== "win32") return;
    child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& { ${WINDOWS_HOOK_PS} }`], {
      windowsHide: true,
      env: { ...process.env, TAG: String(USER_INPUT_TAG) },
    });
    // 常驻 hook 子进程不应阻止宿主/测试进程退出；事件仍由 stdout 管道回传，close() 显式结束进程。
    const unrefStream = (stream: { unref?: () => void } | null | undefined): void => {
      try {
        stream?.unref?.();
      } catch {
        // 某些平台/版本没有 unref
      }
    };
    unrefStream(child.stdin as unknown as { unref?: () => void } | null);
    unrefStream(child.stdout as unknown as { unref?: () => void } | null);
    unrefStream(child.stderr as unknown as { unref?: () => void } | null);
    child.unref();
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const raw = JSON.parse(line) as { kind?: string; tagged?: boolean; escape?: boolean };
          if (!raw.kind || raw.kind === "error") continue;
          const decision = arbiter.observe(
            { kind: raw.kind as UserInputKind, tagged: raw.tagged === true, escape: raw.escape === true, t: Date.now() / 1000 },
            options.agentBusy(),
          );
          if (decision === "kill") options.onKill?.();
        } catch {
          // 忽略畸形行
        }
      }
    });
    child.on("close", () => (child = undefined));
  };
  start();
  return {
    arbiter,
    userInterrupt: async () => arbiter.consumeInterrupt(),
    close: () => {
      arbiter.reset();
      child?.kill();
      child = undefined;
    },
  };
}
const MAC_TAP_PY = String.raw`
import json, os, sys
import Quartz as Q
TAG = int(os.environ.get("TAG", "0"))
kinds = {
    Q.kCGEventKeyDown: "key_down", Q.kCGEventKeyUp: "key_up",
    Q.kCGEventLeftMouseDown: "mouse_down", Q.kCGEventRightMouseDown: "mouse_down", Q.kCGEventOtherMouseDown: "mouse_down",
    Q.kCGEventLeftMouseUp: "mouse_up", Q.kCGEventRightMouseUp: "mouse_up", Q.kCGEventOtherMouseUp: "mouse_up",
    Q.kCGEventMouseMoved: "mouse_move", Q.kCGEventLeftMouseDragged: "mouse_move", Q.kCGEventRightMouseDragged: "mouse_move",
    Q.kCGEventScrollWheel: "scroll",
}
mask = 0
for t in kinds:
    mask |= Q.CGEventMaskBit(t)
holder = {}
def cb(proxy, etype, event, refcon):
    if etype in (Q.kCGEventTapDisabledByTimeout, Q.kCGEventTapDisabledByUserInput):
        if holder.get("tap") is not None: Q.CGEventTapEnable(holder["tap"], True)
        return event
    kind = kinds.get(etype)
    if kind:
        tagged = Q.CGEventGetIntegerValueField(event, Q.kCGEventSourceUserData) == TAG
        code = Q.CGEventGetIntegerValueField(event, Q.kCGKeyboardEventKeycode) if kind.startswith("key_") else None
        row = {"kind": kind, "tagged": tagged, "escape": bool(code == 53), "t": 0}
        sys.stdout.write(json.dumps(row) + "\n"); sys.stdout.flush()
    return event
tap = Q.CGEventTapCreate(Q.kCGSessionEventTap, Q.kCGHeadInsertEventTap, Q.kCGEventTapOptionListenOnly, mask, cb, None)
if tap is None:
    sys.stdout.write(json.dumps({"kind": "error", "tagged": False}) + "\n"); sys.stdout.flush(); sys.exit(1)
holder["tap"] = tap
src = Q.CFMachPortCreateRunLoopSource(None, tap, 0)
Q.CFRunLoopAddSource(Q.CFRunLoopGetCurrent(), src, Q.kCFRunLoopCommonModes)
Q.CGEventTapEnable(tap, True)
Q.CFRunLoopRun()
`;

export const LINUX_USER_MONITOR_PY = String.raw`import ctypes, glob, json, os, selectors, struct, sys
EVENT_SIZE = 24
EV_KEY, EV_REL, EV_ABS = 1, 2, 3
OUR_DEVICE = "hl-computer"
sel = selectors.DefaultSelector()
registered = set()
libc = ctypes.CDLL(None, use_errno=True)
inotify_fd = -1
try:
    inotify_fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if inotify_fd >= 0:
        libc.inotify_add_watch(inotify_fd, b"/dev/input", 0x100)  # IN_CREATE
        sel.register(inotify_fd, selectors.EVENT_READ, {"inotify": True})
except Exception:
    inotify_fd = -1
def scan():
    for path in sorted(glob.glob("/dev/input/event*")):
        if path in registered:
            continue
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            name_path = "/sys/class/input/" + os.path.basename(path) + "/device/name"
            try:
                name = open(name_path, encoding="utf-8", errors="replace").read().strip()
            except Exception:
                name = ""
            row = {"fd": fd, "name": name, "tagged": OUR_DEVICE in name}
            sel.register(fd, selectors.EVENT_READ, row)
            registered.add(path)
        except Exception:
            pass
while True:
    scan()
    for key, _ in sel.select(timeout=1.0):
        row = key.data
        if row.get("inotify"):
            try: os.read(inotify_fd, 4096)
            except OSError: pass
            continue
        try:
            data = os.read(row["fd"], EVENT_SIZE)
        except OSError:
            continue
        while len(data) >= EVENT_SIZE:
            _tv_sec, _tv_usec, typ, code, value = struct.unpack("llHHI", data[:EVENT_SIZE])
            data = data[EVENT_SIZE:]
            kind = None
            escape = False
            if typ == EV_KEY and value in (0, 1):
                kind = "key_down" if value == 1 else "key_up"
                escape = code == 1
            elif typ == EV_REL and code in (0, 1):
                kind = "mouse_move"
            elif typ == EV_ABS and code in (0, 1):
                kind = "mouse_move"
            if kind:
                print(json.dumps({"kind": kind, "tagged": row["tagged"], "escape": escape, "t": 0}), flush=True)
`;


function createPythonJsonMonitor(
  script: string,
  options: WindowsInputMonitorOptions,
): ReturnType<typeof createWindowsInputMonitor> {
  const arbiter = new InputArbiter();
  let child: ChildProcess | undefined;
  let buffer = "";
  const start = (): void => {
    if (child) return;
    child = spawn("python3", ["-c", script], {
      windowsHide: true,
      env: { ...process.env, TAG: String(USER_INPUT_TAG) },
    });
    // 与 Windows hook 一致：常驻 python 监控子进程不应阻止宿主 / 测试进程退出。
    // 缺这段时 ubuntu 上每个 createLinuxLocalBackend 都会留下一个 while True 的 python3，
    // 持有事件循环导致 node --test 永不结束（CI 卡到 30 分钟超时）。
    const unrefStream = (stream: { unref?: () => void } | null | undefined): void => {
      try {
        stream?.unref?.();
      } catch {
        // 某些平台 / 版本没有 unref
      }
    };
    unrefStream(child.stdin as unknown as { unref?: () => void } | null);
    unrefStream(child.stdout as unknown as { unref?: () => void } | null);
    unrefStream(child.stderr as unknown as { unref?: () => void } | null);
    child.unref();
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const raw = JSON.parse(line) as { kind?: string; tagged?: boolean; escape?: boolean };
          if (!raw.kind || raw.kind === "error") continue;
          const decision = arbiter.observe(
            { kind: raw.kind as UserInputKind, tagged: raw.tagged === true, escape: raw.escape === true, t: Date.now() / 1000 },
            options.agentBusy(),
          );
          if (decision === "kill") options.onKill?.();
        } catch { /* ignore */ }
      }
    });
    child.on("close", () => (child = undefined));
  };
  start();
  return {
    arbiter,
    userInterrupt: async () => arbiter.consumeInterrupt(),
    close: () => { arbiter.reset(); child?.kill(); child = undefined; },
  };
}

export function createMacInputMonitor(options: WindowsInputMonitorOptions): ReturnType<typeof createWindowsInputMonitor> {
  return createPythonJsonMonitor(MAC_TAP_PY, options);
}

export function createLinuxInputMonitor(options: WindowsInputMonitorOptions): ReturnType<typeof createWindowsInputMonitor> {
  return createPythonJsonMonitor(LINUX_USER_MONITOR_PY, options);
}