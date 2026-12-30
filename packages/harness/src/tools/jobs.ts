import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, optionalNumber, requiredString } from "./input.ts";
import { redactSecrets } from "./redact.ts";
import { resolveWindowsBash, wslDistro, wslUncToLinux, type WorkspaceEnvironment } from "./wsl.ts";

/**
 * 通用后台命令任务（job_*）：
 * 长耗时命令可放到后台运行，输出与退出码落在工作区 `.hl/jobs/<jobId>/`，
 * 模型随后用 job_status / job_output / job_wait / job_stop 查看或终止，不必阻塞当前回合。
 * 支持本机（Git Bash）与 WSL 工作区；remote 工作区暂不支持后台进程。
 */

const JOBS_REL_DIR = path.join(".hl", "jobs");
const JOB_ID_RE = /^job-[a-z0-9-]{6,64}$/;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 300_000;
const JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;

const JOB_START_TOOL_NAME = "job_start";
const JOB_STATUS_TOOL_NAME = "job_status";
const JOB_OUTPUT_TOOL_NAME = "job_output";
const JOB_WAIT_TOOL_NAME = "job_wait";
const JOB_STOP_TOOL_NAME = "job_stop";
const JOB_LIST_TOOL_NAME = "job_list";

export {
  JOB_START_TOOL_NAME,
  JOB_STATUS_TOOL_NAME,
  JOB_OUTPUT_TOOL_NAME,
  JOB_WAIT_TOOL_NAME,
  JOB_STOP_TOOL_NAME,
  JOB_LIST_TOOL_NAME,
};

export interface JobToolsOptions {
  workspace: string;
  workspaceEnv?: WorkspaceEnvironment;
  wslDistro?: string;
  allowBash: boolean;
}

interface JobMeta {
  jobId: string;
  command: string;
  createdAt: number;
  environment: WorkspaceEnvironment;
  launcherPid?: number;
  pidFile: string;
}

interface JobState {
  jobId: string;
  status: "running" | "done" | "failed";
  exitCode?: number;
  stopped?: boolean;
  output: string;
  truncated: boolean;
  meta: JobMeta;
}

function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function validateJobId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!JOB_ID_RE.test(id)) {
    throw new Error(
      "invalid jobId：必须是 job_start 返回的 job-... 格式；delegate_task 的后台子任务不是 shell job，不能用 job_status/job_wait 查询",
    );
  }
  return id;
}

async function readTail(file: string, maxBytes = MAX_OUTPUT_BYTES): Promise<{ text: string; truncated: boolean }> {
  try {
    const buffer = await readFile(file);
    if (buffer.length <= maxBytes) return { text: buffer.toString("utf8"), truncated: false };
    return { text: buffer.subarray(buffer.length - maxBytes).toString("utf8"), truncated: true };
  } catch {
    return { text: "", truncated: false };
  }
}

async function readExitCode(jobDir: string): Promise<number | undefined> {
  try {
    const raw = (await readFile(path.join(jobDir, "exit.txt"), "utf8")).trim();
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 1;
  } catch {
    return undefined;
  }
}

async function readMeta(jobDir: string): Promise<JobMeta | undefined> {
  try {
    const raw = JSON.parse(await readFile(path.join(jobDir, "meta.json"), "utf8")) as Partial<JobMeta>;
    if (!raw || typeof raw.jobId !== "string") return undefined;
    return {
      jobId: raw.jobId,
      command: typeof raw.command === "string" ? raw.command : "",
      createdAt: typeof raw.createdAt === "number" ? raw.createdAt : Date.now(),
      environment:
        raw.environment === "wsl" || raw.environment === "remote" ? raw.environment : "windows",
      ...(typeof raw.launcherPid === "number" ? { launcherPid: raw.launcherPid } : {}),
      pidFile: typeof raw.pidFile === "string" ? raw.pidFile : "pid",
    };
  } catch {
    return undefined;
  }
}

