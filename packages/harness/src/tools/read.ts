import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import { PathFailure, resolveWorkspacePath } from "./paths.ts";
import { localWorkspaceFs, type WorkspaceFs } from "../remote/index.ts";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CONTENT_BYTES = 64 * 1024;

export function createReadTool(
  options: { extraRoots?: string[]; fs?: WorkspaceFs } = {},
): Tool {
  const fs = options.fs ?? localWorkspaceFs;
  return {
    name: "read",
    description: "Read a UTF-8 file inside the workspace. Use offset/limit to page through large files.",
    risk: "read",
    idempotent: true,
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
      try {
        input = asObject(raw);
        const file = requiredString(input, "path");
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
        return {
          ok: true,
          content: clipped.text,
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

function failure(error: unknown): ToolResult {
  if (error instanceof PathFailure) return fail(error.code, error.message);
  if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
  return fail("INTERNAL", error instanceof Error ? error.message : String(error));
}
