import { spawn } from "node:child_process";
import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import { redactSecrets } from "./redact.ts";
import { resolveWindowsBash, wslDistro, wslEnv, wslUncToLinux, type WorkspaceEnvironment } from "./wsl.ts";
import { runWslSessionCommand } from "./wsl-session.ts";

const MAX_CAPTURE_BYTES = 1024 * 1024;
// 工具自身不再砍成 64KB：返回完整捕获，由运行时统一截断（50KB / 2000 行）并落盘完整文本。
const MAX_CONTENT_BYTES = MAX_CAPTURE_BYTES;
const MAX_VAULT_REFS = 4;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const DENIED_ENV = new Set([
  "PATH",
  "HOME",
  "PWD",
  "SHELL",
  "BASH_ENV",
  "ENV",
  "IFS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PERL5LIB",
  "RUBYOPT",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "PROMPT_COMMAND",
]);

export interface VaultBinding {
  ref: string;
  env?: string;
  header?: string;
  /** MCP：注入到工具参数的 JSON 路径 */
  arg?: string;
}

export interface VaultRequestContext {
  purpose: "bash" | "http" | "browser" | "browserUrl" | "mcp";
  target: string;
}

export type VaultResolveResult =
  | { ok: true; value: string }
  | { ok: false; code: string; message: string };

export type VaultResolver = (
  binding: VaultBinding,
  context: VaultRequestContext,
) => Promise<VaultResolveResult>;

