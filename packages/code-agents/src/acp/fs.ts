import { readFile } from "node:fs/promises";
import { atomicWrite, resolveWorkspacePath } from "@hl/harness";

export interface WorkspaceFs {
  readTextFile(params: Record<string, unknown>): Promise<{ content: string }>;
  writeTextFile(params: Record<string, unknown>): Promise<Record<string, never>>;
}

export interface WorkspaceFsOptions {
  /** 只读档：所有写入在宿主侧直接拒绝，不依赖 agent 自己的 mode */
  readOnly?: boolean;
}

/**
 * 把 ACP 的 fs 回调落到 workspace 里。
 *
 * 这是执行手唯一会被我们拦住的写入通道：走代理的 provider（如 codebuddy）
 * 无论它想写哪里，都必须经过 resolveWorkspacePath。不走代理的 provider
 * 则完全绕开这里，只能靠它自己的 sandbox —— 所以 adapters 里要用 routesFs 标出来。
 */
export function createWorkspaceFs(
  workspace: string,
  options: WorkspaceFsOptions = {},
): WorkspaceFs {
  return {
    async readTextFile(params) {
      const target = typeof params.path === "string" ? params.path : "";
      if (!target) throw new Error("fs/read_text_file: missing path");
      const { absolute } = await resolveWorkspacePath(workspace, target);
      let content = await readFile(absolute, "utf8");
      const line = typeof params.line === "number" ? params.line : undefined;
      const limit = typeof params.limit === "number" ? params.limit : undefined;
      if (line !== undefined || limit !== undefined) {
        const lines = content.split("\n");
        const start = line && line > 0 ? line - 1 : 0;
        const end = limit && limit > 0 ? start + limit : lines.length;
        content = lines.slice(start, end).join("\n");
      }
      return { content };
    },

    async writeTextFile(params) {
      if (options.readOnly) {
        throw new Error("workspace is mounted read-only: write rejected by host");
      }
      const target = typeof params.path === "string" ? params.path : "";
      if (!target) throw new Error("fs/write_text_file: missing path");
      const content = typeof params.content === "string" ? params.content : "";
      const { absolute } = await resolveWorkspacePath(workspace, target, { forWrite: true });
      await atomicWrite(absolute, content, 0o644);
      return {};
    },
  };
}
