import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { shellQuote, wslLinuxToUnc } from "@hl/harness";
import type { CodeAgentProvider, CodeAgentProviderView, CodeAgentStatus } from "@hl/contracts";
import { listAdapters, type CodeAgentAdapter } from "./adapters.ts";
import {
  agentRuntimeEnv,
  runAgentCommand,
  wslAgentsHome,
  wslPathExists,
  type AgentRuntimeEnv,
} from "./wsl-runtime.ts";

export const CODE_AGENTS_HOME = path.join(homedir(), ".hl", "code-agents");

const INSTALL_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;

/** 执行手安装目录：windows 用宿主 home，wsl 用发行版内 home，remote 用远端 home */
export function agentsHome(runtime: AgentRuntimeEnv = agentRuntimeEnv("windows")): string {
  // remote 复用 wslAgentsHome：它会优先用已探测到的 runtime.remote.home 真实绝对路径，
  // 仅在探测失败时才退回 $HOME 占位（由连接管理器 exec 前展开）。绝不在这里写死 $HOME，
  // 否则 shellQuote 单引号包裹后 $HOME 变字面量，一键安装/探测路径全部失效。
  if (runtime.environment === "wsl" || runtime.environment === "remote") {
    return wslAgentsHome(runtime);
  }
  return CODE_AGENTS_HOME;
}

function isPosix(runtime: AgentRuntimeEnv): boolean {
  return runtime.environment === "wsl" || runtime.environment === "remote";
}

function binDir(runtime: AgentRuntimeEnv): string {
  const join = isPosix(runtime) ? path.posix.join : path.join;
  return join(agentsHome(runtime), "node_modules", ".bin");
}

function nodeModules(runtime: AgentRuntimeEnv): string {
  const join = isPosix(runtime) ? path.posix.join : path.join;
  return join(agentsHome(runtime), "node_modules");
}

/** 逻辑路径 → 宿主 fs 可访问路径（WSL 走 UNC；remote 保持远端路径不转换） */
function hostPath(value: string, runtime: AgentRuntimeEnv): string {
  if (runtime.environment === "remote") return value;
  return runtime.environment === "wsl" ? wslLinuxToUnc(value, runtime.distro) : value;
}

/** remote 下经 SSH 检测路径是否存在 */
async function remotePathExists(target: string, runtime: AgentRuntimeEnv): Promise<boolean> {
  if (!runtime.remote) return false;
  const { getRemoteConnections } = await import("@hl/harness");
  const result = await getRemoteConnections().exec(runtime.remote, `test -e ${shellQuote(target)}`, {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return result.code === 0;
}

/** 本地路径存在性：remote 只能异步检测，这里同步调用仅用于非远端 */
function pathExists(target: string, runtime: AgentRuntimeEnv): boolean {
  if (runtime.environment === "remote") return false;
  return runtime.environment === "wsl" ? wslPathExists(target, runtime) : existsSync(target);
}

export function binaryPath(
  adapter: CodeAgentAdapter,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): string {
  // wsl / remote 都是 Linux shell：posix 路径、无 .cmd 后缀
  if (isPosix(runtime)) {
    return path.posix.join(binDir(runtime), adapter.bin);
  }
  // 只有 Windows 宿主才需要 .cmd 垫片；Linux / macOS 宿主装的是无后缀可执行文件
  const name = process.platform === "win32" ? `${adapter.bin}.cmd` : adapter.bin;
  return path.join(binDir(runtime), name);
}

/** adapter 自带的环境变量需要显式声明才会传进 WSL */
function spawnOptions(adapter: CodeAgentAdapter): {
  env: NodeJS.ProcessEnv;
  envKeys: string[];
} {
  return {
    env: { ...process.env, ...(adapter.env ?? {}) },
    envKeys: Object.keys(adapter.env ?? {}),
  };
}

type RunResult = Awaited<ReturnType<typeof runAgentCommand>>;

function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    envKeys?: string[];
    timeoutMs?: number;
    runtime?: AgentRuntimeEnv;
  } = {},
): Promise<RunResult> {
  return runAgentCommand(command, args, options);
}

/** 授权失败由运行时写入；探针无法在不建会话的情况下判断登录态。短 TTL 避免用户修复凭据后仍被旧状态拦住。 */
const AUTH_HINT_TTL_MS = 60_000;
const authState = new Map<CodeAgentProvider, { hint: string; at: number }>();