export function createBashTool(options: {
  allowed: boolean;
  defaultTimeoutMs?: number;
  resolveVault?: VaultResolver;
  /** 工作目录运行环境；wsl 时命令在 WSL 的 Linux shell 中执行；remote 时经 SSH */
  workspaceEnv?: WorkspaceEnvironment;
  /** WSL 发行版名；缺省读取 HL_WSL_DISTRO 或 Ubuntu */
  wslDistro?: string;
  /** remote 环境按需解析连接配置 */
  resolveRemote?: () => Promise<import("../remote/index.ts").ResolvedRemoteConnection | undefined>;
  /**
   * 节点执行器模式：提供时，remote 环境经该回调把命令路由到节点 Bot 子进程执行器。
   * 签名与 RemoteConnectionManager.exec 一致，优先于 SSH 分支。
   */
  execRemote?: (
    command: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<import("../remote/index.ts").ExecResult>;
}): Tool {
  const environment = options.workspaceEnv ?? "windows";
  return {
    name: "bash",
    description:
      (environment === "wsl"
        ? "Run a shell command inside the workspace in WSL Linux. Use only when necessary."
        : "Run a shell command inside the workspace. Use only when necessary.") +
      " 可直接在 command 里写多行命令或 heredoc，一次完成一组有依赖的命令；不要先把临时探测脚本 write 到工作区再执行并删除（确需临时文件放 /tmp，并在同一次调用里清理）。" +
      " 等待设备重启/初始化等长耗时命令（最长 5 分钟）直接用 timeout_ms 同步阻塞执行，不要 nohup 后台 + sleep 轮询。" +
      " 多个独立命令可并行调用本工具；同一条命令内做网络探测/抓取时也要并发（`&` + `wait`、`xargs -P`），单个请求加短超时（curl --connect-timeout 3 --max-time 6），不要用循环串行等 20 秒超时。" +
      " 输出只打印判定所需的关键摘要（用 grep/sed/head/tail 截取，约 100–200 行内），不要把整页正文或原始日志回灌上下文。",
    risk: "destructive",
    idempotent: false,
    parallelSafe: true,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_ms: {
          type: "number",
          description: "命令超时毫秒（默认 30000，最大 300000）；长耗时命令直接给足并同步等待，不要拆成后台 + sleep 轮询",
        },
        vaultRefs: {
          type: "array",
          description:
            "Resolve credential references into environment variables for this command. " +
            "The secret is injected only into the child process and scrubbed from output.",
          items: {
            type: "object",
            properties: {
              ref: { type: "string", description: "vault://<id>" },
              env: { type: "string", description: "environment variable name" },
            },
            required: ["ref", "env"],
            additionalProperties: false,
          },
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      if (!options.allowed) {
        return fail("PERMISSION", "bash is disabled; remove --no-bash to enable it");
      }
      try {
        const input = asObject(raw);
        const command = requiredString(input, "command");
        const requested = optionalNumber(input, "timeout_ms") ?? options.defaultTimeoutMs ?? 30_000;
        const timeoutMs = Math.min(Math.max(Math.floor(requested), 1_000), 300_000);
        const bindings = parseVaultBindings(input.vaultRefs);
        const extraEnv: Record<string, string> = {};
        const secrets: string[] = [];
        if (bindings.length > 0) {
          if (!options.resolveVault) {
            return fail("VAULT_UNAVAILABLE", "credential vault is not available in this runtime");
          }
          for (const binding of bindings) {
            const resolved = await options.resolveVault(binding, {
              purpose: "bash",
              target: command,
            });
            if (!resolved.ok) return fail(resolved.code, resolved.message);
            if (!binding.env) {
              return fail("INVALID_ARGS", "vaultRefs[].env is required");
            }
            if (!resolved.value) {
              return fail("VAULT_EMPTY", "vault item resolved to an empty secret");
            }
            extraEnv[binding.env] = resolved.value;
            secrets.push(resolved.value);
          }
        }
        return await runCommand(
          command,
          timeoutMs,
          ctx.workspace,
          ctx.signal,
          extraEnv,
          secrets,
          environment,
          options.wslDistro ?? wslDistro(),
          options.resolveRemote,
          options.execRemote,
        );
      } catch (error) {
        if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
        return fail("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

function parseVaultBindings(raw: unknown): VaultBinding[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError("vaultRefs must be an array");
  if (raw.length > MAX_VAULT_REFS) {
    throw new InputError("vaultRefs supports at most " + MAX_VAULT_REFS + " entries");
  }
  const bindings: VaultBinding[] = [];
  const envs = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InputError("vaultRefs entries must be objects");
    }
    const value = entry as { ref?: unknown; env?: unknown };
    if (typeof value.ref !== "string" || !value.ref.startsWith("vault://")) {
      throw new InputError("vaultRefs[].ref must be vault://<id>");
    }
    if (typeof value.env !== "string" || !ENV_NAME.test(value.env)) {
      throw new InputError("vaultRefs[].env must be an uppercase env name");
    }
    if (DENIED_ENV.has(value.env) || value.env.startsWith("BASH_FUNC_")) {
      throw new InputError("vaultRefs[].env is not allowed: " + value.env);
    }
    if (envs.has(value.env)) {
      throw new InputError("duplicate vault env: " + value.env);
    }
    envs.add(value.env);
    bindings.push({ ref: value.ref, env: value.env });
  }
  return bindings;
}

async function runCommand(
  command: string,
  timeoutMs: number,
  workspace: string,
  signal: AbortSignal,
  extraEnv: Record<string, string> = {},
  secrets: readonly string[] = [],
  environment: WorkspaceEnvironment = "windows",
  distro = wslDistro(),
  resolveRemote?: () => Promise<import("../remote/index.ts").ResolvedRemoteConnection | undefined>,
  execRemote?: (
    command: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<import("../remote/index.ts").ExecResult>,
): Promise<ToolResult> {
  // remote 环境：经节点执行器或 SSH 在远端执行命令，cwd 用远端绝对路径
  if (environment === "remote") {
    // 节点执行器模式（阶段 2b）：命令路由到节点 Bot 子进程，凭证不落节点。
    if (execRemote) {
      try {
        const result = await execRemote(command, { cwd: workspace, env: extraEnv, timeoutMs, signal });
        const content = (result.stderr ? result.stderr + "\n" : "") + result.stdout;
        const clipped = truncateUtf8(content || "(no output)", MAX_CONTENT_BYTES);
        if (result.timedOut) {
          return { ok: false, content: clipped.text, error: { code: "TIMEOUT", message: "remote command timed out", retryable: true } };
        }
        if (result.code !== 0) {
          return {
            ok: false, content: clipped.text,
            error: { code: `EXIT_${result.code ?? "UNKNOWN"}`, message: `remote command exited with ${result.code ?? result.signal ?? "unknown"}`, retryable: false },
            meta: { exitCode: result.code, truncated: clipped.truncated },
          };
        }
        return { ok: true, content: clipped.text, truncated: clipped.truncated, meta: { exitCode: 0 } };
      } catch (error) {
        return fail("REMOTE_EXEC_FAILED", error instanceof Error ? error.message : String(error));
      }
    }
    if (!resolveRemote) {
      return fail("REMOTE_UNAVAILABLE", "remote execution is not configured in this runtime");
    }
    let config: import("../remote/index.ts").ResolvedRemoteConnection | undefined;
    try {
      config = await resolveRemote();
    } catch (error) {
      return fail("REMOTE_CONNECT_FAILED", error instanceof Error ? error.message : String(error));
    }
    if (!config) {
      return fail("REMOTE_UNAVAILABLE", "remote connection is not configured");
    }
    try {
      const { getRemoteConnections } = await import("../remote/index.ts");
      const result = await getRemoteConnections().exec(config, command, {
        cwd: workspace,
        env: extraEnv,
        timeoutMs,
        signal,
      });
      const content = (result.stderr ? result.stderr + "\n" : "") + result.stdout;
      const clipped = truncateUtf8(content || "(no output)", MAX_CONTENT_BYTES);
      if (result.timedOut) {
        return {
          ok: false,
          content: clipped.text,
          error: { code: "TIMEOUT", message: "remote command timed out", retryable: true },
        };
      }
      if (result.code !== 0) {
        return {
          ok: false,
          content: clipped.text,
          error: {
            code: `EXIT_${result.code ?? "UNKNOWN"}`,
            message: `remote command exited with ${result.code ?? result.signal ?? "unknown"}`,
            retryable: false,
          },
          meta: { exitCode: result.code, truncated: clipped.truncated },
        };
      }
      return { ok: true, content: clipped.text, truncated: clipped.truncated, meta: { exitCode: 0 } };
    } catch (error) {
      return fail("REMOTE_EXEC_FAILED", error instanceof Error ? error.message : String(error));
    }
  }
  // wsl 环境：ctx.workspace 是 UNC 路径，命令里的 cwd/HOME/PWD 必须是 Linux 路径
  const linuxCwd =
    environment === "wsl"
      ? workspace.startsWith("/")
        ? workspace
        : wslUncToLinux(workspace) ?? ""
      : workspace;
  if (environment === "wsl" && !linuxCwd.startsWith("/")) {
    return fail(
      "INVALID_WORKSPACE",
      `WSL 工作目录必须是 Linux 绝对路径或 \\\\wsl$\\ UNC 路径：${workspace}`,
    );
  }
  // WSL 常驻执行器：同一 (distro, workspace) 复用一条 wsl.exe/python 工作进程，
  // 省掉每条 bash 命令重新启动 wsl.exe 的 ~250ms；不可用时自动回退到下面的一次性 spawn。
  if (environment === "wsl") {
    const viaSession = await runWslSessionCommand({
      distro,
      cwd: linuxCwd,
      command,
      timeoutMs,
      signal,
      env: extraEnv,
    });
    if (viaSession) {
      if (viaSession.aborted) return fail("TIMEOUT", "command aborted");
      if (viaSession.error) return fail("INTERNAL", viaSession.error);
      if (viaSession.timedOut) {
        return fail("TIMEOUT", `command timed out after ${timeoutMs}ms`);
      }
      if (viaSession.overflow) return fail("TOO_LARGE", "command output exceeded 1MB");
      const output = redactSecrets(
        [viaSession.stdout.trimEnd(), viaSession.stderr.trimEnd()].filter(Boolean).join("\n[stderr]\n"),
        secrets,
      );
      const exitCode = viaSession.code ?? -1;
      const clipped = truncateUtf8(output || "(no output)", MAX_CONTENT_BYTES);
      if (exitCode === 0) {
        return { ok: true, content: clipped.text, truncated: clipped.truncated, meta: { exitCode } };
      }
      return {
        ok: false,
        content: `exit ${exitCode}\n${clipped.text}`.trim(),
        truncated: clipped.truncated,
        error: { code: "EXIT_NONZERO", message: `exit code ${exitCode}`, retryable: false },
        meta: { exitCode },
      };
    }
  }

  // 宿主环境必须用 Git Bash：直接 spawn("bash") 在 Windows 上会命中
  // System32 的 WSL 启动器，命令被悄悄送进 WSL，路径和工具链全变。
  const bashPath = environment === "wsl" ? "bash" : resolveWindowsBash();
  if (!bashPath) {
    return fail(
      "BASH_NOT_FOUND",
      "未找到 Git Bash。请安装 Git for Windows，或用 HL_BASH_PATH 指定 Git Bash 的 bash.exe " +
        "（不要指向 C:\\Windows\\System32\\bash.exe，那是 WSL 启动器）。",
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: linuxCwd,
    PWD: linuxCwd,
  };
  for (const key of Object.keys(env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|SSH_AUTH_SOCK)/i.test(key)) delete env[key];
  }
  Object.assign(env, extraEnv);

  return await new Promise<ToolResult>((resolve) => {
    const child =
      environment === "wsl"
        ? spawn(
            "wsl.exe",
            // 必须用 --exec：`--` 会让 WSL 把命令参数再经默认 shell 解析一次，
            // 引号里的反引号 / $() / $VAR 会被提前展开（heredoc 写记忆时甚至把正文里的命令真的执行了）。
            ["-d", distro, "--cd", linuxCwd, "--exec", "bash", "--noprofile", "--norc", "-c", command],
            {
              // WSL 不导入 Windows 环境变量，HOME/PWD 与 vault 注入的密钥要经 WSLENV 声明
              env: wslEnv(env, ["HOME", "PWD", ...Object.keys(extraEnv)]),
              // detached 下 wsl.exe 的 stdio 管道在 Windows 上收不到输出，必须保持前台子进程
              detached: false,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            },
          )
        : spawn(bashPath, ["--noprofile", "--norc", "-c", command], {
            cwd: workspace,
            env,
            // Windows 上 detached 会脱离父控制台并新建窗口，且不能用进程组信号收尾
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });

    let stdout = "";
    let stderr = "";
    let captured = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;
    /** 超时 kill 后的兜底强制结束定时器（防止 close 事件丢失导致 Promise 永不 resolve） */
    let forceTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (): void => {
      if (!child.pid) return;
      // Windows 没有进程组信号，用 taskkill /T 结束整棵进程树
      if (process.platform === "win32") {
        try {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          child.kill();
        }
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };

    const finish = (result: ToolResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    /**
     * 超时后强制收尾：killGroup() 只是发出杀进程请求，Windows 的 taskkill /T、
     * WSL 启动器、孙进程都可能让 close 事件迟迟不来甚至永远不来。
     * 给一个短宽限期，仍未 close 就直接 resolve，避免工具把整个 Turn 卡死
     * （表现为界面上一直转圈，最后只能手动中止 → interrupted）。
     */
    const forceFinishOnTimeout = (): void => {
      if (settled) return;
      finish(
        fail(
          "TIMEOUT",
          `command timed out after ${timeoutMs}ms (process did not exit after kill)`,
        ),
      );
    };

    const append = (chunk: Buffer, stream: "out" | "err"): void => {
      if (overflow) return;
      const remaining = MAX_CAPTURE_BYTES - captured;
      if (remaining <= 0) {
        overflow = true;
        killGroup();
        return;
      }
      const slice = chunk.subarray(0, remaining);
      captured += slice.length;
      if (stream === "out") stdout += slice.toString("utf8");
      else stderr += slice.toString("utf8");
      if (chunk.length > remaining) {
        overflow = true;
        killGroup();
      }
    };

    const onAbort = (): void => {
      killGroup();
      finish(fail("TIMEOUT", "command aborted"));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      // 宽限 2 秒等 close；超时仍未结束则强制返回，杜绝无限挂起
      forceTimer = setTimeout(forceFinishOnTimeout, 2_000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "out"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "err"));
    child.on("error", (error) => finish(fail("INTERNAL", error.message)));
    child.on("close", (code) => {
      const output = redactSecrets(
        [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n[stderr]\n"),
        secrets,
      );
      if (timedOut) {
        finish(fail("TIMEOUT", `command timed out after ${timeoutMs}ms`));
        return;
      }
      if (overflow) {
        finish(fail("TOO_LARGE", "command output exceeded 1MB"));
        return;
      }
      const exitCode = code ?? -1;
      const clipped = truncateUtf8(output || "(no output)", MAX_CONTENT_BYTES);
      if (exitCode === 0) {
        finish({ ok: true, content: clipped.text, truncated: clipped.truncated, meta: { exitCode } });
        return;
      }
      finish({
        ok: false,
        content: `exit ${exitCode}\n${clipped.text}`.trim(),
        truncated: clipped.truncated,
        error: { code: "EXIT_NONZERO", message: `exit code ${exitCode}`, retryable: false },
        meta: { exitCode },
      });
    });

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
