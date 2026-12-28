import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import { PathFailure, resolveWorkspacePath } from "./paths.ts";
import { workspacePathParallelKey } from "./write.ts";
import { localWorkspaceFs, type WorkspaceFs } from "../remote/index.ts";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
// 由运行时统一截断到 50KB 并保存完整内容，避免 read 自己丢尾部。
const MAX_CONTENT_BYTES = 1024 * 1024;

export function createReadTool(
  options: {
    extraRoots?: string[];
    fs?: WorkspaceFs;
    /** 读取子目录文件时按目录层级发现嵌套 AGENTS.md / CLAUDE.md（默认开启） */
    nestedInstructions?: boolean;
    maxInstructionChars?: number;
    /** 解析只读上下文引用：obj:<hash> 完整对象、ctx:<eventId> 原始消息 */
    resolveRef?: (ref: string) => Promise<string | null>;
  } = {},
): Tool {
  const fs = options.fs ?? localWorkspaceFs;
  // 同一 runtime 内按目录去重，避免每次 read 都重复注入同一份指令
  const loadedInstructionFiles = new Set<string>();
  return {
    name: "read",
    description: "Read a UTF-8 file inside the workspace. Use offset/limit to page through large files.",
    risk: "read",
    idempotent: true,
    parallelKey: workspacePathParallelKey,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace" },
        offset: { type: "number", description: "1-based starting line" },
        limit: { type: "number", description: "Maximum number of lines" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      let input: ReturnType<typeof asObject>;
      let target: { absolute: string; relative: string };
      let file = "";
      try {
        input = asObject(raw);
        file = requiredString(input, "path");
        if (/^(?:obj:|ctx:)/.test(file) && options.resolveRef) {
          // 只读上下文引用：不暴露宿主真实路径，按引用读回归档对象/原始事件
          const resolved = await options.resolveRef(file).catch(() => null);
          if (resolved === null) return fail("NOT_FOUND", `context reference not found: ${file}`);
          const offset = Math.max(1, Math.floor(optionalNumber(input, "offset") ?? 1));
          const limit = Math.max(1, Math.floor(optionalNumber(input, "limit") ?? 200));
          const lines = resolved.split("\n");
          const selected = lines.slice(offset - 1, offset - 1 + limit).join("\n");
          // 单次引用读取上限：避免一次又把窗口灌满
          const clipped = truncateUtf8(selected, 24 * 1024);
          return {
            ok: true,
            content: clipped.text,
            truncated: clipped.truncated || offset - 1 + limit < lines.length,
            meta: {
              path: file,
              ref: true,
              totalLines: lines.length,
              offset,
              limit,
              ...(offset - 1 + limit < lines.length
                ? { hint: `还有更多内容：使用 offset=${offset + limit} 继续读取` }
                : {}),
            },
          };
        }
        target = await resolveWorkspacePath(ctx.workspace, file, {
          extraRoots: options.extraRoots,
          fs,
        });
      } catch (error) {
        return failure(error);
      }

      try {
        const info = await fs.stat(target.absolute);
        if (!info.isFile()) return fail("INVALID_ARGS", `not a file: ${target.relative}`);
        if (info.size > MAX_FILE_BYTES) {
          return fail("TOO_LARGE", `file too large: ${info.size} bytes`);
        }
        const content = await fs.readFile(target.absolute, "utf8");
        const lines = content.split("\n");
        const offset = Math.max(1, Math.floor(optionalNumber(input, "offset") ?? 1));
        const limit = Math.max(1, Math.floor(optionalNumber(input, "limit") ?? 2000));
        const selected = lines.slice(offset - 1, offset - 1 + limit).join("\n");
        const clipped = truncateUtf8(selected, MAX_CONTENT_BYTES);
        let nested = "";
        if (options.nestedInstructions !== false) {
          nested = await loadNestedInstructions(
            ctx.workspace,
            target.relative,
            fs,
            loadedInstructionFiles,
            options.maxInstructionChars ?? 6_000,
          );
        }
        return {
          ok: true,
          content: clipped.text + nested,
          truncated: clipped.truncated,
          meta: {
            path: target.relative,
            totalLines: lines.length,
            offset,
            limit,
          },
        };
      } catch (error) {
        if (isNotFound(error)) {
          return fail("NOT_FOUND", `file not found: ${target.relative}`);
        }
        return fail("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    ((error as NodeJS.ErrnoException).code === "ENOENT" || /ENOENT|no such file/i.test(error.message))
  );
}

/**
 * 从目标文件所在目录向上发现嵌套 AGENTS.md / CLAUDE.md（不含工作区根目录：
 * 根目录指令由宿主注入 system prompt）。每个目录优先 AGENTS.md，其次 CLAUDE.md。
 */
async function loadNestedInstructions(
  workspace: string,
  relativeFile: string,
  fs: WorkspaceFs,
  loaded: Set<string>,
  maxChars: number,
): Promise<string> {
  const segments = relativeFile.split("/").slice(0, -1).filter(Boolean);
  if (segments.length === 0) return "";
  const workspaceAbs = fs.path.resolve(workspace);
  const chunks: string[] = [];
  let used = 0;
  // 从最近目录向上找，最多保留 maxChars 字符
  for (let length = segments.length; length >= 1; length -= 1) {
    if (used >= maxChars) break;
    const dirRel = segments.slice(0, length).join("/");
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const relPath = dirRel + "/" + name;
      if (loaded.has(relPath)) continue;
      const absolute = fs.path.resolve(workspaceAbs, relPath);
      const inside = fs.path.relative(workspaceAbs, absolute);
      if (inside.startsWith("..") || fs.path.isAbsolute(inside)) continue;
      try {
        const info = await fs.stat(absolute);
        if (!info.isFile()) continue;
        const raw = await fs.readFile(absolute, "utf8");
        if (!raw.trim()) continue;
        loaded.add(relPath);
        const clipped = truncateUtf8(raw.trim(), Math.max(500, maxChars - used));
        chunks.push(`Instructions from: ${relPath}\n${clipped.text}`);
        used += clipped.text.length;
        break;
      } catch {
        // 该目录没有指令文件，继续向上
      }
    }
  }
  if (chunks.length === 0) return "";
  return "\n\n<system-reminder>\n" + chunks.join("\n\n") + "\n</system-reminder>";
}

function failure(error: unknown): ToolResult {
  if (error instanceof PathFailure) return fail(error.code, error.message);
  if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
  return fail("INTERNAL", error instanceof Error ? error.message : String(error));
}
