import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { asObject, fail, truncateUtf8 } from "./input.ts";

export const PARALLEL_TOOL_NAME = "parallel";
const MAX_CALLS = 8;
const PER_CALL_CHARS = 12_000;
const TOTAL_CHARS = 48_000;

/**
 * PTC 风格的并行工具调用：模型一次提交多个彼此独立的 { tool, arguments } 子调用，
 * 实际上仍然走宿主 runtime 的统一执行入口（同样的权限审批、日志、结果裁剪），
 * 只是把多个子调用并发跑而不是一个一个等。
 */
export function createParallelTool(options: {
  runTool: (
    name: string,
    input: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<ToolResult>;
}): Tool {
  return {
    name: PARALLEL_TOOL_NAME,
    risk: "read",
    idempotent: false,
    parallelSafe: false,
    description:
      "批量/并行工具调用：一次提交多个彼此独立的工具调用，运行时并发执行并汇总结果。" +
      "检索资料、对比多个来源、抓取多个页面、读取/写入多个文件时优先用本工具：把本轮所有独立操作一次性提交" +
      "（例如一次提交 4 个 bash 查询不同主题），不要分成多轮逐个调用；有依赖关系的步骤不要放进来，子调用不能再是 parallel，最多 8 个。" +
      "如果模型可以在同一条消息里直接发多个 tool_call，也可以直接发，运行时会同样并发执行。" +
      "每次模型请求尽量一次完成多步；若准备只调用一个工具但还有多个独立操作，请直接在同一条消息发多个 tool_calls 或一次 parallel，减少请求轮数。",
    inputSchema: {
      type: "object",
      properties: {
        calls: {
          type: "array",
          description: "互不依赖的子调用列表（最多 8 个）；检索/抓取类任务请一次提交同一批的全部查询",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "子调用使用的工具名，例如 bash / read / http_request / browser" },
              arguments: {
                type: "object",
                description: "传给该工具的参数对象，与直接调用该工具时的参数一致",
              },
            },
            required: ["tool", "arguments"],
            additionalProperties: false,
          },
        },
      },
      required: ["calls"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const list = input.calls;
        if (!Array.isArray(list) || list.length === 0) {
          return fail("INVALID_ARGS", "calls must be a non-empty array");
        }
        if (list.length > MAX_CALLS) {
          return fail("INVALID_ARGS", `at most ${MAX_CALLS} calls can run in parallel`);
        }
        const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
        for (const entry of list) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return fail("INVALID_ARGS", "each call must be an object with tool and arguments");
          }
          const item = entry as Record<string, unknown>;
          const tool = typeof item.tool === "string" ? item.tool.trim() : "";
          if (!tool) return fail("INVALID_ARGS", "call.tool must be a non-empty string");
          if (tool === PARALLEL_TOOL_NAME) {
            return fail("INVALID_ARGS", "parallel calls cannot be nested");
          }
          let args: Record<string, unknown> = {};
          if (item.arguments !== undefined) {
            if (!item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments)) {
              return fail("INVALID_ARGS", "call.arguments must be an object");
            }
            args = item.arguments as Record<string, unknown>;
          }
          calls.push({ tool, args });
        }

        const results = await Promise.all(
          calls.map(async (call) => {
            try {
              const result = await options.runTool(call.tool, call.args, ctx);
              return { call, result };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return {
                call,
                result: {
                  ok: false,
                  content: message,
                  error: { code: "INTERNAL", message: "tool failed", retryable: false },
                } satisfies ToolResult,
              };
            }
          }),
        );

        const blocks: string[] = [];
        const images: NonNullable<ToolResult["images"]> = [];
        let anyTruncated = false;
        let okCount = 0;
        for (let index = 0; index < results.length; index += 1) {
          const { call, result } = results[index];
          if (result.ok) okCount += 1;
          const clipped = truncateUtf8(result.content || "(empty)", PER_CALL_CHARS);
          if (clipped.truncated) anyTruncated = true;
          const header = `## [${index + 1}] ${call.tool} — ${result.ok ? "ok" : "error"}${
            result.error?.code ? ` (${result.error.code})` : ""
          }`;
          blocks.push(header + "\n" + clipped.text);
          if (result.images?.length) images.push(...result.images);
        }
        const combined = truncateUtf8(
          `并行执行 ${calls.length} 个子调用，成功 ${okCount} 个：\n\n` + blocks.join("\n\n"),
          TOTAL_CHARS,
        );
        return {
          ok: okCount > 0,
          content: combined.text,
          truncated: anyTruncated || combined.truncated,
          ...(images.length > 0 ? { images: images.slice(0, 4) } : {}),
          meta: {
            count: calls.length,
            okCount,
            calls: results.map(({ call, result }) => ({
              tool: call.tool,
              ok: result.ok,
              ...(result.error?.code ? { errorCode: result.error.code } : {}),
            })),
          },
        };
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
    },
  };
}
