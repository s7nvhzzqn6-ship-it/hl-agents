import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkspaceEnvironment } from "@hl/contracts";

/** 工作目录所在环境：windows = 宿主；wsl = Linux 子系统；remote = SSH 远端 */
export type { WorkspaceEnvironment } from "@hl/contracts";

const UNC_PREFIX = "\\\\wsl$";
const UNC_PATTERN = String.raw`^\\\\wsl(?:\$|\.localhost)\\[^\\]+`;

let defaultDistroCache: string | undefined;
let defaultDistroAsyncCache: string | undefined;

const KEEPALIVE_MARKER = "hl-wsl-keepalive";
const startedKeepalives = new Set<string>();

/**
 * 同步兜底：给同步 UI / 旧调用点用；异步链路优先 wslDistroAsync()。
 * 优先 HL_WSL_DISTRO，否则读取系统默认发行版；解析失败时回退 Ubuntu。
 */
export function wslDistro(): string {
  const configured = process.env.HL_WSL_DISTRO?.trim();
  if (configured) return configured;
  if (defaultDistroAsyncCache) return defaultDistroAsyncCache;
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

/** 把 wsl.exe 的 UTF-16LE 输出（可能被当作 UTF-8 读入）还原成文本 */
function decodeWslOutput(buffer: Buffer): string {
  const utf8 = buffer.toString("utf8");
  return utf8.includes("\0") ? buffer.toString("utf16le") : utf8;
}

/** 异步执行一次 wsl.exe 并收集 stdout，避免同步枚举发行版阻塞事件循环 */
function captureWsl(
  args: string[],
  timeoutMs = 8_000,
): Promise<{ code: number | null; stdout: Buffer }> {
  return new Promise((resolve) => {
    const child = spawn("wsl.exe", args, {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks) });
    };
    timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

/**
 * 异步解析默认 WSL 发行版。
 * 执行手等异步链路优先用它；解析结果会回填同步缓存，兼容旧调用点。
 */
export async function wslDistroAsync(): Promise<string> {
  const configured = process.env.HL_WSL_DISTRO?.trim();
  if (configured) return configured;
  if (defaultDistroAsyncCache) return defaultDistroAsyncCache;
  if (process.platform !== "win32") {
    defaultDistroAsyncCache = defaultDistroCache ?? "Ubuntu";
    return defaultDistroAsyncCache;
  }
  const { code, stdout } = await captureWsl(["-l", "-v"]);
  if (code === 0) {
    const lines = decodeWslOutput(stdout)
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\s+/g, " "));
    const marked = lines.find((line) => /^\*\s+\S+/.test(line));
    const name = marked?.match(/^\*\s+(\S+)/)?.[1];
    if (name) {
      defaultDistroAsyncCache = name;
      defaultDistroCache = name;
      return name;
    }
  }
  defaultDistroAsyncCache = defaultDistroCache ?? "Ubuntu";
  return defaultDistroAsyncCache;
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

function keepAlivePidFile(distro: string): string {
  const safe = distro.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(os.tmpdir(), `hl-wsl-keepalive-${safe}.pid`);
}

/** 用 Windows 侧 PID 文件去重，避免为了探测再启动一次 wsl.exe */
function runningKeepAlivePid(distro: string): number | undefined {
  try {
    const pid = Number(readFileSync(keepAlivePidFile(distro), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Windows Terminal 作为默认终端时，单靠 CREATE_NO_WINDOW 仍可能闪窗。
 * 这里用 PowerShell 的 Start-Process -WindowStyle Hidden 启动真正的 wsl.exe，
 * 由 PowerShell 把 wsl 的 PID 写盘后退出；宿主不再保留任何控制台窗口。
 */
function startKeepAliveHidden(distro: string, pidFile: string): boolean {
  const powershell = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!existsSync(powershell)) return false;
  // Start-Process 的 -ArgumentList 是数组拼接：只给含空格的脚本参数加引号，
  // 发行版名保持裸值，否则 wsl.exe 会收到被拆开的命令并立即退出。
  const safeDistro = distro.replace(/"/g, "");
  const argumentList = [
    "-d",
    safeDistro,
    "--exec",
    "sh",
    "-c",
    `"while :; do sleep 3600; done # ${KEEPALIVE_MARKER}"`,
  ]
    .map(psQuote)
    .join(",");
  const script = [
    `$p = Start-Process -FilePath wsl.exe -ArgumentList @(${argumentList}) -WindowStyle Hidden -PassThru`,
    `Set-Content -LiteralPath ${psQuote(pidFile)} -Value $p.Id -Encoding ascii`,
  ].join("; ");
  const child = spawn(
    powershell,
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
    {
      detached: false,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.on("error", () => startedKeepalives.delete(distro));
  child.unref();
  return true;
}

/**
 * 启动一个空闲 shell 让 WSL 发行版常驻，避免每次首次访问都等 VM 冷启动。
 * 用 Windows 侧 PID 文件去重；失败时静默降级，不影响宿主启动。
 * 设置 HL_WSL_KEEPALIVE=0 可关闭。
 */
export function wslKeepAlive(distro = wslDistro()): void {
  if (process.platform !== "win32") return;
  if (process.env.HL_WSL_KEEPALIVE === "0") return;
  if (startedKeepalives.has(distro)) return;
  if (runningKeepAlivePid(distro)) {
    startedKeepalives.add(distro);
    return;
  }
  // 注释里的标记会出现在 sh -c 的 cmdline 中，方便人工排查
  if (startKeepAliveHidden(distro, keepAlivePidFile(distro))) startedKeepalives.add(distro);
}

const DIRECTORY_CACHE_TTL_MS = 15_000;
const directoryCache = new Map<string, { ok: boolean; at: number }>();
const directoryInflight = new Map<string, Promise<boolean>>();

function directoryCacheKey(linuxPath: string, distro: string): string {
  return distro + "\0" + linuxPath;
}

function readDirectoryCache(key: string): boolean | undefined {
  const hit = directoryCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > DIRECTORY_CACHE_TTL_MS) {
    directoryCache.delete(key);
    return undefined;
  }
  return hit.ok;
}

/**
 * 通过 wsl.exe 判断 Linux 路径是否为已存在的目录（同步版本）。
 * 每次调用都会 spawnSync 一个 wsl.exe（几百毫秒且阻塞事件循环），
 * 结果按路径缓存一小段时间，异步链路请用 wslDirectoryExistsAsync。
 */
export function wslDirectoryExists(linuxPath: string, distro = wslDistro()): boolean {
  const key = directoryCacheKey(linuxPath, distro);
  const cached = readDirectoryCache(key);
  if (cached !== undefined) return cached;
  const result = spawnSync(
    "wsl.exe",
    ["-d", distro, "--exec", "test", "-d", linuxPath],
    { stdio: "ignore", windowsHide: true, timeout: 8_000 },
  );
  const ok = result.error === undefined && result.status === 0;
  directoryCache.set(key, { ok, at: Date.now() });
  return ok;
}

/** 异步判断 WSL 目录是否存在：不阻塞事件循环，并发调用同一路径会合并成一次 wsl.exe */
export async function wslDirectoryExistsAsync(
  linuxPath: string,
  distro = wslDistro(),
): Promise<boolean> {
  const key = directoryCacheKey(linuxPath, distro);
  const cached = readDirectoryCache(key);
  if (cached !== undefined) return cached;
  const pending = directoryInflight.get(key);
  if (pending) return await pending;
  const task = (async (): Promise<boolean> => {
    const { code } = await captureWsl(["-d", distro, "--exec", "test", "-d", linuxPath]);
    const ok = code === 0;
    directoryCache.set(key, { ok, at: Date.now() });
    return ok;
  })().finally(() => directoryInflight.delete(key));
  directoryInflight.set(key, task);
  return await task;
}

const homeCache = new Map<string, string>();
const homeInflight = new Map<string, Promise<string>>();

/**
 * 通过 wsl.exe 取得该发行版中 ~ 对应的 Linux 路径。
 * 探测成功的结果按发行版缓存（$HOME 不会变），避免每次读设置都拉起一次 wsl.exe。
 * 探测失败时回退到 /home/<Windows 用户名>，且不缓存，下次仍会重试。
 */
export function wslHome(distro = wslDistro()): string {
  const cached = homeCache.get(distro);
  if (cached) return cached;
  const fallback = `/home/${os.userInfo().username}`;
  try {
    const result = spawnSync("wsl.exe", ["-d", distro, "--exec", "sh", "-c", "printf %s \"$HOME\""], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
    });
    const value = result.stdout?.trim();
    if (result.error === undefined && result.status === 0 && value?.startsWith("/")) {
      homeCache.set(distro, value);
      return value;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/** 异步版的 wslHome：不阻塞事件循环，并发调用同一发行版会合并成一次 wsl.exe */
export async function wslHomeAsync(distro = wslDistro()): Promise<string> {
  const cached = homeCache.get(distro);
  if (cached) return cached;
  const pending = homeInflight.get(distro);
  if (pending) return await pending;
  const fallback = `/home/${os.userInfo().username}`;
  const task = (async (): Promise<string> => {
    const { code, stdout } = await captureWsl([
      "-d",
      distro,
      "--exec",
      "sh",
      "-c",
      "printf %s \"$HOME\"",
    ]);
    const value = decodeWslOutput(stdout).trim();
    if (code === 0 && value.startsWith("/")) {
      homeCache.set(distro, value);
      return value;
    }
    return fallback;
  })().finally(() => homeInflight.delete(distro));
  homeInflight.set(distro, task);
  return await task;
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

/** System32 与 WindowsApps 下的 bash.exe 是 WSL 启动器，不是 Git Bash */
const WSL_BASH_LAUNCHER =
  /(?:^|[\\/])windows[\\/]system32[\\/]bash\.exe$|(?:^|[\\/])windowsapps[\\/]bash\.exe$/i;

export function isWslBashLauncher(file: string): boolean {
  return WSL_BASH_LAUNCHER.test(file.trim());
}

/**
 * 解析宿主 Git Bash 路径（仅 Windows 有意义，其他平台直接用 PATH 里的 bash）。
 *
 * Windows 的 PATH 里通常只有 <git>\cmd，直接 spawn("bash") 会命中 System32 的
 * WSL 启动器：命令被悄悄送进 WSL，路径变成 /mnt/...，Windows 工具链全部不可用。
 * 这里跳过 WSL 启动器，再从 git.exe 反推 <git>\bin\bash.exe。
 * 找不到时返回 undefined，由调用方给出明确提示，避免静默跑错环境。
 */
export function resolveWindowsBash(): string | undefined {
  if (process.platform !== "win32") return "bash";
  const explicit = process.env.HL_BASH_PATH?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "bash.exe");
    if (existsSync(candidate) && !isWslBashLauncher(candidate)) return candidate;
  }
  for (const dir of dirs) {
    if (!existsSync(path.join(dir, "git.exe"))) continue;
    const root = path.dirname(dir);
    for (const candidate of [
      path.join(root, "bin", "bash.exe"),
      path.join(root, "usr", "bin", "bash.exe"),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  // 从 Explorer / GUI 启动时 PATH 可能不含 Git，再试常见安装位置
  const fallbacks = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ];
  if (process.env.LOCALAPPDATA) {
    fallbacks.push(path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
  }
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
