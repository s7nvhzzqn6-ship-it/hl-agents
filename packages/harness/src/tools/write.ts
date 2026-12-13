import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, requiredString } from "./input.ts";
import { atomicWrite, PathFailure, resolveWorkspacePath } from "./paths.ts";
import { localWorkspaceFs, type WorkspaceFs } from "../remote/index.ts";

const MAX_WRITE_BYTES = 1024 * 1024;

export function createWriteTool(
  options: { extraRoots?: string[]; fs?: WorkspaceFs } = {},
): Tool {
  const fs = options.fs ?? localWorkspaceFs;
  return {
    name: "write",
    description: "Write a UTF-8 file inside the workspace. Creates parent directories and overwrites atomically.",
    risk: "write",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const file = requiredString(input, "path");
        const content = requiredString(input, "content");
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > MAX_WRITE_BYTES) {
          return fail("TOO_LARGE", `content too large: ${bytes} bytes`);
        }
        const target = await resolveWorkspacePath(ctx.workspace, file, {
          forWrite: true,
          extraRoots: options.extraRoots,
          fs,
        });
        let mode: number | undefined;
        try {
          const info = await fs.stat(target.absolute);
          if (info.isFile()) mode = info.mode & 0o777;
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
        await atomicWrite(target.absolute, content, mode, fs);
        return {
          ok: true,
          content: `wrote ${bytes} bytes to ${target.relative}`,
          meta: { path: target.relative, bytes },
        };
      } catch (error) {
        return failure(error);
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
