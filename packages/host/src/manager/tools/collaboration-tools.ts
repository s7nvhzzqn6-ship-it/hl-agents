import type { Tool } from "@hl/agent-core";

interface Ctx {
  delegateToBot(fromBotId: string, raw: string, task: string): Promise<string>;
}

/** Bot 间协作工具：异步委派给其他 Bot。 */
export const collaborationTools = {
  buildDelegateTools(this: Ctx, botId: string): Tool[] {
    return [
      {
        name: "bot_delegate",
        description:
          "Start a task on another bot asynchronously and return immediately. " +
          "The target works in the background; its result appears in this conversation when it finishes. " +
          "Do not wait, poll, or keep this turn open for the result. Use it when another bot is better suited.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "string", description: "target bot name or id" },
            task: { type: "string", description: "the task / message to send" },
          },
          required: ["to", "task"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { to?: unknown; task?: unknown };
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
            );
            return { ok: true, content: result };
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
