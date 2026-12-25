import linuxUserMonitorPy from "./python/linux-user-monitor.py";
import macTapPy from "./python/mac-tap.py";
import windowsHookPs from "./powershell/hook.ps1";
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

const WINDOWS_HOOK_PS = windowsHookPs;

export interface WindowsInputMonitorOptions {
  agentBusy: () => boolean;
  onKill?: () => void;
}

/** Windows 监听式低层 hook；自己注入的事件通过 dwExtraInfo=EVENT_TAG 忽略。 */
/**
 * 常驻输入监听子进程：逐行读取 JSON 事件交给 InputArbiter。
 * 常驻进程不应阻止宿主/测试退出；事件仍由 stdout 管道回传，close() 显式结束进程。
 */
function createJsonMonitor(
  spawnChild: () => ChildProcess | null,
  options: WindowsInputMonitorOptions,
): {
  arbiter: InputArbiter;
  userInterrupt: () => Promise<boolean>;
  close: () => void;
} {
  const arbiter = new InputArbiter();
  let child: ChildProcess | undefined;
  let buffer = "";
  const start = (): void => {
    if (child) return;
    child = spawnChild() ?? undefined;
    if (!child) return;
    const proc = child;
    const unrefStream = (stream: { unref?: () => void } | null | undefined): void => {
      try {
        stream?.unref?.();
      } catch {
        // 某些平台/版本没有 unref
      }
    };
    unrefStream(proc.stdin as unknown as { unref?: () => void } | null);
    unrefStream(proc.stdout as unknown as { unref?: () => void } | null);
    unrefStream(proc.stderr as unknown as { unref?: () => void } | null);
    proc.unref();
    proc.stdin?.on("error", () => undefined);
    proc.stdout?.on("data", (chunk) => {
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
    proc.on("close", () => (child = undefined));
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

export function createWindowsInputMonitor(options: WindowsInputMonitorOptions): {
  arbiter: InputArbiter;
  userInterrupt: () => Promise<boolean>;
  close: () => void;
} {
  return createJsonMonitor(
    () =>
      process.platform === "win32"
        ? spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& { ${WINDOWS_HOOK_PS} }`], {
            windowsHide: true,
            env: { ...process.env, TAG: String(USER_INPUT_TAG) },
          })
        : null,
    options,
  );
}
const MAC_TAP_PY = macTapPy;

export const LINUX_USER_MONITOR_PY = linuxUserMonitorPy;


function createPythonJsonMonitor(
  script: string,
  options: WindowsInputMonitorOptions,
): ReturnType<typeof createWindowsInputMonitor> {
  return createJsonMonitor(
    () =>
      spawn("python3", ["-c", script], {
        windowsHide: true,
        env: { ...process.env, TAG: String(USER_INPUT_TAG) },
      }),
    options,
  );
}
export function createMacInputMonitor(options: WindowsInputMonitorOptions): ReturnType<typeof createWindowsInputMonitor> {
  return createPythonJsonMonitor(MAC_TAP_PY, options);
}

export function createLinuxInputMonitor(options: WindowsInputMonitorOptions): ReturnType<typeof createWindowsInputMonitor> {
  return createPythonJsonMonitor(LINUX_USER_MONITOR_PY, options);
}
