import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** 急停原因；与 guard.ps1 / stop.flag 的 reason=<token> 文本格式保持一致 */
export type ComputerStopReason =
  | "timeout"
  | "hotkey"
  | "button"
  | "tool"
  | "external"
  | "selftest"
  | "error"
  | "agent"
  | "unknown";

/**
 * 急停与提示条共享的状态目录。
 * HL_COMPUTER_STATE_DIR 只用于测试隔离；默认放在系统临时目录，不写入用户数据目录。
 */
export function defaultComputerStateDir(): string {
  const raw = process.env.HL_COMPUTER_STATE_DIR?.trim();
  return raw ? resolve(raw) : join(tmpdir(), "hl-computer");
}

export function computerPaths(stateDir: string): {
  stateDir: string;
  stopFlag: string;
  pidFile: string;
  lock: string;
  guardInfo: string;
  scripts: string;
  screenshots: string;
} {
  return {
    stateDir,
    stopFlag: join(stateDir, "stop.flag"),
    pidFile: join(stateDir, "guard.pid"),
    lock: join(stateDir, "guard.lock"),
    guardInfo: join(stateDir, "guard.json"),
    scripts: join(stateDir, "scripts"),
    screenshots: join(stateDir, "screenshots"),
  };
}

/** 连续两次 tool 调用拉起提示条时的短锁窗口（WPF 启动需要一点时间） */
export const GUARD_LOCK_MS = 5000;

/** 用户按了停止键 / 超时急停 / 调用了硬停止：标记存在期间除自检与停止外的调用一律拒绝 */
export function isComputerStopped(stateDir: string): boolean {
  return existsSync(computerPaths(stateDir).stopFlag);
}

export function requestComputerStop(stateDir: string, reason: string = "agent"): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      computerPaths(stateDir).stopFlag,
      `reason=${reason} at=${new Date().toISOString()}`,
      "utf8",
    );
  } catch {
    // 状态目录不可写时不阻塞调用方；后续动作仍受其他门禁约束
  }
}

export function readComputerStopReason(stateDir: string): ComputerStopReason | null {
  try {
    const raw = readFileSync(computerPaths(stateDir).stopFlag, "utf8");
    const match = /reason=([^\s]+)/.exec(raw);
    return (match?.[1] as ComputerStopReason | undefined) ?? "unknown";
  } catch {
    return null;
  }
}

/** 清除急停标记（/computer 恢复、正常结束接管时） */
export function clearComputerStop(stateDir: string): void {
  try {
    rmSync(computerPaths(stateDir).stopFlag, { force: true });
  } catch {
    // best effort
  }
}

export function readGuardState(stateDir: string): {
  running: boolean;
  pid?: number;
  stopped: boolean;
  stateDir: string;
} {
  let running = false;
  let pid: number | undefined;
  try {
    const raw = readFileSync(computerPaths(stateDir).pidFile, "utf8").trim();
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      pid = parsed;
      try {
        process.kill(parsed, 0);
        running = true;
      } catch {
        running = false;
      }
    }
  } catch {
    // 没有 pid 文件：提示条未运行
  }
  return {
    running,
    ...(pid !== undefined ? { pid } : {}),
    stopped: isComputerStopped(stateDir),
    stateDir,
  };
}

/** 清理 pid / 锁 / 信息文件（提示条被关闭或停止后） */
export function clearGuardFiles(stateDir: string): void {
  const paths = computerPaths(stateDir);
  for (const file of [paths.pidFile, paths.lock, paths.guardInfo]) {
    try {
      rmSync(file, { force: true });
    } catch {
      // best effort
    }
  }
}

/** 抢提示条启动锁；返回 false 表示另一个调用刚拉起提示条，本次不要重复启动 */
export function takeGuardLock(stateDir: string): boolean {
  try {
    const paths = computerPaths(stateDir);
    const startedAt = existsSync(paths.lock) ? statSync(paths.lock).mtimeMs : 0;
    if (Date.now() - startedAt < GUARD_LOCK_MS) return false;
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(paths.lock, String(Date.now()), "utf8");
    return true;
  } catch {
    return false;
  }
}
