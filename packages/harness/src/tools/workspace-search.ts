import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import { PathFailure, resolveWorkspacePath } from "./paths.ts";
import { localWorkspaceFs, type WorkspaceFs } from "../remote/index.ts";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "release", "coverage", ".next"]);
const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".jsonl", ".md", ".txt",
  ".log", ".yaml", ".yml", ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp",
  ".css", ".scss", ".html", ".htm", ".xml", ".sql", ".sh", ".toml", ".ini", ".env",
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 2000;
const MAX_MATCHES = 40;
const MAX_CONTENT_BYTES = 32 * 1024;

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\?/g, ".")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp("^" + escaped + "$");
}

async function collectFiles(
  fs: WorkspaceFs,
  root: string,
  relative: string,
  matcher: RegExp | null,
  files: string[],
): Promise<void> {
  if (files.length >= MAX_SCAN_FILES) return;
  const absolute = fs.path.join(root, relative);
  let entries;
  try {
    entries = await fs.readdir(absolute, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (files.length >= MAX_SCAN_FILES) return;
    const rel = relative ? relative + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      await collectFiles(fs, root, rel, matcher, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!TEXT_EXT.has(fs.path.extname(entry.name).toLowerCase())) continue;
    if (matcher && !matcher.test(rel.replace(/\\/g, "/"))) continue;
    files.push(rel);
  }
}

/** 工作区全文检索：让 Agent 能在大项目里先定位文件，再精确 read */
export function createWorkspaceSearchTool(
  options: { extraRoots?: string[]; fs?: WorkspaceFs } = {},
): Tool {
  const fs = options.fs ?? localWorkspaceFs;
  return {
    name: "workspace_search",
    description:
      "Search text inside workspace files by keyword. Returns path:line matches. " +
      "Use it to locate files in a large project before reading them.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Case-insensitive keyword" },
        path: { type: "string", description: "Subdirectory to search (default: workspace root)" },
        glob: { type: "string", description: "Optional glob such as src/**/*.ts" },
        limit: { type: "number", description: "Maximum matches (1..40), default 20" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      let query: string;
      let subPath: string;
      let glob: string | undefined;
      let limit: number;
      try {
        const input = asObject(raw);
        query = requiredString(input, "query").trim();
        if (!query) throw new InputError("query must not be empty");
        subPath = input.path === undefined ? "." : requiredString(input, "path");
        glob = input.glob === undefined ? undefined : requiredString(input, "glob");
        const requested = optionalNumber(input, "limit");
        limit = Math.max(1, Math.min(Math.trunc(requested ?? 20), MAX_MATCHES));
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }

      try {
        const target = await resolveWorkspacePath(ctx.workspace, subPath, {
          extraRoots: options.extraRoots,
          fs,
        });
        const info = await fs.stat(target.absolute).catch(() => null);
        if (!info) return { ok: true, content: "目录不存在或不可读。", meta: { count: 0 } };
        const root = info.isDirectory() ? target.absolute : fs.path.dirname(target.absolute);
        const base = info.isDirectory() ? "" : fs.path.basename(target.absolute);
        const matcher = glob ? globToRegExp(glob) : null;
        const files: string[] = [];
        if (info.isFile()) files.push(base);
        else await collectFiles(fs, root, "", matcher, files);

        const needle = query.toLowerCase();
        const lines: string[] = [];
        let scanned = 0;
        for (const rel of files) {
          if (lines.length >= limit) break;
          const file = fs.path.join(root, rel);
          const size = await fs.stat(file).catch(() => null);
          if (!size || size.size > MAX_FILE_BYTES) continue;
          scanned += size.size;
          if (scanned > 20 * 1024 * 1024) break;
          const text = await fs.readFile(file, "utf8").catch(() => "");
          const rows = text.split(/\r?\n/);
          for (let i = 0; i < rows.length; i += 1) {
            if (!rows[i]!.toLowerCase().includes(needle)) continue;
            lines.push(`${rel}:${i + 1}: ${rows[i]!.trim().slice(0, 240)}`);
            if (lines.length >= limit) break;
          }
        }
        if (lines.length === 0) {
          return {
            ok: true,
            content: `在 ${files.length} 个文件中没有找到「${query}」。`,
            meta: { count: 0, files: files.length },
          };
        }
        const trimmed = truncateUtf8(lines.join("\n"), MAX_CONTENT_BYTES);
        return {
          ok: true,
          content: trimmed.text,
          truncated: trimmed.truncated,
          meta: { count: lines.length, files: files.length },
        };
      } catch (error) {
        if (error instanceof PathFailure || error instanceof InputError) {
          return fail(
            error instanceof PathFailure ? error.code : "INVALID_ARGS",
            error.message,
          );
        }
        return fail(
          "WORKSPACE_SEARCH_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
