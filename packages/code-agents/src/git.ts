import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { runAgentCommand, toLinuxPath, type AgentRuntimeEnv } from "./wsl-runtime.ts";

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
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

async function fingerprint(cwd: string, file: string): Promise<string> {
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
      fingerprints[file] = await fingerprint(cwd, file);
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
    try {
      const content = await readFile(path.join(cwd, file), "utf8");
      const count = content.length === 0 ? 0 : content.split("\n").length - 1;
      lines.push(` ${file} | ${count} +`);
    } catch {
      // 被删除的文件读不到，跳过
    }
  }
  return { files, stat: lines.length > 0 ? `${files.length} file(s) changed\n${lines.join("\n")}` : "" };
}
