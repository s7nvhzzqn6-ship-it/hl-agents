import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { CodeAgentProvider, CodeAgentProviderView, CodeAgentStatus } from "@hl/protocol";
import { listAdapters, type CodeAgentAdapter } from "./adapters.ts";

export const CODE_AGENTS_HOME = path.join(homedir(), ".hl", "code-agents");
const BIN_DIR = path.join(CODE_AGENTS_HOME, "node_modules", ".bin");
const NODE_MODULES = path.join(CODE_AGENTS_HOME, "node_modules");

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;

export function binaryPath(adapter: CodeAgentAdapter): string {
  const name = process.platform === "win32" ? `${adapter.bin}.cmd` : adapter.bin;
  return path.join(BIN_DIR, name);
}

function spawnOptions(adapter: CodeAgentAdapter): { shell: boolean; env: NodeJS.ProcessEnv } {
  return {
    shell: process.platform === "win32",
    env: { ...process.env, ...(adapter.env ?? {}) },
  };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: boolean } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    // Windows 的 shell:true 下路径含空格必须加引号，否则 cmd 会截断路径。
    const exe =
      process.platform === "win32" &&
      (options.shell ?? true) &&
      /[\\/]/.test(command) &&
      !command.startsWith('"')
        ? `"${command}"`
        : command;
    const child = spawn(exe, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: options.shell ?? process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (buf) => {
      stdout = (stdout + buf.toString()).slice(-20_000);
    });
    child.stderr?.on("data", (buf) => {
      stderr = (stderr + buf.toString()).slice(-20_000);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** 授权失败由运行时写入；探针无法在不建会话的情况下判断登录态 */
const authState = new Map<CodeAgentProvider, string>();

export function markNeedsAuth(provider: CodeAgentProvider, hint: string): void {
  authState.set(provider, hint);
}

export function markAuthOk(provider: CodeAgentProvider): void {
  authState.delete(provider);
}

export function authHintFor(provider: CodeAgentProvider): string | undefined {
  return authState.get(provider);
}

async function readPackageVersion(packageName: string): Promise<string | undefined> {
  try {
    const raw = await readFile(path.join(NODE_MODULES, packageName, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

export interface ProbeResult {
  status: CodeAgentStatus;
  version?: string;
  binaryPath: string;
  hint?: string;
}

/**
 * 快速探测：只看文件与 package.json，不启动子进程。
 *
 * 启动路径必须走这个版本 —— 否则每次 host 启动都会真的拉起 codebuddy / pi-acp，
 * 既慢，又会带来日志写入、reg.exe 之类的副作用。
 */
export async function probeAdapter(adapter: CodeAgentAdapter): Promise<ProbeResult> {
  const binary = binaryPath(adapter);
  if (!existsSync(binary)) {
    return {
      status: "not-installed",
      binaryPath: binary,
      hint: `未安装，可在此一键安装 ${adapter.packageName}`,
    };
  }
  const version = await readPackageVersion(adapter.packageName);
  const hint = authHintFor(adapter.provider);
  if (hint) return { status: "needs-auth", version, binaryPath: binary, hint };
  return { status: "ready", version, binaryPath: binary };
}

/**
 * 深度探测：真的跑一次 `--version`，用于「重新检测」和安装后校验。
 * 拿不到版本时回落到 package.json（pi-acp 是纯 stdio 服务端，不响应 --version）。
 */
export async function probeAdapterBinary(adapter: CodeAgentAdapter): Promise<ProbeResult> {
  const binary = binaryPath(adapter);
  if (!existsSync(binary)) {
    return {
      status: "not-installed",
      binaryPath: binary,
      hint: `未安装，可在此一键安装 ${adapter.packageName}`,
    };
  }

  const result = await run(binary, ["--version"], {
    ...spawnOptions(adapter),
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  const fromCli = result.stdout.trim().split(/\s+/).find((token) => /^\d+\.\d+\.\d+/.test(token));
  const version = fromCli ?? (await readPackageVersion(adapter.packageName));

  const hint = authHintFor(adapter.provider);
  if (hint) return { status: "needs-auth", version, binaryPath: binary, hint };

  if (result.timedOut && !version) {
    return {
      status: "error",
      binaryPath: binary,
      hint: `版本探测超时：${adapter.bin} --version 无响应`,
    };
  }

  return { status: "ready", version, binaryPath: binary };
}

export async function listProviderViews(): Promise<CodeAgentProviderView[]> {
  const adapters = listAdapters();
  const probes = await Promise.all(adapters.map((adapter) => probeAdapter(adapter)));
  return adapters.map((adapter, index) => {
    const probe = probes[index]!;
    return {
      provider: adapter.provider,
      label: adapter.label,
      status: probe.status,
      version: probe.version,
      binaryPath: probe.binaryPath,
      supportsReadOnly: adapter.supportsReadOnly,
      routesFs: adapter.routesFs,
      tools: adapter.tools,
      supportsMcp: adapter.supportsMcp,
      supportsSkills: adapter.supportsSkills,
      mcpUnsupportedReason: adapter.mcpUnsupportedReason,
      skillsUnsupportedReason: adapter.skillsUnsupportedReason,
      hint: probe.hint,
    };
  });
}

export interface InstallProgress {
  phase: "download" | "install" | "verify" | "done" | "failed";
  message?: string;
  version?: string;
}

/** 全局单例安装锁：同一时刻只允许一个安装，避免并发写同一个 prefix */
const installing = new Set<CodeAgentProvider>();

export function isInstalling(provider: CodeAgentProvider): boolean {
  return installing.has(provider);
}

export function anyInstalling(): boolean {
  return installing.size > 0;
}

export interface InstallResult {
  ok: boolean;
  version?: string;
  log?: string;
  message?: string;
}

/**
 * 安装一家执行手。
 *
 * 包名只能来自 adapter.packageName —— 这是本模块唯一执行外部命令的入口，
 * 绝不能接受外部传入的包名，否则等价于开放任意代码执行。
 */
export async function installAdapter(
  adapter: CodeAgentAdapter,
  onProgress: (progress: InstallProgress) => void = () => undefined,
): Promise<InstallResult> {
  if (anyInstalling()) {
    return { ok: false, message: "已有安装任务在进行中" };
  }
  installing.add(adapter.provider);
  try {
    onProgress({ phase: "download", message: `准备安装 ${adapter.packageName}` });

    const result = await run(
      "npm",
      [
        "install",
        adapter.packageName,
        "--no-audit",
        "--no-fund",
        "--loglevel",
        "error",
        "--prefix",
        CODE_AGENTS_HOME,
      ],
      { cwd: CODE_AGENTS_HOME, timeoutMs: INSTALL_TIMEOUT_MS },
    );

    const log = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-50).join("\n");

    if (result.timedOut) {
      onProgress({ phase: "failed", message: "安装超时（5 分钟）" });
      return { ok: false, message: "安装超时（5 分钟）", log };
    }
    if (result.code !== 0) {
      onProgress({ phase: "failed", message: "npm install 失败" });
      return { ok: false, message: "npm install 失败", log };
    }

    onProgress({ phase: "verify", message: "校验安装结果" });
    const probe = await probeAdapterBinary(adapter);
    if (probe.status === "not-installed") {
      onProgress({ phase: "failed", message: "安装后未找到可执行文件" });
      return { ok: false, message: "安装后未找到可执行文件", log };
    }

    onProgress({ phase: "done", version: probe.version, message: probe.version });
    return { ok: true, version: probe.version, log };
  } finally {
    installing.delete(adapter.provider);
  }
}

export async function ensureInstallHome(): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(CODE_AGENTS_HOME, { recursive: true });
  const pkgPath = path.join(CODE_AGENTS_HOME, "package.json");
  if (!existsSync(pkgPath)) {
    const body = JSON.stringify({ name: "hl-code-agents", private: true, version: "0.0.0" }, null, 2);
    await writeFile(pkgPath, `${body}\n`, "utf8");
  }
}
