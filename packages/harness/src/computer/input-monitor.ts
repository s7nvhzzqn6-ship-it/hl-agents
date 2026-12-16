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
@
$script:keyHook = [IntPtr]::Zero
$script:mouseHook = [IntPtr]::Zero
$emit = { param($kind,$tagged,$escape) $o = [ordered]@{ kind=$kind; tagged=[bool]$tagged; escape=[bool]$escape }; [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)) }
$keyProc = [HlHook+Proc]{ param($n,$w,$l)
  if ($n -ge 0) {
    $k = [Runtime.InteropServices.Marshal]::PtrToStructure($l, [type][HlHook+KBD])
    $code = [int]$w
    if ($code -eq 0x0100 -or $code -eq 0x0104) { & $emit "key_down" ($k.extra.ToInt64() -eq $TAG) ($k.vk -eq 0x1B) }
    elseif ($code -eq 0x0101 -or $code -eq 0x0105) { & $emit "key_up" ($k.extra.ToInt64() -eq $TAG) $false }
  }
  [HlHook]::CallNextHookEx($script:keyHook,$n,$w,$l)
}
$mouseProc = [HlHook+Proc]{ param($n,$w,$l)
  if ($n -ge 0) {
    $m = [Runtime.InteropServices.Marshal]::PtrToStructure($l, [type][HlHook+MS])
    $code = [int]$w
    $tagged = $m.extra.ToInt64() -eq $TAG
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