async function readJobState(jobDir: string, jobId: string): Promise<JobState | undefined> {
  const meta = await readMeta(jobDir);
  if (!meta) return undefined;
  const exitCode = await readExitCode(jobDir);
  const stopped = await readFile(path.join(jobDir, "stopped.txt"), "utf8")
    .then(() => true)
    .catch(() => false);
  const tail = await readTail(path.join(jobDir, "output.log"));
  return {
    jobId,
    status: exitCode === undefined ? "running" : exitCode === 0 ? "done" : "failed",
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(stopped ? { stopped: true } : {}),
    output: redactSecrets(tail.text, []),
    truncated: tail.truncated,
    meta,
  };
}

function formatState(state: JobState, includeOutput = true): string {
  const lines = [
    `任务 ${state.jobId}：${state.status === "running" ? "运行中" : state.status === "done" ? "已完成" : "失败"}` +
      (state.exitCode !== undefined ? `（exit ${state.exitCode}）` : "") +
      (state.stopped ? "，已请求停止" : ""),
    `命令：${state.meta.command.replace(/\s+/g, " ").slice(0, 240)}`,
    `输出文件：.hl/jobs/${state.jobId}/output.log`,
  ];
  if (includeOutput) {
    if (state.output.trim()) {
      lines.push("输出（末尾片段）：", state.output.trim());
      if (state.truncated) lines.push("（输出过长，仅显示末尾部分）");
    } else if (state.status === "running") {
      lines.push("（暂无输出）");
    } else {
      lines.push("（无输出）");
    }
  }
  return lines.join("\n");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

async function pruneOldJobs(jobsRoot: string): Promise<void> {
  try {
    const entries = await readdir(jobsRoot, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !JOB_ID_RE.test(entry.name)) continue;
      const dir = path.join(jobsRoot, entry.name);
      try {
        const info = await stat(dir);
        if (now - info.mtimeMs > JOB_RETENTION_MS) {
          const state = await readJobState(dir, entry.name);
          if (state && state.status !== "running") await rm(dir, { recursive: true, force: true });
        }
      } catch {
        // 清理失败不影响新任务
      }
    }
  } catch {
    // 目录不存在时忽略
  }
}

