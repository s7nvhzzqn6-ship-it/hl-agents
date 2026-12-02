import type { BotSettingsView, BotSummary } from "@hl/protocol";
import type { Tool, ToolResult } from "@hl/agent-core";

interface Ctx {
  botSummaries(includeSpecialists?: boolean): BotSummary[];
  createBot(input: {
    name?: unknown;
    alias?: unknown;
    purpose?: unknown;
    avatar?: unknown;
    id?: unknown;
  }): Promise<BotSummary>;
  updateBotSettings(botId: string, input: Record<string, unknown>): Promise<BotSettingsView>;
}

/** 仅默认主 Bot 注入：对话式管理其他 Bot。 */
export const adminTools = {
  buildAdminTools(this: Ctx): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (error: unknown): ToolResult => ({
      ok: false,
      content: error instanceof Error ? error.message : String(error),
      error: {
        code: "ADMIN_ERROR",
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      },
    });
    return [
      {
        name: "bot_list",
        description: "List all bots with id, name, runtime status and current activity.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            const bots = this.botSummaries(true).map((bot) => ({
              id: bot.id,
              name: bot.name,
              kind: bot.kind,
              status: bot.status,
              runtime: bot.runtime,
              currentActivity: bot.currentActivity?.title,
            }));
            return ok(JSON.stringify(bots, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "bot_create",
        description:
          "Create a new main bot. Returns the created bot summary. " +
          "Pass id explicitly for a stable ASCII id (recommended for Chinese names); otherwise the id is derived from the name.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "1..40 chars" },
            id: {
              type: "string",
              description: "optional stable id: lowercase letters, digits, . _ - ; e.g. kaifa",
            },
            purpose: { type: "string" },
          },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { name?: unknown; purpose?: unknown; id?: unknown };
            const bot = await this.createBot({
              name: input.name,
              purpose: input.purpose,
              id: input.id,
            });
            return ok(JSON.stringify(bot, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "bot_configure",
        description:
          "Update another bot's name, workspace directory (must already exist) or model (must be in the configured model pool).",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "target bot id" },
            name: { type: "string" },
            workspace: { type: "string" },
            model: { type: "string" },
            maxSteps: { type: "number", description: "1..50" },
            maxToolCalls: { type: "number", description: "0..200" },
          },
          required: ["id"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as {
              id?: unknown;
              name?: unknown;
              workspace?: unknown;
              model?: unknown;
              maxSteps?: unknown;
              maxToolCalls?: unknown;
            };
            if (typeof input.id !== "string" || !input.id.trim()) {
              throw new Error("id is required");
            }
            const updated = await this.updateBotSettings(input.id, {
              name: input.name,
              workspace: input.workspace,
              model: input.model,
              maxSteps: input.maxSteps,
              maxToolCalls: input.maxToolCalls,
            });
            return ok(JSON.stringify(updated, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
    ];
  },
};

export type AdminTools = {
  [K in keyof typeof adminTools]: (...args: Parameters<(typeof adminTools)[K]>) => ReturnType<(typeof adminTools)[K]>;
};
