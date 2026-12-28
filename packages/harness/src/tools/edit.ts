import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalBoolean, requiredString, truncateUtf8 } from "./input.ts";
import { atomicWrite, PathFailure, resolveWorkspacePath } from "./paths.ts";
import { workspacePathParallelKey } from "./write.ts";
import { localWorkspaceFs, type WorkspaceFs } from "../remote/index.ts";

const MAX_EDIT_BYTES = 1024 * 1024;

export function createEditTool(
  options: { extraRoots?: string[]; fs?: WorkspaceFs } = {},
): Tool {
  const fs = options.fs ?? localWorkspaceFs;
  return {
    name: "edit",
    description: "Replace an exact string in a file inside the workspace. The old string must be unique unless replace_all is true.",
    risk: "write",
    idempotent: false,
    parallelSafe: true,
    parallelKey: workspacePathParallelKey,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const file = requiredString(input, "path");
        const oldString = requiredString(input, "old_string");
        const newString = requiredString(input, "new_string");
        if (!oldString) return fail("INVALID_ARGS", "old_string must not be empty");
        const replaceAll = optionalBoolean(input, "replace_all") ?? false;
        const target = await resolveWorkspacePath(ctx.workspace, file, {
          forWrite: true,
          extraRoots: options.extraRoots,
          fs,
        });

        const info = await fs.stat(target.absolute);
        if (info.size > MAX_EDIT_BYTES) {
          return fail("TOO_LARGE", `file too large: ${info.size} bytes`);
        }
        const content = await fs.readFile(target.absolute, "utf8");
        const count = content.split(oldString).length - 1;
        if (count === 0) {
          return fail("NOT_FOUND", "old_string not found");
        }
        if (count > 1 && !replaceAll) {
          return fail("AMBIGUOUS_MATCH", `old_string appears ${count} times; pass replace_all or provide more context`);
        }
        const updated = replaceAll
          ? content.split(oldString).join(newString)
          : content.replace(oldString, newString);
        await atomicWrite(target.absolute, updated, info.mode & 0o777, fs);
        const clipped = truncateUtf8(`replaced ${count} occurrence(s) in ${target.relative}`, 64 * 1024);
        return { ok: true, content: clipped.text, meta: { path: target.relative, count } };
      } catch (error) {
        return failure(error);
      }
    },
  };
}

function failure(error: unknown): ToolResult {
  if (error instanceof PathFailure) return fail(error.code, error.message);
  if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
  if (
    (error as NodeJS.ErrnoException).code === "ENOENT" ||
    (error instanceof Error && /ENOENT|no such file/i.test(error.message))
  ) return fail("NOT_FOUND", "file not found");
  return fail("INTERNAL", error instanceof Error ? error.message : String(error));
}
