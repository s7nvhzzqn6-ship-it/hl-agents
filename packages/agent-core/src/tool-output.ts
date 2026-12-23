import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** 超长工具输出落盘目录（工作区相对路径）；模型可用 read/bash 继续查看完整内容。 */
export const TOOL_OUTPUT_DIR = ".hl/tool-output";
/** 与 OpenCode 对齐：单次工具结果默认上限 2,000 行 / 50KB，超出保留头尾并保存完整文本。 */
export const TOOL_OUTPUT_MAX_BYTES = 50 * 1024;
export const TOOL_OUTPUT_MAX_LINES = 2_000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const lastSweep = new Map<string, number>();

function hostWritableWorkspace(workspace: string): boolean {
  if (!workspace) return false;
  // Windows 宿主：本地盘符或 WSL UNC 路径可直接写；远端 POSIX 路径（/root/...）不要误写本机。
  return process.platform === "win32"
    ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(workspace)
    : path.isAbsolute(workspace);
}

function sweepOldOutputs(dir: string): void {
  const now = Date.now();
  const last = lastSweep.get(dir) ?? 0;
  if (now - last < SWEEP_INTERVAL_MS) return;
  lastSweep.set(dir, now);
  void readdir(dir)
    .then(async (names) => {
      for (const name of names) {
        const file = path.join(dir, name);
        try {
          const info = await stat(file);
          if (info.isFile() && now - info.mtimeMs > KEEP_MS) await unlink(file);
        } catch {
          // 并发清理/文件消失忽略
        }
      }
    })
    .catch(() => undefined);
}

/** 保存完整工具输出；失败（远端/只读工作区）时返回 undefined，不影响正常回显。 */
export async function saveToolOutput(
  workspace: string,
  callId: string,
  content: string,
): Promise<string | undefined> {
  if (!hostWritableWorkspace(workspace)) return undefined;
  try {
    const info = await stat(workspace);
    if (!info.isDirectory()) return undefined;
    const safeId =
      callId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || randomUUID();
    const dir = path.join(workspace, ".hl", "tool-output");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${safeId}.txt`);
    await writeFile(file, content, "utf8");
    sweepOldOutputs(dir);
    return `${TOOL_OUTPUT_DIR}/${safeId}.txt`;
  } catch {
    return undefined;
  }
}

function countLines(content: string): number {
  if (!content) return 0;
  let lines = 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) lines += 1;
  }
  return content.endsWith("\n") ? lines - 1 : lines;
}

export interface TruncateToolOutputOptions {
  workspace: string;
  callId: string;
  maxBytes?: number;
  maxLines?: number;
}

export interface TruncateToolOutputResult {
  text: string;
  truncated: boolean;
  outputPath?: string;
}

/**
 * 截断超长工具输出：保留头尾关键内容，完整文本写入 `.hl/tool-output/<callId>.txt`，
 * 并在回显里给出相对路径，避免旧实现「砍掉看不到了」或「整段旧回显被压成几十字」。
 */
export async function truncateToolOutput(
  content: string,
  options: TruncateToolOutputOptions,
): Promise<TruncateToolOutputResult> {
  const maxBytes = Math.max(1_000, Math.floor(options.maxBytes ?? TOOL_OUTPUT_MAX_BYTES));
  const maxLines = Math.max(20, Math.floor(options.maxLines ?? TOOL_OUTPUT_MAX_LINES));
  const bytes = Buffer.from(content, "utf8");
  const lines = countLines(content);
  if (bytes.length <= maxBytes && lines <= maxLines) {
    return { text: content, truncated: false };
  }
  const outputPath = await saveToolOutput(options.workspace, options.callId, content);
  const headBudget = Math.floor(maxBytes * 0.58);
  const tailBudget = maxBytes - headBudget;
  let head: string;
  let tail: string;
  if (lines > maxLines) {
    const allLines = content.split("\n");
    const half = Math.max(1, Math.floor(maxLines / 2));
    head = allLines.slice(0, half).join("\n");
    tail = allLines.slice(-half).join("\n");
    const headBuf = Buffer.from(head, "utf8");
    if (headBuf.length > headBudget) {
      head = headBuf.subarray(0, headBudget).toString("utf8");
    }
    const tailBuf = Buffer.from(tail, "utf8");
    if (tailBuf.length > tailBudget) {
      tail = tailBuf.subarray(tailBuf.length - tailBudget).toString("utf8");
    }
  } else {
    head = bytes.subarray(0, headBudget).toString("utf8");
    tail = bytes.subarray(bytes.length - tailBudget).toString("utf8");
  }
  const note = outputPath
    ? `[output truncated (${lines} lines / ${bytes.length} bytes); kept start and end; full output saved to ${outputPath}]`
    : `[output truncated (${lines} lines / ${bytes.length} bytes); kept start and end; full output could not be saved]`;
  return {
    text: `${head}\n\n${note}\n\n${tail}`,
    truncated: true,
    ...(outputPath ? { outputPath } : {}),
  };
}
