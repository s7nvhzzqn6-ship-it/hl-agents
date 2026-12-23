import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { localWorkspaceFs } from "../remote/local.ts";
import type { WorkspaceFs } from "../remote/types.ts";
import { resolveWorkspacePath } from "./paths.ts";
import { InputError, asObject, fail } from "./input.ts";

const MAX_SCRIPTS = 40;
const MAX_ARGS = 32;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 240_000;

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function extractDescription(raw: string): string {
  const lines = raw.split(/\r?\n/).slice(0, 14);
  const comments: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (comments.length > 0) break;
      continue;
    }
    if (trimmed.startsWith("#!")) continue;
    if (!trimmed.startsWith("#")) {
      if (comments.length > 0) break;
      continue;
    }
    const body = trimmed.replace(/^#+\s?/, "").trim();
    if (!body) continue;
    comments.push(body);
    if (comments.length >= 3) break;
  }
  if (comments.length === 0) return "";
  const usage = comments.find((line) => /^(用法|usage)\s*[:：]/i.test(line));
  const main = comments.find((line) => !/^(用法|usage)\s*[:：]/i.test(line)) ?? comments[0]!;
  const text = (main + (usage && usage !== main ? `（${usage}）` : "")).replace(/\s+/g, " ").trim();
  return text.length > 160 ? text.slice(0, 159) + "…" : text;
}

function scriptInterpreter(
  name: string,
  environment: "windows" | "wsl" | "remote",
): string | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "bash";
  if (lower.endsWith(".py")) return environment === "windows" ? "python" : "python3";
  if (lower.endsWith(".mjs") || lower.endsWith(".cjs") || lower.endsWith(".js")) return "node";
  if (lower.endsWith(".ps1")) return "powershell -NoProfile -File";
  return null;
}

async function listScripts(
  fs: WorkspaceFs,
  workspace: string,
): Promise<Array<{ name: string; description: string }>> {
  const dir = fs.path.join(workspace, "scripts");
  let entries: Array<{ name: string; isFile(): boolean }>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const output: Array<{ name: string; description: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (output.length >= MAX_SCRIPTS) break;
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    let description = "";
    try {
      const raw = await fs.readFile(fs.path.join(dir, entry.name), "utf8");
      description = extractDescription(raw);
    } catch {
      // 读不到说明的脚本仍然列入，只显示文件名
    }
    output.push({ name: entry.name, description });
  }
  return output;
}

function formatScriptList(scripts: Array<{ name: string; description: string }>): string {
  if (scripts.length === 0) {
    return "工作区 scripts/ 下还没有封装脚本。稳定重复的流程可以写成 scripts/<名字>.sh（开头加一行 `# 用途：...`），下次直接通过 run_script 复用。";
  }
  return (
    "工作区 scripts/ 下可用的封装脚本：\n" +
    scripts
      .map(
        (script) =>
          `- ${script.name}${script.description ? "：" + script.description : ""}`,
      )
      .join("\n") +
    '\n用法：run_script({ name: "文件名", args: ["参数1", "参数2"], timeoutMs: 可选 })，参数会自动做 shell 转义；不需要自己拼 bash 命令。'
  );
}