export function markNeedsAuth(provider: CodeAgentProvider, hint: string): void {
  authState.set(provider, { hint, at: Date.now() });
}

export function markAuthOk(provider: CodeAgentProvider): void {
  authState.delete(provider);
}

export function authHintFor(provider: CodeAgentProvider): string | undefined {
  const entry = authState.get(provider);
  if (!entry) return undefined;
  if (Date.now() - entry.at > AUTH_HINT_TTL_MS) {
    authState.delete(provider);
    return undefined;
  }
  return entry.hint;
}

export interface CodeAgentPreflightResult {
  ok: boolean;
  code?: string;
  message?: string;
  meta?: Record<string, unknown>;
}

/**
 * code_task 前置体检：在创建任务/写入 git 快照之前快速判断执行手是否可用，
 * 把「未安装」「缺少 CLI 本体」「未登录/凭据失效」变成明确可操作的错误，而不是启动后抛 AGENT_FAILED。
 */
export async function preflightCodeAgent(
  adapter: CodeAgentAdapter,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<CodeAgentPreflightResult> {
  const authHint = authHintFor(adapter.provider);
  if (authHint) {
    return {
      ok: false,
      code: "AUTH_REQUIRED",
      message:
        `执行手 ${adapter.label} 尚未登录或凭据已失效：${authHint}。请在终端完成登录/更新凭据后重试；已修复可稍后重试。`,
      meta: { provider: adapter.provider, status: "needs-auth" },
    };
  }
  const probe = await probeAdapterBinary(adapter, runtime);
  if (probe.status === "not-installed") {
    return {
      ok: false,
      code: "NOT_INSTALLED",
      message:
        `执行手 ${adapter.label} 未安装（找不到 ${probe.binaryPath}）。` +
        (probe.hint ? ` ${probe.hint}。` : "") +
        "请在 Bot 设置 → 执行手页面安装后再派活。",
      meta: { provider: adapter.provider, status: probe.status, binaryPath: probe.binaryPath },
    };
  }
  if (probe.status === "needs-auth") {
    return {
      ok: false,
      code: "AUTH_REQUIRED",
      message: `执行手 ${adapter.label} 尚未登录：${probe.hint ?? "需要先完成登录"}。请在终端完成登录后重试。`,
      meta: { provider: adapter.provider, status: probe.status },
    };
  }
  if (probe.status === "error") {
    return {
      ok: false,
      code: "AGENT_FAILED",
      message: `执行手 ${adapter.label} 不可用：${probe.hint ?? "版本探测失败"}。`,
      meta: { provider: adapter.provider, status: probe.status },
    };
  }
  // pi-acp 只是一层桥接器：pi 本体缺失时桥接器存在但 session/new 会报 executable not found
  if (adapter.cliVersionBin) {
    const cli = await run(adapter.cliVersionBin, ["--version"], {
      timeoutMs: PROBE_TIMEOUT_MS,
      runtime,
    });
    if (cli.code !== 0 || cli.timedOut) {
      return {
        ok: false,
        code: "NOT_INSTALLED",
        message:
          `执行手 ${adapter.label} 缺少 CLI 本体「${adapter.cliVersionBin}」` +
          (cli.timedOut ? "（版本探测超时）" : "（命令不存在或不可执行）") +
          `。请先安装 ${adapter.cliVersionBin} 本体并确认它在 PATH 中，再重试。`,
        meta: { provider: adapter.provider, missingCli: adapter.cliVersionBin },
      };
    }
  }
  return { ok: true };
}

async function readPackageVersion(
  packageName: string,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<string | undefined> {
  try {
    const join = isPosix(runtime) ? path.posix.join : path.join;
    const file = hostPath(join(nodeModules(runtime), packageName, "package.json"), runtime);
    let raw: string;
    if (runtime.environment === "remote" && runtime.remote) {
      const { getRemoteConnections } = await import("@hl/harness");
      const result = await getRemoteConnections().exec(
        runtime.remote,
        `cat ${shellQuote(file)}`,
        { timeoutMs: PROBE_TIMEOUT_MS },
      );
      if (result.code !== 0) return undefined;
      raw = result.stdout;
    } else {
      raw = await readFile(file, "utf8");
    }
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
export async function probeAdapter(
  adapter: CodeAgentAdapter,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<ProbeResult> {
  const binary = binaryPath(adapter, runtime);
  const exists =
    runtime.environment === "remote"
      ? await remotePathExists(binary, runtime)
      : pathExists(binary, runtime);
  if (!exists) {
    return {
      status: "not-installed",
      binaryPath: binary,
      hint: `未安装，可在此一键安装 ${adapter.packageName}`,
    };
  }
  const version = await readPackageVersion(adapter.packageName, runtime);
  const hint = authHintFor(adapter.provider);
  if (hint) return { status: "needs-auth", version, binaryPath: binary, hint };
  return { status: "ready", version, binaryPath: binary };
}

/**
 * 深度探测：真的跑一次 `--version`，用于「重新检测」和安装后校验。
 * 拿不到版本时回落到 package.json（pi-acp 是纯 stdio 服务端，不响应 --version）。
 * 配置了 cliVersionBin 时优先问真实 CLI（pi 本体），桥接器的版本对用户没有意义。
 */
export async function probeAdapterBinary(
  adapter: CodeAgentAdapter,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<ProbeResult> {
  const binary = binaryPath(adapter, runtime);
  const exists =
    runtime.environment === "remote"
      ? await remotePathExists(binary, runtime)
      : pathExists(binary, runtime);
  if (!exists) {
    return {
      status: "not-installed",
      binaryPath: binary,
      hint: `未安装，可在此一键安装 ${adapter.packageName}`,
    };
  }

  if (adapter.cliVersionBin) {
    const cli = await run(adapter.cliVersionBin, ["--version"], {
      timeoutMs: PROBE_TIMEOUT_MS,
      runtime,
    });
    const cliVersion = cli.stdout.trim().split(/\s+/).find((token) => /^\d+\.\d+\.\d+/.test(token));
    if (cliVersion) {
      const hint = authHintFor(adapter.provider);
      const result: ProbeResult = { status: "ready", version: cliVersion, binaryPath: binary };
      return hint ? { ...result, status: "needs-auth", hint } : result;
    }
    // CLI 不在 PATH（比如装了桥接器还没装 pi 本体）时回落到桥接器自己的探测
  }

  const result = await run(hostPath(binary, runtime), ["--version"], {
    ...spawnOptions(adapter),
    timeoutMs: PROBE_TIMEOUT_MS,
    runtime,
  });
  const fromCli = result.stdout.trim().split(/\s+/).find((token) => /^\d+\.\d+\.\d+/.test(token));
  const version = fromCli ?? (await readPackageVersion(adapter.packageName, runtime));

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

export async function listProviderViews(
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<CodeAgentProviderView[]> {
  const adapters = listAdapters();
  // 配置了 cliVersionBin 的（pi）用深探测拿真实 CLI 版本 —— 桥接器的版本号对用户没有意义
  const probes = await Promise.all(
    adapters.map((adapter) =>
      adapter.cliVersionBin
        ? probeAdapterBinary(adapter, runtime)
        : probeAdapter(adapter, runtime),
    ),
  );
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
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<InstallResult> {
  if (anyInstalling()) {
    return { ok: false, message: "已有安装任务在进行中" };
  }
  installing.add(adapter.provider);
  try {
    onProgress({ phase: "download", message: `准备安装 ${adapter.packageName}` });

    // 先确保安装根目录存在。远端 shell 会先 cd 到该目录，不存在会直接导致 cd 失败；
    // 本地/WSL 下 npm --prefix 虽会自动建，但提前建好对三者都安全且幂等。
    await ensureInstallHome(runtime);

    const result = await run(
      "npm",
      [
        "install",
        adapter.packageName,
        ...(adapter.extraPackages ?? []),
        "--no-audit",
        "--no-fund",
        "--loglevel",
        "error",
        "--prefix",
        agentsHome(runtime),
      ],
      { cwd: agentsHome(runtime), timeoutMs: INSTALL_TIMEOUT_MS, runtime },
    );

    const log = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-50).join("\n");

    if (result.timedOut) {
      onProgress({ phase: "failed", message: "安装超时（5 分钟）" });
      return { ok: false, message: "安装超时（5 分钟）", log };
    }
    if (result.code !== 0) {
      onProgress({ phase: "failed", message: "npm install 失败" });
      // 远端常见失败原因：目标机没装 Node.js/npm，或 npm 不在非登录 shell 的 PATH 里。
      // 附一段环境诊断，便于用户判断是代码问题还是远端前置条件缺失。
      let diagnostic = "";
      if (runtime.environment === "remote" && runtime.remote) {
        try {
          const { getRemoteConnections } = await import("@hl/harness");
          const probe = await getRemoteConnections().exec(
            runtime.remote,
            'command -v npm || echo NO_NPM; command -v node || echo NO_NODE; ls -d "$HOME/.nvm/versions/node/"*/bin 2>/dev/null || echo NO_NVM_DIR',
            { timeoutMs: PROBE_TIMEOUT_MS },
          );
          diagnostic = `\n[远端环境诊断]\n${probe.stdout.trim()}`;
        } catch {
          // ignore
        }
      }
      return { ok: false, message: "npm install 失败", log: log + diagnostic };
    }

    onProgress({ phase: "verify", message: "校验安装结果" });
    const probe = await probeAdapterBinary(adapter, runtime);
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

export async function ensureInstallHome(
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<void> {
  const body = `${JSON.stringify({ name: "hl-code-agents", private: true, version: "0.0.0" }, null, 2)}\n`;
  const home = agentsHome(runtime);
  if (runtime.environment === "remote" && runtime.remote) {
    const { getRemoteConnections } = await import("@hl/harness");
    await getRemoteConnections().exec(
      runtime.remote,
      `mkdir -p ${shellQuote(home)} && [ -f ${shellQuote(path.posix.join(home, "package.json"))} ] || printf '%s' ${shellQuote(body)} > ${shellQuote(path.posix.join(home, "package.json"))}`,
      { timeoutMs: PROBE_TIMEOUT_MS },
    );
    return;
  }
  const { mkdir, writeFile } = await import("node:fs/promises");
  const fsHome = hostPath(home, runtime);
  await mkdir(fsHome, { recursive: true });
  const pkgPath = (isPosix(runtime) ? path.posix : path).join(fsHome, "package.json");
  if (!pathExists(pkgPath, runtime)) {
    await writeFile(pkgPath, body, "utf8");
  }
}

/** pi 的 MCP 落地包（pi-mcp-adapter 扩展） */
export const PI_MCP_ADAPTER_PACKAGE = "pi-mcp-adapter";

/** pi-mcp-adapter 的扩展入口（-e 直接加载的 TS 文件） */
export function piMcpAdapterEntry(
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): string {
  const join = isPosix(runtime) ? path.posix.join : path.join;
  return join(nodeModules(runtime), PI_MCP_ADAPTER_PACKAGE, "index.ts");
}

/**
 * 确保 pi-mcp-adapter 已安装；宿主给 pi 下发 MCP 时按需补装。
 * 已存在时直接返回，不做网络请求。
 */
export async function ensurePiMcpAdapter(
  onProgress: (message: string) => void = () => undefined,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<{ ok: boolean; message?: string }> {
  const entryExists = async (): Promise<boolean> =>
    runtime.environment === "remote"
      ? await remotePathExists(piMcpAdapterEntry(runtime), runtime)
      : pathExists(piMcpAdapterEntry(runtime), runtime);
  if (await entryExists()) return { ok: true };
  onProgress(`正在安装 ${PI_MCP_ADAPTER_PACKAGE}…`);
  await ensureInstallHome(runtime);
  const result = await run(
    "npm",
    ["install", PI_MCP_ADAPTER_PACKAGE, "--no-audit", "--no-fund", "--loglevel", "error", "--prefix", agentsHome(runtime)],
    { cwd: agentsHome(runtime), timeoutMs: INSTALL_TIMEOUT_MS, runtime },
  );
  if (result.timedOut) return { ok: false, message: `${PI_MCP_ADAPTER_PACKAGE} 安装超时` };
  if (result.code !== 0 || !(await entryExists())) {
    const log = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-10).join("\n");
    return { ok: false, message: `${PI_MCP_ADAPTER_PACKAGE} 安装失败：${log || "未知错误"}` };
  }
  return { ok: true };
}

/** 单个更新目标的进度 */
export interface UpdateProgress {
  phase: "check" | "download" | "verify" | "done" | "failed";
  message?: string;
}

export interface UpdateResult {
  ok: boolean;
  /** 是否真的装了新版本；false 且 ok 表示已是最新 */
  updated: boolean;
  currentVersion?: string;
  latestVersion?: string;
  message: string;
  log?: string;
}

/** 全局单例更新锁：与安装互斥，避免同时写同一个 prefix / 全局目录 */
const updating = new Set<CodeAgentProvider>();

export function isUpdating(provider: CodeAgentProvider): boolean {
  return updating.has(provider);
}

function normalizeVersion(value: string): string {
  return value.trim().replace(/^v/i, "");
}

/** npm registry 上某包的最新版本；查询失败返回 null */
export async function latestPackageVersion(
  packageName: string,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<string | null> {
  const result = await run("npm", ["view", packageName, "version", "--loglevel", "error"], {
    cwd: agentsHome(runtime),
    timeoutMs: 30_000,
    runtime,
  });
  if (result.code !== 0) return null;
  const version = normalizeVersion(result.stdout.trim().split("\n").pop() ?? "");
  return /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

/**
 * 「检测更新」：对比真实 CLI 版本与 npm 最新版，有新版本就升级全部更新目标。
 * pi 会同时更新全局 pi 本体与本地桥接器 / MCP 扩展，保持三者版本匹配。
 */
export async function updateAdapter(
  adapter: CodeAgentAdapter,
  onProgress: (progress: UpdateProgress) => void = () => undefined,
  runtime: AgentRuntimeEnv = agentRuntimeEnv("windows"),
): Promise<UpdateResult> {
  if (anyInstalling() || updating.size > 0) {
    return { ok: false, updated: false, message: "已有安装或更新任务在进行中" };
  }
  updating.add(adapter.provider);
  try {
    const targets = adapter.updateTargets ?? [{ name: adapter.packageName }];
    const primary = targets[0]!;
    const currentVersion = (await probeAdapterBinary(adapter, runtime)).version;
    onProgress({ phase: "check", message: `查询 ${primary.name} 最新版本` });
    const latest = await latestPackageVersion(primary.name, runtime);
    if (!latest) {
      return {
        ok: false,
        updated: false,
        currentVersion,
        message: "无法查询最新版本（npm 查询失败，请检查网络后重试）",
      };
    }
    if (!currentVersion) {
      return {
        ok: false,
        updated: false,
        latestVersion: latest,
        message: `无法探测当前版本；npm 最新为 v${latest}`,
      };
    }
    if (normalizeVersion(currentVersion) === latest) {
      return {
        ok: true,
        updated: false,
        currentVersion,
        latestVersion: latest,
        message: `已是最新版本 v${latest}`,
      };
    }

    for (const target of targets) {
      onProgress({
        phase: "download",
        message: `更新 ${target.name} → v${latest}${target.global ? "（全局）" : ""}`,
      });
      const args = target.global
        ? ["install", "-g", `${target.name}@latest`, "--no-audit", "--no-fund", "--loglevel", "error"]
        : [
            "install",
            `${target.name}@latest`,
            "--no-audit",
            "--no-fund",
            "--loglevel",
            "error",
            "--prefix",
            agentsHome(runtime),
          ];
      const result = await run("npm", args, {
        cwd: agentsHome(runtime),
        timeoutMs: INSTALL_TIMEOUT_MS,
        runtime,
      });
      const log = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-30).join("\n");
      if (result.timedOut) {
        return { ok: false, updated: false, currentVersion, latestVersion: latest, message: `更新 ${target.name} 超时`, log };
      }
      if (result.code !== 0) {
        return { ok: false, updated: false, currentVersion, latestVersion: latest, message: `更新 ${target.name} 失败`, log };
      }
    }

    onProgress({ phase: "verify", message: "校验更新结果" });
    const after = await probeAdapterBinary(adapter, runtime);
    onProgress({ phase: "done", message: after.version });
    return {
      ok: true,
      updated: true,
      currentVersion,
      latestVersion: after.version ?? latest,
      message: after.version ? `已更新到 v${after.version}` : "已更新完成",
    };
  } finally {
    updating.delete(adapter.provider);
  }
}
