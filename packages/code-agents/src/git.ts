import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { runAgentCommand, toLinuxPath, type AgentRuntimeEnv } from "./wsl-runtime.ts";

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** remote 下读取远端文件内容（只读）；失败返回 null */
async function readRemoteText(cwd: string, file: string, runtime: AgentRuntimeEnv): Promise<string | null> {
  const target = path.posix.join(cwd, file);
  const result = await runAgentCommand("cat", [target], { timeoutMs: 15_000, runtime });
  return result.code === 0 ? result.stdout : null;
}

async function execGit(
  cwd: string,
  args: string[],
  timeoutMs = 15_000,
  runtime?: AgentRuntimeEnv,
): Promise<ExecResult> {
  if (runtime?.environment === "wsl") {
    // Windows git 无法可靠处理 \\wsl$\ UNC 仓库（dubious ownership），必须走发行版内 git
    const result = await runAgentCommand("git", ["-C", toLinuxPath(cwd), ...args], {
      timeoutMs,
      runtime,
    });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
  if (runtime?.environment === "remote" && (runtime.remote || runtime.nodeExec)) {
    // 远端仓库用远端 git：cwd 是远端绝对路径，经节点执行器或 SSH exec 执行，不碰宿主 git。
    const result = await runAgentCommand("git", ["-C", cwd, ...args], { timeoutMs, runtime });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      // 走 PATH 里的 git，不做 shell 展开
      shell: false,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (buf) => {
      stdout += buf.toString();
    });
    child.stderr?.on("data", (buf) => {
      stderr += buf.toString();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

interface ExecBufferResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** 与 execGit 相同的本地 spawn 路径，但保留原始字节用于二进制/编码检测 */
async function execGitBuffer(
  cwd: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<ExecBufferResult> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (buf: Buffer) => {
      chunks.push(buf);
    });
    child.stderr?.on("data", (buf: Buffer) => {
      stderr += buf.toString();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: Buffer.concat(chunks), stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
  });
}

export interface RepoSnapshot {
  head?: string;
  status: Set<string>;
  /** 路径 → 大小:mtime，用于识别「原本就未跟踪的文件被改动」 */
  fingerprints: Record<string, string>;
}

export async function isGitRepo(cwd: string, runtime?: AgentRuntimeEnv): Promise<boolean> {
  const result = await execGit(cwd, ["rev-parse", "--is-inside-work-tree"], 15_000, runtime);
  return result.code === 0 && result.stdout.trim() === "true";
}

/**
 * 保证 workspace 由 git 管理。只 init，不自动提交——
 * 自动 add -A 会把工作区里可能存在的凭证一并纳入历史。
 */
export async function ensureGitRepo(cwd: string, runtime?: AgentRuntimeEnv): Promise<boolean> {
  if (await isGitRepo(cwd, runtime)) return true;
  const result = await execGit(cwd, ["init", "-q"], 15_000, runtime);
  return result.code === 0 && (await isGitRepo(cwd, runtime));
}

async function fingerprint(
  cwd: string,
  file: string,
  runtime?: AgentRuntimeEnv,
): Promise<string> {
  if (runtime?.environment === "remote" && (runtime.remote || runtime.nodeExec)) {
    // 远端文件在宿主 fs 不存在，用远端 stat 取「大小:修改时间」指纹。
    // GNU stat 用 %y（纳秒精度，避免同一秒同大小的改动漏检），BSD/macOS 退回 %m（秒）。
    // 目标路径用 shellQuote 嵌入，避免空格/引号破坏命令。
    const target = path.posix.join(cwd, file);
    const quoted = target.replace(/'/g, "'\\''");
    const script =
      `if stat -c '%s:%y' '${quoted}' 2>/dev/null; then :; ` +
      `else stat -f '%z:%m' '${quoted}' 2>/dev/null; fi`;
    const result = await runAgentCommand("sh", ["-c", script], {
      timeoutMs: 15_000,
      runtime,
    });
    const value = result.stdout.trim().split("\n")[0] ?? "";
    return result.code === 0 && value ? value : "missing";
  }
  try {
    const info = await stat(path.join(cwd, file));
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function parsePorcelain(text: string): Set<string> {
  const paths = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim();
    if (!raw) continue;
    const arrow = raw.indexOf(" -> ");
    paths.add(arrow >= 0 ? raw.slice(arrow + 4).trim() : raw);
  }
  return paths;
}

/** 任务前快照：HEAD + 未提交改动集合，用来把「本次产出」和「仓库原有脏文件」区分开 */
export async function snapshotRepo(
  cwd: string,
  runtime?: AgentRuntimeEnv,
): Promise<RepoSnapshot | null> {
  if (!(await isGitRepo(cwd, runtime))) return null;
  const [head, status] = await Promise.all([
    execGit(cwd, ["rev-parse", "HEAD"], 15_000, runtime),
    execGit(cwd, ["status", "--porcelain=v1"], 15_000, runtime),
  ]);
  const paths = status.code === 0 ? parsePorcelain(status.stdout) : new Set<string>();
  const fingerprints: Record<string, string> = {};
  await Promise.all(
    [...paths].map(async (file) => {
      fingerprints[file] = await fingerprint(cwd, file, runtime);
    }),
  );
  return {
    head: head.code === 0 ? head.stdout.trim() : undefined,
    status: paths,
    fingerprints,
  };
}

export interface RepoChanges {
  files: string[];
  stat: string;
}

/** 只统计快照之后新增或变化的路径，避免把任务前就存在的未提交改动算成本次结果 */
export async function collectChanges(
  cwd: string,
  before: RepoSnapshot | null,
  runtime?: AgentRuntimeEnv,
): Promise<RepoChanges | null> {
  const after = await snapshotRepo(cwd, runtime);
  if (!after) return null;
  const beforeFp = before?.fingerprints ?? {};
  const candidates = new Set([...after.status, ...Object.keys(beforeFp)]);
  const fpAfter = (file: string) => after.fingerprints[file] ?? "missing";
  const fpBefore = (file: string) => beforeFp[file] ?? "missing";
  // 包含「原本未跟踪但被改动」和「被删除」的文件，纯看路径集合会漏掉这两类。
  const files = [...candidates].filter((file) => fpAfter(file) !== fpBefore(file));

  if (files.length === 0) return { files: [], stat: "" };

  const stat = await execGit(cwd, ["diff", "--stat", "HEAD", "--", ...files], 15_000, runtime);
  const tracked = stat.code === 0 ? stat.stdout.trim() : "";
  if (tracked) return { files, stat: tracked };

  // 全是新建文件时 git diff --stat 是空的，用行数兜底，避免返回一个空统计
  const lines: string[] = [];
  for (const file of files) {
    const content =
      runtime?.environment === "remote" && (runtime.remote || runtime.nodeExec)
        ? await readRemoteText(cwd, file, runtime)
        : await readFile(path.join(cwd, file), "utf8").catch(() => null);
    if (content === null) continue; // 被删除的文件读不到，跳过
    const count = content.length === 0 ? 0 : content.split("\n").length - 1;
    lines.push(` ${file} | ${count} +`);
  }
  return { files, stat: lines.length > 0 ? `${files.length} file(s) changed\n${lines.join("\n")}` : "" };
}

/** 工作区 Git 状态：当前分支 + 未提交改动（含未跟踪文件） */
export interface GitStatusChange {
  path: string;
  mark: "M" | "A" | "D" | "R" | "?";
  added: number;
  removed: number;
}

export interface GitStatusResult {
  branch: string;
  changes: GitStatusChange[];
}

/** porcelain v1 的状态字：取 X/Y 中更「新增/删除」的一侧作为展示标记 */
function statusMark(xy: string): GitStatusChange["mark"] {
  const x = xy[0] ?? " ";
  const y = xy[1] ?? " ";
  if (x === "?" || y === "?") return "?";
  if (x === "R" || y === "R") return "R";
  if (x === "A" || y === "A") return "A";
  if (x === "D" || y === "D") return "D";
  return "M";
}

function parseNumstat(stdout: string): Map<string, { added: number; removed: number }> {
  const result = new Map<string, { added: number; removed: number }>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number(parts[0]);
    const removed = parts[1] === "-" ? 0 : Number(parts[1]);
    if (!Number.isFinite(added) || !Number.isFinite(removed)) continue;
    result.set(parts.slice(2).join("\t"), { added, removed });
  }
  return result;
}

/**
 * 读取工作区的实时 Git 状态，供工作面板展示。
 * 非 Git 仓库返回 null；全部数据只读，不触碰 index 或工作区文件。
 */
export async function gitStatus(
  cwd: string,
  runtime?: AgentRuntimeEnv,
): Promise<GitStatusResult | null> {
  if (!(await isGitRepo(cwd, runtime))) return null;
  const [branchResult, statusResult, numstatResult, stagedNumstatResult] = await Promise.all([
    execGit(cwd, ["branch", "--show-current"], 15_000, runtime),
    execGit(cwd, ["status", "--porcelain=v1", "--untracked-files=normal"], 15_000, runtime),
    execGit(cwd, ["diff", "--numstat", "--", "."], 15_000, runtime),
    execGit(cwd, ["diff", "--cached", "--numstat", "--", "."], 15_000, runtime),
  ]);

  const branch = branchResult.code === 0 && branchResult.stdout.trim()
    ? branchResult.stdout.trim()
    : "HEAD";

  const numstat = parseNumstat(numstatResult.stdout);
  for (const [file, counts] of parseNumstat(stagedNumstatResult.stdout)) {
    const prev = numstat.get(file) ?? { added: 0, removed: 0 };
    numstat.set(file, { added: prev.added + counts.added, removed: prev.removed + counts.removed });
  }

  const changes: GitStatusChange[] = [];
  const seen = new Set<string>();
  for (const line of statusResult.stdout.split("\n")) {
    if (!line.trim() || line.length < 4) continue;
    const xy = line.slice(0, 2);
    const raw = line.slice(3).trim();
    const arrow = raw.indexOf(" -> ");
    const file = arrow >= 0 ? raw.slice(arrow + 4).trim() : raw;
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const counts = numstat.get(file);
    changes.push({
      path: file,
      mark: statusMark(xy),
      added: counts?.added ?? 0,
      removed: counts?.removed ?? 0,
    });
  }
  return { branch, changes };
}

const MAX_DIFF_CHARS = 20000;
/** 结构化原文（original / modified）单侧字节上限；超限时省略两字段，仅保留 patch */
export const MAX_DIFF_SIDE_BYTES = 256 * 1024;

export interface GitDiffResult {
  patch: string;
  truncated: boolean;
  original?: string;
  modified?: string;
  binary?: boolean;
}

function isRemoteGitRuntime(runtime?: AgentRuntimeEnv): boolean {
  return runtime?.environment === "remote" && Boolean(runtime.remote || runtime.nodeExec);
}

type SideResult =
  | { status: "ok"; text: string }
  | { status: "missing" | "binary" | "oversize" | "error" };

function decodeSideBuffer(buf: Buffer): SideResult {
  if (buf.length > MAX_DIFF_SIDE_BYTES) return { status: "oversize" };
  if (buf.includes(0)) return { status: "binary" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return { status: "binary" };
  }
  if (text.includes("\u0000")) return { status: "binary" };
  return { status: "ok", text };
}

function decodeSideString(text: string): SideResult {
  if (Buffer.byteLength(text, "utf8") > MAX_DIFF_SIDE_BYTES) return { status: "oversize" };
  // 远端/SSH 输出已是字符串：NUL 或 UTF-8 解码替换符都视为二进制
  if (text.includes("\u0000") || text.includes("\uFFFD")) return { status: "binary" };
  return { status: "ok", text };
}

/** 远端文件字节数；失败返回 null。复用与 fingerprint 相同的 stat 兜底写法 */
async function remoteFileSize(
  cwd: string,
  file: string,
  runtime: AgentRuntimeEnv,
): Promise<number | null> {
  const target = path.posix.join(cwd, file);
  const quoted = target.replace(/'/g, "'\\''");
  const script =
    `if stat -c '%s' '${quoted}' 2>/dev/null; then :; ` +
    `else stat -f '%z' '${quoted}' 2>/dev/null; fi`;
  const result = await runAgentCommand("sh", ["-c", script], { timeoutMs: 15_000, runtime });
  if (result.code !== 0) return null;
  const match = /^\s*(\d+)/.exec(result.stdout);
  return match ? Number(match[1]) : null;
}

/** 读取 HEAD 版本文件内容：先查 blob 大小避免为超大文件分配内存 */
async function readHeadSide(
  cwd: string,
  file: string,
  runtime?: AgentRuntimeEnv,
): Promise<SideResult> {
  const spec = "HEAD:" + file;
  const sizeResult = await execGit(cwd, ["cat-file", "-s", spec], 15_000, runtime);
  if (sizeResult.code !== 0) return { status: "missing" };
  const size = Number(sizeResult.stdout.trim());
  if (Number.isFinite(size) && size > MAX_DIFF_SIDE_BYTES) return { status: "oversize" };
  const useBuffer =
    runtime?.environment !== "wsl" && !isRemoteGitRuntime(runtime);
  if (useBuffer) {
    const shown = await execGitBuffer(cwd, ["show", spec], 15_000);
    if (shown.code !== 0) return { status: "error" };
    return decodeSideBuffer(shown.stdout);
  }
  const shown = await execGit(cwd, ["show", spec], 15_000, runtime);
  if (shown.code !== 0) return { status: "error" };
  return decodeSideString(shown.stdout);
}

interface WorkingProbe {
  status: "ok" | "missing" | "binary" | "oversize" | "error";
  /** 供 patch 生成使用的 utf8 文本（超限且不需要文本时为 null） */
  text: string | null;
}

async function probeWorkingFile(
  cwd: string,
  file: string,
  runtime: AgentRuntimeEnv | undefined,
  allowLargeText: boolean,
): Promise<WorkingProbe> {
  if (isRemoteGitRuntime(runtime)) {
    const size = await remoteFileSize(cwd, file, runtime!);
    const oversizeBySize = size !== null && size > MAX_DIFF_SIDE_BYTES;
    if (oversizeBySize && !allowLargeText) {
      return { status: "oversize", text: null };
    }
    const text = await readRemoteText(cwd, file, runtime!);
    if (text === null) return { status: "missing", text: null };
    const binary = text.includes("\u0000") || text.includes("\uFFFD");
    const oversize = oversizeBySize || Buffer.byteLength(text, "utf8") > MAX_DIFF_SIDE_BYTES;
    if (binary) return { status: "binary", text };
    if (oversize) return { status: "oversize", text };
    return { status: "ok", text };
  }
  const target = path.join(cwd, file);
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error", text: null };
  }
  if (!info.isFile()) return { status: "error", text: null };
  const oversizeBySize = info.size > MAX_DIFF_SIDE_BYTES;
  if (oversizeBySize && !allowLargeText) {
    return { status: "oversize", text: null };
  }
  try {
    const buf = await readFile(target);
    const binary = buf.includes(0) || hasInvalidUtf8(buf);
    const text = buf.toString("utf8");
    if (binary) return { status: "binary", text };
    if (oversizeBySize || buf.length > MAX_DIFF_SIDE_BYTES) {
      return { status: "oversize", text };
    }
    return { status: "ok", text };
  } catch {
    return { status: "error", text: null };
  }
}

function hasInvalidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
}

/**
 * 单个文件的 diff：已跟踪文件用 git diff HEAD，未跟踪文件按新文件内容生成。
 * 只读，不修改 index 或工作区；返回给审阅面板展示。
 * 额外在安全且未超限时附带 original / modified 全文（二进制标记 binary）。
 */
export async function gitDiff(
  cwd: string,
  file: string,
  runtime?: AgentRuntimeEnv,
): Promise<GitDiffResult | null> {
  if (!(await isGitRepo(cwd, runtime))) return null;
  const tracked = await execGit(cwd, ["diff", "HEAD", "--", file], 15_000, runtime);
  let patch = tracked.code === 0 ? tracked.stdout : "";
  if (!patch.trim()) {
    // 未跟踪文件：git diff HEAD 为空，直接把内容作为新文件展示
    const content = isRemoteGitRuntime(runtime)
      ? await readRemoteText(cwd, file, runtime!)
      : await readFile(path.join(cwd, file), "utf8").catch(() => null);
    if (content === null) {
      patch = "";
    } else {
      const lines = content.split("\n");
      const body = lines.map((line) => "+" + line).join("\n");
      patch = `diff --git a/${file} b/${file}\nnew file\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${body}`;
    }
  }

  const binaryInPatch =
    /\bBinary files .* differ\b/.test(patch) || patch.includes("GIT binary patch");

  const [statusResult, indexResult, working, head] = await Promise.all([
    execGit(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--", file], 15_000, runtime),
    execGit(cwd, ["ls-files", "--error-unmatch", "--", file], 15_000, runtime),
    probeWorkingFile(cwd, file, runtime, false),
    readHeadSide(cwd, file, runtime),
  ]);

  const statusLines =
    statusResult.code === 0
      ? statusResult.stdout.split("\n").filter((line) => line.trim().length > 0)
      : [];
  const renamed = statusLines.some(
    (line) => line.length >= 3 && (line[0] === "R" || line[1] === "R" || line.slice(3).includes(" -> ")),
  );
  const inIndex = indexResult.code === 0;
  const headPresent = head.status === "ok" || head.status === "binary" || head.status === "oversize";
  const untracked = !inIndex && !headPresent;
  const deleted =
    statusLines.some((line) => line.length >= 3 && (line[0] === "D" || line[1] === "D")) ||
    (working.status === "missing" && (inIndex || headPresent));

  let binary = binaryInPatch || head.status === "binary" || working.status === "binary";
  let original: string | undefined;
  let modified: string | undefined;
  let sidesAvailable = !renamed && statusResult.code === 0;

  if (untracked) {
    if (working.status === "ok") {
      original = "";
      modified = working.text ?? "";
    } else {
      sidesAvailable = false;
    }
  } else if (sidesAvailable) {
    if (head.status === "ok") {
      original = head.text;
    } else if (head.status === "missing") {
      // 已暂存的新文件：HEAD 里不存在，视为空原文
      original = "";
    } else {
      sidesAvailable = false;
    }
    if (sidesAvailable) {
      if (deleted || working.status === "missing") {
        // 已跟踪文件被删除：修改后内容为空串
        modified = "";
      } else if (working.status === "ok") {
        modified = working.text ?? "";
      } else {
        sidesAvailable = false;
      }
    }
  }

  if (!sidesAvailable || original === undefined || modified === undefined) {
    original = undefined;
    modified = undefined;
  }

  const result: GitDiffResult =
    patch.length > MAX_DIFF_CHARS
      ? { patch: patch.slice(0, MAX_DIFF_CHARS) + "\n…（diff 已截断）", truncated: true }
      : { patch, truncated: false };
  if (binary) result.binary = true;
  if (original !== undefined && modified !== undefined) {
    result.original = original;
    result.modified = modified;
  }
  return result;
}