export interface RunScriptToolOptions {
  workspace: string;
  environment: "windows" | "wsl" | "remote";
  fs?: WorkspaceFs;
  extraRoots?: string[];
  runBash: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

/**
 * 工作区脚本运行器：把 scripts/ 下沉淀的项目脚本变成可直接调用的高频操作，
 * 列表自动带开头注释里的用途说明，参数由宿主转义后走统一 bash 执行通道。
 */
export function createRunScriptTool(options: RunScriptToolOptions): Tool {
  const fs = options.fs ?? localWorkspaceFs;
  return {
    name: "run_script",
    description:
      "执行或列出工作区 scripts/ 下已封装的可复用操作脚本。高频/重复任务优先用它（不传 name 列出可用脚本；传 name 直接执行并自动转义参数），不要现场拼长命令、不要重复写脚本；新的稳定流程把它沉淀成 scripts/*.sh 并在开头用注释写明用途。",
    risk: "destructive",
    idempotent: false,
    parallelSafe: false,
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "scripts/ 下的脚本文件名（如 run_005.sh）；省略则列出全部可用脚本及用途",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "传给脚本的位置参数，按顺序传入，无需自己拼 shell 引号",
        },
        cwd: {
          type: "string",
          description: "相对工作区的运行目录，默认为工作区根目录",
        },
        timeoutMs: {
          type: "number",
          description: "超时毫秒（默认 240000，最大 300000）",
        },
      },
      additionalProperties: false,
    },
    async run(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const requested = typeof input.name === "string" ? input.name.trim() : "";
        if (!requested) {
          const scripts = await listScripts(fs, options.workspace);
          return { ok: true, content: formatScriptList(scripts) };
        }
        const normalized = requested
          .replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .replace(/^scripts\//, "");
        if (
          !normalized ||
          normalized.startsWith("/") ||
          normalized.includes("..") ||
          !/^[A-Za-z0-9._/-]+$/.test(normalized)
        ) {
          return fail("INVALID_ARGS", "name 必须是 scripts/ 下的相对文件名，不能包含 .. 或绝对路径");
        }
        const relative = "scripts/" + normalized;
        let resolved: { absolute: string; relative: string };
        try {
          resolved = await resolveWorkspacePath(options.workspace, relative, {
            fs,
            extraRoots: options.extraRoots,
          });
        } catch (error) {
          const code =
            error && typeof error === "object" && "code" in error
              ? String((error as { code?: unknown }).code ?? "PATH_INVALID")
              : "PATH_INVALID";
          return fail(code, error instanceof Error ? error.message : String(error));
        }
        let info;
        try {
          info = await fs.stat(resolved.absolute);
        } catch {
          const scripts = await listScripts(fs, options.workspace);
          return fail(
            "NOT_FOUND",
            `脚本不存在：${relative}。可用脚本：` +
              (scripts.map((script) => script.name).join("、") || "（无）"),
          );
        }
        if (!info.isFile()) {
          return fail("INVALID_ARGS", `${relative} 不是文件`);
        }
        const interpreter = scriptInterpreter(normalized, options.environment);
        if (!interpreter) {
          return fail(
            "UNSUPPORTED_SCRIPT",
            "仅支持 .sh/.bash/.py/.js/.mjs/.cjs/.ps1 脚本；把脚本保存为其中一种扩展名即可被 run_script 识别",
          );
        }
        if (input.args !== undefined && !Array.isArray(input.args)) {
          return fail("INVALID_ARGS", "args 必须是字符串数组");
        }
        const args = (Array.isArray(input.args) ? input.args : [])
          .slice(0, MAX_ARGS)
          .map((value) => String(value));
        let cwdPrefix = "";
        const cwdInput = typeof input.cwd === "string" ? input.cwd.trim() : "";
        if (cwdInput) {
          try {
            const cwdResolved = await resolveWorkspacePath(options.workspace, cwdInput, { fs });
            const relCwd = (cwdResolved.relative || ".").replace(/\\/g, "/");
            cwdPrefix = `cd ${shellQuote(relCwd)} && `;
          } catch (error) {
            return fail(
              "INVALID_ARGS",
              `cwd 无效：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const timeoutMs = Math.min(
          MAX_TIMEOUT_MS,
          Math.max(
            1_000,
            Number.isFinite(input.timeoutMs) ? Math.floor(Number(input.timeoutMs)) : DEFAULT_TIMEOUT_MS,
          ),
        );
        const command =
          cwdPrefix +
          `${interpreter} ${shellQuote(relative)}` +
          (args.length > 0 ? " " + args.map(shellQuote).join(" ") : "");
        const started = Date.now();
        const result = await options.runBash(
          { command, timeout_ms: timeoutMs },
          ctx,
        );
        return {
          ...result,
          meta: {
            ...(result.meta ?? {}),
            script: relative,
            elapsedMs: Date.now() - started,
          },
        };
      } catch (error) {
        if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
        return fail("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
