import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  wslDistro,
  wslDistroAsync,
  wslEnv,
  wslHome as wslDistroHome,
  wslUncToLinux,
  type WorkspaceEnvironment,
} from "@hl/harness";

/**
 * 编码执行手的运行环境。
 * windows = 在宿主上启动 pi-acp.cmd；wsl = 在 WSL 的 Linux 里启动 pi-acp。
 */
import type { ResolvedRemoteConnection } from "@hl/harness";

export interface AgentRuntimeEnv {
  environment: WorkspaceEnvironment;
  distro: string;
  /** remote 环境的已解析 SSH 连接（凭证明文只在内存） */
  remote?: ResolvedRemoteConnection;
  /** 远端节点部署的 Bot：命令经节点执行器 /exec 执行（不走 SSH） */
  nodeExec?: (
    command: string,
    cwd?: string,
    timeoutMs?: number,
  ) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}

export function agentRuntimeEnv(
  environment: WorkspaceEnvironment = "windows",
  distro = environment === "wsl" ? wslDistro() : "",
  remote?: ResolvedRemoteConnection,
): AgentRuntimeEnv {
  return { environment, distro, ...(remote ? { remote } : {}) };
}

/** 异步解析执行手运行环境；WSL 发行版枚举不会阻塞事件循环 */
export async function resolveAgentRuntimeEnv(
  environment: WorkspaceEnvironment = "windows",
  remote?: ResolvedRemoteConnection,
): Promise<AgentRuntimeEnv> {
  return {
    environment,
    distro: environment === "wsl" ? await wslDistroAsync() : "",
    ...(remote ? { remote } : {}),
  };
}

/** 执行手家目录：windows 用宿主 home，wsl 用发行版内 home，remote 用远端 home */
export function wslHome(runtime: AgentRuntimeEnv): string {
  if (runtime.environment === "remote") {
    // 优先用探测到的真实 home 显示与拼接；没探测到时退回 $HOME 占位，
    // 连接管理器的 exec/execStream 会在执行前把 $HOME 展开为真实路径。
    return runtime.remote?.home || "$HOME";
  }
  if (runtime.environment !== "wsl") return os.homedir().replace(/\\/g, "/");
  return wslDistroHome(runtime.distro);
}

/** WSL 里执行手的家目录：~/.hl/code-agents */
export function wslAgentsHome(runtime: AgentRuntimeEnv): string {
  return path.posix.join(wslHome(runtime), ".hl", "code-agents");
}

/** 在 WSL 里判断文件/目录是否存在（Node 的 existsSync 对 \\wsl$\ 不可靠） */
export function wslPathExists(linuxPath: string, runtime: AgentRuntimeEnv): boolean {
  // 等价 `--` 但没有 shell：`wsl.exe -d <distro> -- <cmd>` 会把整条命令再经默认 shell
  // 解析一次，反引号 / $() / $VAR 会在真正执行前被展开（heredoc 正文里的命令也会被跑掉）。
  const result = spawnSync(
    "wsl.exe",
    ["-d", runtime.distro, "--exec", "test", "-e", toLinuxPath(linuxPath)],
    { stdio: "ignore", windowsHide: true, timeout: 8_000 },
  );
  return result.error === undefined && result.status === 0;
}

/** 宿主路径 → Linux 路径；已经是 Linux 路径则原样返回 */
export function toLinuxPath(value: string): string {
  if (value.startsWith("/")) return value;
  const unc = wslUncToLinux(value);
  if (unc) return unc;
  // Windows 盘符路径在 WSL 里是 /mnt/<drive>/...，不能只把反斜杠换成 /
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(value);
  if (drive) return `/mnt/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, "/")}`;
  return value.replace(/\\/g, "/");
}

/** 宿主路径 → WSL 里执行命令用的参数；windows 环境原样返回 */
export function runtimePath(value: string, runtime: AgentRuntimeEnv): string {
  return runtime.environment === "wsl" ? toLinuxPath(value) : value;
}

