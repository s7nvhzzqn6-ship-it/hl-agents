import type { Tool } from "@hl/agent-core";

interface DelegateStart {
  targetId: string;
  targetName: string;
  turnId: string;
  startedAt: number;
  message: string;
}

interface Ctx {
  delegateToBot(fromBotId: string, raw: string, task: string, context?: string): Promise<DelegateStart>;
  publishNotice(input: {
    fromBotId: string;
    title: string;
    detail?: string;
    dedupeKey?: string;
  }): Promise<{ id: string; deduped: boolean; muted?: boolean }>;
}

/** Bot 间协作工具：异步委派给其他 Bot。 */
export const collaborationTools = {
  /** 所有 Bot 共用：把重要信息发布到主 Bot 收件箱，触发桌面通知与未读。 */
  buildNoticeTools(this: Ctx, botId: string): Tool[] {
    return [
      {
        name: "bot_notify_main",
        description:
          "Publish an important notice to the main bot's inbox. The main bot shows it as an unread notice and the desktop app pops a notification. " +
          "Use only for information that needs immediate user attention; ordinary replies stay in this conversation. " +
          "Pass a dedupeKey to suppress repeated reports of the same facts. " +
          "A notice is skipped only when the same key AND the same title/detail were already sent; " +
          "new facts under an existing key still pop a fresh notification. " +
          "User notification preferences are applied automatically; muted notices are silently skipped.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "short notice title" },
            detail: { type: "string", description: "one to three sentences with the key facts" },
            dedupeKey: {
              type: "string",
              description: "dedup scope; identical content under the same key is sent only once",
            },
          },
          required: ["title"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { title?: unknown; detail?: unknown; dedupeKey?: unknown };
            if (typeof input.title !== "string" || !input.title.trim()) {
              throw new Error("title is required");
            }
            const result = await this.publishNotice({
              fromBotId: botId,
              title: input.title.trim(),
              ...(typeof input.detail === "string" && input.detail.trim()
                ? { detail: input.detail.trim() }
                : {}),
              ...(typeof input.dedupeKey === "string" && input.dedupeKey.trim()
                ? { dedupeKey: input.dedupeKey.trim() }
                : {}),
            });
            return { ok: true, content: JSON.stringify(result) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              ok: false,
              content: message,
              error: { code: "NOTIFY_FAILED", message, retryable: false },
            };
          }
        },
      },
    ];
  },

  buildDelegateTools(this: Ctx, botId: string): Tool[] {
    return [
      {
        name: "bot_delegate",
        description:
          "Start a task on another bot asynchronously and return immediately with the target bot id, " +
          "delegation turn id and start time. The target works in the background; its result appears in " +
          "this conversation when it finishes, with elapsed time and the target's tool call sequence. " +
          "The target cannot see this conversation or your memory, so put every required detail in task. " +
          "Do not wait, poll, or keep this turn open for the result. Use it when another bot is better suited.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "string", description: "target bot name or id" },
            task: {
              type: "string",
              description:
                "self-contained task: goal, requirements and acceptance criteria (the target cannot see this chat)",
            },
            context: {
              type: "string",
              description:
                "optional task-critical constraints/background only (1-3 short points) when the task depends on them; do not repeat the task or paste memory/summary/history; omit when task is self-contained",
            },
          },
          required: ["to", "task"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { to?: unknown; task?: unknown; context?: unknown };
            if (typeof input.to !== "string" || !input.to.trim()) {
              throw new Error("to is required");
            }
            if (typeof input.task !== "string" || !input.task.trim()) {
              throw new Error("task is required");
            }
            const result = await this.delegateToBot(
              botId,
              input.to.trim(),
              input.task.trim(),
              typeof input.context === "string" && input.context.trim() ? input.context.trim() : undefined,
            );
            return {
              ok: true,
              content: JSON.stringify({
                status: "started",
                target: { id: result.targetId, name: result.targetName },
                turnId: result.turnId,
                startedAt: new Date(result.startedAt).toISOString(),
                note: result.message,
              }),
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              ok: false,
              content: message,
              error: { code: "DELEGATE_FAILED", message, retryable: false },
            };
          }
        },
      },
    ];
  },
};

export type CollaborationTools = {
  [K in keyof typeof collaborationTools]: (...args: Parameters<(typeof collaborationTools)[K]>) => ReturnType<(typeof collaborationTools)[K]>;
};