export function createJobTools(options: JobToolsOptions): Tool[] {
  const environment = options.workspaceEnv ?? "windows";
  const jobsRoot = path.join(options.workspace, JOBS_REL_DIR);
  const distro = options.wslDistro ?? wslDistro();

  const jobDirOf = (jobId: string): string => path.join(jobsRoot, jobId);
  const remoteUnsupported = (): ToolResult =>
    fail(
      "BACKGROUND_UNSUPPORTED",
      "当前为 remote/节点工作区，暂不支持后台命令任务；请直接用 bash 同步执行或缩短命令耗时。",
    );
  const disabled = (): ToolResult =>
    fail("PERMISSION", "bash is disabled; remove --no-bash to enable background jobs");

  const startTool: Tool = {
    name: JOB_START_TOOL_NAME,
    description:
      "在后台启动一条 shell 命令（不阻塞当前回合）：立即返回 jobId，输出与退出码写入 .hl/jobs/<jobId>/。" +
      "适合长耗时构建/测试/扫描/等待类命令；启动后用 job_status / job_output / job_wait 查看进度，必要时 job_stop 终止。" +
      "只读/短命令仍直接用 bash；不要在后台任务里依赖交互输入或调用 exit。",
    risk: "destructive",
    idempotent: false,
    parallelSafe: false,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要后台执行的 shell 命令（非交互）" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      if (!options.allowBash) return disabled();
      if (environment === "remote") return remoteUnsupported();
      try {
        const input = asObject(raw);
        const command = requiredString(input, "command");
        if (!command.trim()) return fail("INVALID_ARGS", "command must not be empty");
        if (command.length > 20_000) return fail("INVALID_ARGS", "command is too long");
        const jobId = `job-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
        const jobDir = jobDirOf(jobId);
        await mkdir(jobDir, { recursive: true });
        await pruneOldJobs(jobsRoot);

        // 脚本内使用的路径：WSL 需要 Linux 路径；本机 Git Bash 用正斜杠路径即可
        const linuxCwd =
          environment === "wsl"
            ? options.workspace.startsWith("/")
              ? options.workspace
              : wslUncToLinux(options.workspace) ?? ""
            : options.workspace;
        if (environment === "wsl" && !linuxCwd.startsWith("/")) {
          return fail(
            "INVALID_WORKSPACE",
            `WSL 工作目录必须是 Linux 绝对路径或 \\\\wsl$\\ UNC 路径：${options.workspace}`,
          );
        }
        const shellRoot =
          environment === "wsl"
            ? path.posix.join(linuxCwd, ".hl", "jobs", jobId)
            : toForwardSlashes(jobDir);
        const shellCwd = environment === "wsl" ? linuxCwd : toForwardSlashes(options.workspace);
        const logPath = path.posix.join(shellRoot, "output.log");
        const exitPath = path.posix.join(shellRoot, "exit.txt");
        const pidPath = path.posix.join(shellRoot, "pid");
        const scriptPath = path.join(jobDir, "run.sh");
        const script = [
          "#!/usr/bin/env bash",
          "set +e",
          `exec >> ${shQuote(logPath)} 2>&1`,
          `cd ${shQuote(shellCwd)} || { printf '127\\n' > ${shQuote(exitPath + ".tmp")}; mv ${shQuote(exitPath + ".tmp")} ${shQuote(exitPath)}; exit 127; }`,
          `printf '%s\\n' "$$" > ${shQuote(pidPath)}`,
          // 放进子 shell：命令里的 exit/return 只结束子 shell，不会跳过退出码落盘
          "(",
          command,
          ")",
          "code=$?",
          `printf '%s\\n' "$code" > ${shQuote(exitPath + ".tmp")} && mv ${shQuote(exitPath + ".tmp")} ${shQuote(exitPath)}`,
          "",
        ].join("\n");
        await writeFile(scriptPath, script, "utf8");

        const meta: JobMeta = {
          jobId,
          command,
          createdAt: Date.now(),
          environment,
          pidFile: "pid",
        };

        if (environment === "wsl") {
          const linuxScript = path.posix.join(linuxCwd, ".hl", "jobs", jobId, "run.sh");
          const env: NodeJS.ProcessEnv = { ...process.env };
          for (const key of Object.keys(env)) {
            if (/(API_KEY|TOKEN|SECRET|PASSWORD|SSH_AUTH_SOCK)/i.test(key)) delete env[key];
          }
          const child = spawn(
            "wsl.exe",
            ["-d", distro, "--cd", linuxCwd, "--exec", "bash", "--noprofile", "--norc", linuxScript],
            { env, detached: true, stdio: "ignore", windowsHide: true },
          );
          if (!child.pid) return fail("JOB_START_FAILED", "无法启动 WSL 后台进程");
          meta.launcherPid = child.pid;
          child.unref();
        } else {
          const bashPath =
            process.platform === "win32" ? resolveWindowsBash() : process.env.SHELL || "bash";
          if (!bashPath) {
            return fail(
              "BASH_NOT_FOUND",
              "未找到 Git Bash。请安装 Git for Windows，或用 HL_BASH_PATH 指定 Git Bash 的 bash.exe。",
            );
          }
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: options.workspace,
            PWD: options.workspace,
          };
          for (const key of Object.keys(env)) {
            if (/(API_KEY|TOKEN|SECRET|PASSWORD|SSH_AUTH_SOCK)/i.test(key)) delete env[key];
          }
          const child = spawn(bashPath, ["--noprofile", "--norc", toForwardSlashes(scriptPath)], {
            cwd: options.workspace,
            env,
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          if (!child.pid) return fail("JOB_START_FAILED", "无法启动后台 bash 进程");
          meta.launcherPid = child.pid;
          child.unref();
        }
        await writeFile(path.join(jobDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
        ctx.log?.({
          event: "job.start",
          jobId,
          environment,
          commandChars: command.length,
        });
        return {
          ok: true,
          content:
            `已启动后台任务 ${jobId}。\n` +
            `输出文件：.hl/jobs/${jobId}/output.log\n` +
            "可用 job_status 查看状态、job_output 读输出、job_wait 等待完成（可带 timeout_ms）、job_stop 终止。",
          meta: { jobId, environment, logPath: `.hl/jobs/${jobId}/output.log` },
        };
      } catch (error) {
        return fail("JOB_START_FAILED", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const statusTool: Tool = {
    name: JOB_STATUS_TOOL_NAME,
    description:
      "查看由 job_start 启动的后台命令任务状态（运行中/已完成/失败、退出码、输出末尾片段）。" +
      "只能查询 job_start 返回的 job-... id；delegate_task 的后台子代理结果会自动返回，不能用本工具查询。",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string", description: "job_start 返回的 jobId" } },
      required: ["jobId"],
      additionalProperties: false,
    },
    async run(raw): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const jobId = validateJobId(input.jobId);
        if (environment === "remote") return remoteUnsupported();
        const state = await readJobState(jobDirOf(jobId), jobId);
        if (!state) return fail("NOT_FOUND", `后台任务不存在：${jobId}`);
        return { ok: true, content: formatState(state), meta: { jobId, status: state.status, ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}) } };
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const outputTool: Tool = {
    name: JOB_OUTPUT_TOOL_NAME,
    description: "读取后台任务当前输出（末尾片段，最多约 64KB）。",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "job_start 返回的 jobId" },
        max_chars: { type: "number", description: "最多返回字符数（默认 8000，最大 64000）" },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    async run(raw): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const jobId = validateJobId(input.jobId);
        if (environment === "remote") return remoteUnsupported();
        const requested = optionalNumber(input, "max_chars") ?? 8_000;
        const maxChars = Math.min(Math.max(Math.floor(requested), 200), 64_000);
        const jobDir = jobDirOf(jobId);
        const state = await readJobState(jobDir, jobId);
        if (!state) return fail("NOT_FOUND", `后台任务不存在：${jobId}`);
        const tail = await readTail(path.join(jobDir, "output.log"), maxChars * 4);
        let text = tail.text;
        if (text.length > maxChars) text = text.slice(text.length - maxChars);
        return {
          ok: true,
          content: text.trim() || (state.status === "running" ? "（暂无输出）" : "（无输出）"),
          truncated: tail.truncated || tail.text.length > maxChars,
          meta: { jobId, status: state.status, ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}) },
        };
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const waitTool: Tool = {
    name: JOB_WAIT_TOOL_NAME,
    description:
      "等待后台任务完成，最多等待 timeout_ms（默认 30000，最大 300000）；完成返回退出码和输出末尾片段，超时仍运行则返回当前进度。",
    risk: "read",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "job_start 返回的 jobId" },
        timeout_ms: { type: "number", description: "最长等待毫秒（默认 30000，最大 300000）" },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const jobId = validateJobId(input.jobId);
        if (environment === "remote") return remoteUnsupported();
        const requested = optionalNumber(input, "timeout_ms") ?? DEFAULT_WAIT_MS;
        const timeoutMs = Math.min(Math.max(Math.floor(requested), 100), MAX_WAIT_MS);
        const jobDir = jobDirOf(jobId);
        const meta = await readMeta(jobDir);
        if (!meta) return fail("NOT_FOUND", `后台任务不存在：${jobId}`);
        const started = Date.now();
        let state = await readJobState(jobDir, jobId);
        while (state?.status === "running" && Date.now() - started < timeoutMs) {
          if (ctx.signal.aborted) {
            return {
              ok: false,
              content: "等待被中止；任务仍在后台运行。",
              error: { code: "ABORTED", message: "wait aborted", retryable: true },
              meta: { jobId },
            };
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          state = await readJobState(jobDir, jobId);
        }
        if (!state) return fail("NOT_FOUND", `后台任务不存在：${jobId}`);
        const waited = formatDuration(Date.now() - started);
        const content =
          state.status === "running"
            ? `${formatState(state)}\n（已等待 ${waited}，任务仍在运行；可继续 job_wait 或稍后 job_status 查看。）`
            : formatState(state);
        return {
          ok: state.status !== "failed",
          ...(state.status === "failed"
            ? {
                error: {
                  code: `EXIT_${state.exitCode ?? 1}`,
                  message: `后台任务失败（exit ${state.exitCode ?? 1}）`,
                  retryable: false,
                },
              }
            : {}),
          content,
          meta: { jobId, status: state.status, ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}) },
        };
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const stopTool: Tool = {
    name: JOB_STOP_TOOL_NAME,
    description: "终止仍在运行的后台任务（尽力结束进程树）。",
    risk: "destructive",
    idempotent: false,
    parallelSafe: false,
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string", description: "job_start 返回的 jobId" } },
      required: ["jobId"],
      additionalProperties: false,
    },
    async run(raw): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const jobId = validateJobId(input.jobId);
        if (environment === "remote") return remoteUnsupported();
        const jobDir = jobDirOf(jobId);
        const meta = await readMeta(jobDir);
        if (!meta) return fail("NOT_FOUND", `后台任务不存在：${jobId}`);
        const state = await readJobState(jobDir, jobId);
        if (state && state.status !== "running") {
          return { ok: true, content: `任务 ${jobId} 已经结束（${state.status}）。`, meta: { jobId, status: state.status } };
        }
        await writeFile(path.join(jobDir, "stopped.txt"), new Date().toISOString(), "utf8");
        const pidRaw = await readFile(path.join(jobDir, meta.pidFile), "utf8").catch(() => "");
        const pid = Number.parseInt(pidRaw.trim(), 10);
        if (environment === "wsl") {
          if (Number.isFinite(pid) && pid > 0) {
            spawn("wsl.exe", ["-d", distro, "--exec", "kill", "-TERM", String(pid)], {
              stdio: "ignore",
              windowsHide: true,
            }).unref();
            setTimeout(() => {
              spawn("wsl.exe", ["-d", distro, "--exec", "kill", "-KILL", String(pid)], {
                stdio: "ignore",
                windowsHide: true,
              }).unref();
            }, 2000).unref?.();
          }
        } else if (meta.launcherPid) {
          if (process.platform === "win32") {
            spawn("taskkill", ["/pid", String(meta.launcherPid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            }).unref();
          } else {
            try {
              process.kill(-meta.launcherPid, "SIGTERM");
            } catch {
              try {
                process.kill(meta.launcherPid, "SIGTERM");
              } catch {
                // 进程可能已退出
              }
            }
          }
        }
        return {
          ok: true,
          content: `已请求停止后台任务 ${jobId}；可稍后用 job_status 确认。`,
          meta: { jobId, status: "stopping" },
        };
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
    },
  };

  const listTool: Tool = {
    name: JOB_LIST_TOOL_NAME,
    description: "列出最近的后台任务及状态。",
    risk: "read",
    idempotent: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(): Promise<ToolResult> {
      if (environment === "remote") return remoteUnsupported();
      try {
        const entries = await readdir(jobsRoot, { withFileTypes: true }).catch(() => []);
        const ids = entries
          .filter((entry) => entry.isDirectory() && JOB_ID_RE.test(entry.name))
          .map((entry) => entry.name)
          .slice(-30);
        if (ids.length === 0) return { ok: true, content: "暂无后台任务。" };
        const rows: string[] = [];
        for (const id of ids.sort()) {
          const state = await readJobState(jobDirOf(id), id);
          if (!state) continue;
          rows.push(
            `- ${id}：${state.status === "running" ? "运行中" : state.status === "done" ? "已完成" : "失败"}` +
              (state.exitCode !== undefined ? `（exit ${state.exitCode}）` : "") +
              ` · ${state.meta.command.replace(/\s+/g, " ").slice(0, 80)}`,
          );
        }
        return { ok: true, content: rows.join("\n") || "暂无后台任务。" };
      } catch (error) {
        return fail("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [startTool, statusTool, outputTool, waitTool, stopTool, listTool];
}
