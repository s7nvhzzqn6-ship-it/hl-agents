import type { Tool } from "@hl/agent-core";
import type { DiagnosticsStore } from "../../diagnostics.ts";
import type { CodeAgentProvider } from "@hl/contracts";

interface Ctx {
  diagnostics: DiagnosticsStore;
  codeAgentRuns(
    botId: string,
    provider?: string,
  ): Promise<Array<{ taskId: string; updatedAt: number; bytes: number; provider?: CodeAgentProvider }>>;
  codeAgentRunLog(botId: string, taskId: string): Promise<string | null>;
  recentToolOutputs(
    botId: string,
    limit?: number,
  ): Promise<
    Array<{
      turnId: string;
      callId: string;
      name: string;
      state: string;
      summary: string;
      at: number;
      output: string;
    }>
  >;
}

const MAX_CHARS = 40_000;

/** 限制单次工具结果体积：日志可以长，但不能把上下文打爆。 */
function clamp(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_CHARS) return { text, truncated: false };
  return {
    text: text.slice(0, MAX_CHARS) + "\n…（日志过长，已截断；请缩小 limit / sinceMinutes 或指定 event）",
    truncated: true,
  };
}

function minutesToSince(value: unknown, now: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const minutes = Math.max(1, Math.min(10_080, Math.floor(value)));
  return now - minutes * 60 * 1000;
}

/** 仅默认主 Bot 注入：查看宿主日志、按轮指标、错误统计与编码执行手运行日志。 */
export const diagnosticsTools = {
  buildDiagnosticsTools(this: Ctx, botId: string): Tool[] {
    return [
      {
        name: "host_logs",
        description:
          "Read local runtime logs for troubleshooting. source=host returns host JSONL logs " +
          "(filter by event / sinceMinutes / botId); source=turn returns per-turn token and cache metrics; " +
          "source=error returns structured error counts and recent errors; source=code returns the coding " +
          "agent run log; source=tool returns raw output of recent tool calls (bash / CI / tests). " +
          "Use this instead of asking someone else to fetch logs.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            source: {
              type: "string",
              enum: ["host", "turn", "error", "code", "tool"],
              description: "host logs, per-turn metrics, error stats, coding-agent run log, or tool output",
            },
            limit: { type: "number", description: "1..500, default 50" },
            sinceMinutes: { type: "number", description: "only entries from the last N minutes" },
            event: { type: "string", description: "host source: event-name substring, e.g. web.turn.error" },
            code: { type: "string", description: "error source: filter by error code" },
            taskId: { type: "string", description: "code source: run id; default latest run" },
            botId: { type: "string", description: "filter by bot id; defaults to this bot" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = (raw ?? {}) as {
              source?: unknown;
              limit?: unknown;
              sinceMinutes?: unknown;
              event?: unknown;
              code?: unknown;
              taskId?: unknown;
              botId?: unknown;
            };
            const source =
              input.source === "turn" ||
              input.source === "error" ||
              input.source === "code" ||
              input.source === "tool"
                ? input.source
                : "host";
            const targetBot =
              typeof input.botId === "string" && input.botId.trim()
                ? input.botId.trim()
                : botId;
            const limit =
              typeof input.limit === "number" && Number.isFinite(input.limit)
                ? Math.max(1, Math.min(500, Math.floor(input.limit)))
                : 50;
            const since = minutesToSince(input.sinceMinutes, Date.now());

            if (source === "turn") {
              const turns = await this.diagnostics.recentTurns({
                limit,
                botId: targetBot,
                ...(since !== undefined ? { since } : {}),
              });
              const result = clamp(JSON.stringify(turns, null, 2));
              return { ok: true, content: result.text };
            }

            if (source === "error") {
              const days =
                since !== undefined
                  ? Math.max(1, Math.ceil((Date.now() - since) / (24 * 60 * 60 * 1000)))
                  : 7;
              const summary = await this.diagnostics.errorSummary({ days, botId: targetBot });
              const recent = await this.diagnostics.recentErrors({
                limit,
                botId: targetBot,
                ...(typeof input.code === "string" && input.code.trim()
                  ? { code: input.code.trim() }
                  : {}),
                ...(since !== undefined ? { since } : {}),
              });
              const result = clamp(JSON.stringify({ summary, recent }, null, 2));
              return { ok: true, content: result.text };
            }

            if (source === "code") {
              const runs = await this.codeAgentRuns(targetBot);
              const taskId =
                typeof input.taskId === "string" && input.taskId.trim()
                  ? input.taskId.trim()
                  : runs.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.taskId;
              if (!taskId) {
                return {
                  ok: true,
                  content: JSON.stringify({ botId: targetBot, runs: [], note: "还没有执行手运行记录" }, null, 2),
                };
              }
              const log = await this.codeAgentRunLog(targetBot, taskId);
              if (log === null) {
                return {
                  ok: false,
                  content: "未找到该执行日志：" + taskId,
                  error: { code: "NOT_FOUND", message: "run log not found", retryable: false },
                };
              }
              const result = clamp(log);
              return {
                ok: true,
                content:
                  "taskId=" + taskId + "\n" + result.text + (result.truncated ? "" : ""),
              };
            }

            if (source === "tool") {
              const outputs = await this.recentToolOutputs(targetBot, limit);
              const result = clamp(JSON.stringify(outputs, null, 2));
              return { ok: true, content: result.text };
            }

            const entries = await this.diagnostics.recentLogs({
              limit,
              botId: targetBot,
              ...(typeof input.event === "string" && input.event.trim()
                ? { event: input.event.trim() }
                : {}),
              ...(since !== undefined ? { since } : {}),
            });
            const result = clamp(JSON.stringify(entries, null, 2));
            return { ok: true, content: result.text };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              ok: false,
              content: message,
              error: { code: "LOG_READ_FAILED", message, retryable: false },
            };
          }
        },
      },
    ];
  },
};

export type DiagnosticsTools = {
  [K in keyof typeof diagnosticsTools]: (
    ...args: Parameters<(typeof diagnosticsTools)[K]>
  ) => ReturnType<(typeof diagnosticsTools)[K]>;
};
