import { spawn, spawnSync } from "node:child_process";
import os from "node:os";

/** 工作目录所在环境：windows = 宿主 Git Bash；wsl = Linux 子系统 */
export type WorkspaceEnvironment = "windows" | "wsl";

const UNC_PREFIX = "\\\\wsl$";
const UNC_PATTERN = String.raw`^\\\\wsl(?:\$|\.localhost)\\[^\\]+`;

let defaultDistroCache: string | undefined;

const KEEPALIVE_MARKER = "hl-wsl-keepalive";
const startedKeepalives = new Set<string>();

/**
 * WSL 发行版名：优先 HL_WSL_DISTRO，否则读取系统默认发行版。
 * 用 `wsl.exe -l -v` 里带 * 的行判定；解析失败时回退 Ubuntu。
 */
export function wslDistro(): string {
  const configured = process.env.HL_WSL_DISTRO?.trim();
  if (configured) return configured;
  if (defaultDistroCache) return defaultDistroCache;
  try {
    const result = spawnSync("wsl.exe", ["-l", "-v"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
    });
    const text = result.stdout ?? "";
    // 输出是 UTF-16/本地编码混合，去掉空白和 NUL 后按行找 "* <name>" 形式
    const cleaned = text.replace(/\0/g, "");
    const lines = cleaned.split(/\r?\n/).map((line) => line.trim().replace(/\s+/g, " "));
    const marked = lines.find((line) => /^\*\s+\S+/.test(line));
    const name = marked?.match(/^\*\s+(\S+)/)?.[1];
    defaultDistroCache = name || "Ubuntu";
  } catch {
    defaultDistroCache = "Ubuntu";
  }
  return defaultDistroCache;
}

/** 判断路径是否为 WSL 文件系统的 UNC 形式 */
export function isWslUncPath(value: string): boolean {
  return new RegExp(UNC_PATTERN).test(value);
}

/** Linux 绝对路径 → Windows 侧可访问的 UNC 路径 */
export function wslLinuxToUnc(linuxPath: string, distro = wslDistro()): string {
  const normalized = linuxPath.replace(/\\/g, "/");
  if (!normalized.startsWith("/")) {
    throw new Error(`WSL 工作目录必须是 Linux 绝对路径：${linuxPath}`);
  }
  const tail = normalized.slice(1).replace(/\//g, "\\");
  return tail ? `${UNC_PREFIX}\\${distro}\\${tail}` : `${UNC_PREFIX}\\${distro}`;
}

/** WSL UNC 路径 → Linux 绝对路径；非 UNC 返回 null */
export function wslUncToLinux(value: string): string | null {
  const match = new RegExp(UNC_PATTERN + String.raw`(\\.*)?$`).exec(value);
  if (!match) return null;
  return (match[1] ?? "").replace(/\\/g, "/") || "/";
}

/** 宿主是否可用 wsl.exe */
export function wslAvailable(): boolean {
  if (process.platform !== "win32") return false;
  const result = spawnSync("wsl.exe", ["--status"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 8_000,
  });
  return result.error === undefined && result.status === 0;
}

/**
 * 发行版内是否已有本应用的保活进程。
 * 用不含 shell 变量的 ps | grep，避免 WSL 命令行前置展开 $var 导致判断失效。
 */
function wslKeepAliveRunning(distro: string): boolean {
  const result = spawnSync(
    "wsl.exe",
    ["-d", distro, "--", "sh", "-c", `ps -ef | grep -F ${KEEPALIVE_MARKER} | grep -v grep`],
    {
      stdio: "ignore",
      windowsHide: true,
      timeout: 8_000,
    },
  );
  return result.error === undefined && result.status === 0;
}

/**
 * 启动一个 detached 的空闲 shell 让 WSL 发行版常驻，避免每次首次访问都等 VM 冷启动。
 * 重复调用会先检查发行版内已有保活进程；失败时静默降级，不影响宿主启动。
 * 设置 HL_WSL_KEEPALIVE=0 可关闭。
 */
export function wslKeepAlive(distro = wslDistro()): void {
  if (process.platform !== "win32") return;
  if (process.env.HL_WSL_KEEPALIVE === "0") return;
  if (startedKeepalives.has(distro)) return;
  if (wslKeepAliveRunning(distro)) {
    startedKeepalives.add(distro);
    return;
  }
  // 注释里的标记会出现在 sh -c 的 cmdline 中，供下一次启动去重
  const child = spawn(
    "wsl.exe",
    ["-d", distro, "--", "sh", "-c", `while :; do sleep 3600; done # ${KEEPALIVE_MARKER}`],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.on("error", () => startedKeepalives.delete(distro));
  child.unref();
  startedKeepalives.add(distro);
}

/** 通过 wsl.exe 判断 Linux 路径是否为已存在的目录 */
export function wslDirectoryExists(linuxPath: string, distro = wslDistro()): boolean {
  const result = spawnSync(
    "wsl.exe",
    ["-d", distro, "--", "test", "-d", linuxPath],
    { stdio: "ignore", windowsHide: true, timeout: 8_000 },
  );
  return result.error === undefined && result.status === 0;
}

/**
 * 通过 wsl.exe 取得该发行版中 ~ 对应的 Linux 路径。
 * 探测失败时回退到 /home/<Windows 用户名>，避免调用方拿到 null 后误用根目录。
 */
export function wslHome(distro = wslDistro()): string {
  const fallback = `/home/${os.userInfo().username}`;
  try {
    const result = spawnSync("wsl.exe", ["-d", distro, "--", "sh", "-c", "printf %s \"$HOME\""], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
    });
    const value = result.stdout?.trim();
    return result.error === undefined && result.status === 0 && value?.startsWith("/")
      ? value
      : fallback;
  } catch {
    return fallback;
  }
}

/**
 * WSL 不会自动导入 Windows 环境变量，必须在 WSLENV 里逐个声明。
 * 只声明显式设置的键，避免把整个 process.env（含 PATH）带进发行版。
 */
export function wslEnv(
  base: NodeJS.ProcessEnv | undefined,
  keys: readonly string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(base ?? process.env) };
  const declared = new Set(
    (env.WSLENV ?? "")
      .split(":")
      .map((name) => name.trim())
      .filter(Boolean),
  );
  for (const key of keys) if (key) declared.add(key);
  env.WSLENV = [...declared].join(":");
  return env;
}

/**
 * 把配置中的工作目录换成宿主文件系统可访问的形式。
 * windows 环境原样返回；wsl 环境用 UNC 路径，文件工具即可通过 Node fs 读写。
 */
export function runtimeWorkspace(
  workspace: string,
  environment: WorkspaceEnvironment,
  distro = wslDistro(),
): string {
  if (environment !== "wsl" || isWslUncPath(workspace)) return workspace;
  return wslLinuxToUnc(workspace, distro);
}
