import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  wslDistro,
  wslEnv,
  wslHome as wslDistroHome,
  wslUncToLinux,
  type WorkspaceEnvironment,
} from "@hl/harness";

/**
 * 编码执行手的运行环境。
 * windows = 在宿主上启动 pi-acp.cmd；wsl = 在 WSL 的 Linux 里启动 pi-acp。
 */
export interface AgentRuntimeEnv {
  environment: WorkspaceEnvironment;
  distro: string;
}

export function agentRuntimeEnv(
  environment: WorkspaceEnvironment = "windows",
  distro = wslDistro(),
): AgentRuntimeEnv {
  return { environment, distro };
}

/** 执行手家目录：windows 用宿主 home，wsl 用发行版内 home */
export function wslHome(runtime: AgentRuntimeEnv): string {
  if (runtime.environment !== "wsl") return os.homedir().replace(/\\/g, "/");
  return wslDistroHome(runtime.distro);
}

/** WSL 里执行手的家目录：~/.hl/code-agents */
export function wslAgentsHome(runtime: AgentRuntimeEnv): string {
  return path.posix.join(wslHome(runtime), ".hl", "code-agents");
}

/** 在 WSL 里判断文件/目录是否存在（Node 的 existsSync 对 \\wsl$\ 不可靠） */
export function wslPathExists(linuxPath: string, runtime: AgentRuntimeEnv): boolean {
  const result = spawnSync(
    "wsl.exe",
    ["-d", runtime.distro, "--", "test", "-e", toLinuxPath(linuxPath)],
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
  const runtime = options.runtime ?? agentRuntimeEnv("windows");
  const timeoutMs = options.timeoutMs ?? 8_000;
  const child =
    runtime.environment === "wsl"
      ? spawn(
          "wsl.exe",
          [
            "-d",
            runtime.distro,
            ...(options.cwd ? ["--cd", toLinuxPath(options.cwd)] : []),
            "--",
            toLinuxPath(command),
            ...args,
          ],
          {
            env: wslEnv(options.env, options.envKeys ?? []),
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        )
      : spawn(quoteForShell(command), args, {
          cwd: options.cwd,
          env: options.env ?? process.env,
          shell: process.platform === "win32",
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