/**
 * Windows 的 shell:true 会按空格拆参数，含路径的命令必须自己加引号，
 * 否则 cmd 会把路径截断（安装目录在用户目录下，路径常带空格）。
 */
export function quoteForShell(command: string): string {
  if (process.platform !== "win32") return command;
  if (command.startsWith('"') || !/[\\/]/.test(command)) return command;
  return `"${command}"`;
}

export interface AgentRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface AgentSpawnSpec {
  command: string;
  args: string[];
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    windowsHide?: boolean;
  };
}

/**
 * 宿主 / WSL 统一启动参数：路径转换、wsl.exe 包装与 Windows 引号规则都收在这里。
 * 调用方只负责给可执行文件、参数和工作目录。
 */
export function agentSpawnSpec(input: {
  exe: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  envKeys?: readonly string[];
  runtime?: AgentRuntimeEnv;
}): AgentSpawnSpec {
  const runtime = input.runtime ?? agentRuntimeEnv("windows");
  if (runtime.environment === "wsl") {
    return {
      command: "wsl.exe",
      args: [
        "-d",
        runtime.distro,
        ...(input.cwd ? ["--cd", toLinuxPath(input.cwd)] : []),
        // 用 --exec 直传 argv，避免 WSL 再经默认 shell 展开参数里的引号/$变量
        "--exec",
        toLinuxPath(input.exe),
        ...input.args,
      ],
      options: {
        env: wslEnv(input.env, input.envKeys ?? []),
        windowsHide: true,
      },
    };
  }
  const command = quoteForShell(input.exe);
  // Windows 上 .cmd 包装脚本必须过 shell 才能启动。shell 模式下 child_process 本就会把
  // command 与 args 用空格拼成一条命令行，但「带 args 数组」会触发 Node 22+ 的 DEP0190；
  // 这里提前拼好，实际传给 cmd.exe 的内容完全一致。
  if (process.platform === "win32") {
    return {
      command: [command, ...input.args].join(" "),
      args: [],
      options: {
        cwd: input.cwd,
        env: input.env ?? process.env,
        shell: true,
        windowsHide: true,
      },
    };
  }
  return {
    command,
    args: input.args,
    options: {
      cwd: input.cwd,
      env: input.env ?? process.env,
      shell: false,
      windowsHide: true,
    },
  };
}

/** 短命令（版本探测、npm 安装等）按环境执行 */
export async function runAgentCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /** 需要传进 WSL 的环境变量名（经 WSLENV 声明） */
    envKeys?: string[];
    timeoutMs?: number;
    runtime?: AgentRuntimeEnv;
  } = {},
): Promise<AgentRunResult> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const runtime = options.runtime ?? agentRuntimeEnv("windows");

  // remote：节点执行器（部署 Bot）或经 SSH exec 执行短命令（安装、版本探测等）
  if (runtime.environment === "remote" && (runtime.nodeExec || runtime.remote)) {
    const { getRemoteConnections, shellQuote } = await import("@hl/harness");
    const envParts = Object.entries(options.env ?? {})
      .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      .map(([key, value]) => `export ${key}=${shellQuote(String(value ?? ""))}`);
    const parts = [
      ...(options.cwd ? [`cd ${shellQuote(options.cwd)}`] : []),
      ...envParts,
      [shellQuote(command), ...args.map(shellQuote)].join(" "),
    ];
    if (runtime.nodeExec) {
      const result = await runtime.nodeExec(parts.join(" && "), options.cwd, timeoutMs);
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      };
    }
    const result = await getRemoteConnections().exec(runtime.remote!, parts.join(" && "), {
      timeoutMs,
    });
    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  }

  const spec = agentSpawnSpec({
    exe: command,
    args,
    cwd: options.cwd,
    env: options.env,
    envKeys: options.envKeys,
    runtime,
  });
  const child = spawn(spec.command, spec.args, {
    ...spec.options,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return await new Promise<AgentRunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (buf: Buffer) => {
      stdout = (stdout + buf.toString()).slice(-20_000);
    });
    child.stderr?.on("data", (buf: Buffer) => {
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
