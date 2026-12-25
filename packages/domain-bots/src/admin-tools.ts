import type { BotSettingsView, BotSummary } from "@hl/contracts";
import type { Tool, ToolResult } from "@hl/agent-core";
import type { BotCapabilityRow } from "./bot-views.ts";

interface Ctx {
  botSummaries(): BotSummary[];
  botCapabilities(): Promise<BotCapabilityRow[]>;
  createBot(input: {
    name?: unknown;
    alias?: unknown;
    purpose?: unknown;
    specialties?: unknown;
    avatar?: unknown;
    id?: unknown;
  }): Promise<BotSummary>;
  updateBotSettings(botId: string, input: Record<string, unknown>): Promise<BotSettingsView>;
  addNotificationMute(input: { keywords: unknown; reason?: unknown }): Promise<unknown>;
  listNotificationMutes(): Promise<unknown>;
  removeNotificationMute(id: string): Promise<boolean>;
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
        description:
          "List all bots with capabilities: id, name, purpose, status, current model, workspace, " +
          "enabled skills, current activity and lastActiveAt (last active time). Use this instead of asking each bot to introduce itself.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            detail: {
              type: "boolean",
              description: "include skills and workspace (default true)",
            },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = (raw ?? {}) as { detail?: unknown };
            const detail = input.detail !== false;
            const rows = await this.botCapabilities();
            if (detail) return ok(JSON.stringify(rows, null, 2));
            return ok(
              JSON.stringify(
                rows.map((row) => ({
                  id: row.id,
                  name: row.name,
                  purpose: row.purpose,
                  status: row.status,
                  model: row.model,
                })),
                null,
                2,
              ),
            );
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "bot_create",
        description:
          "Create a new bot. Returns the created bot summary. " +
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
            specialties: {
              type: "array",
              items: { type: "string" },
              description: "1..8 specialty tags describing what this bot is good at (e.g. 代码调试, 资料检索, 日程安排)",
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { name?: unknown; purpose?: unknown; specialties?: unknown; id?: unknown };
            const bot = await this.createBot({
              name: input.name,
              purpose: input.purpose,
              specialties: input.specialties,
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
            maxSteps: { type: "number", description: "1..999" },
            maxToolCalls: { type: "number", description: "0..999" },
            specialties: {
              type: "array",
              items: { type: "string" },
              description: "replace specialty tags (1..8 tags)",
            },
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
              specialties?: unknown;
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
              specialties: input.specialties,
            });
            return ok(JSON.stringify(updated, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "notification_mute",
        description:
          "Manage user notification preferences learned from main-bot feedback. " +
          "When the user says a category is unimportant or should not be pushed anymore, call action=add with its keywords. " +
          "All sub-bots consult these rules before reporting to the main bot.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["add", "list", "remove"] },
            keywords: {
              type: "array",
              items: { type: "string" },
              description: "1..8 keywords; every keyword must match to mute a notice",
            },
            reason: { type: "string", description: "why the user said this is not important" },
            id: { type: "string", description: "rule id for action=remove" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as {
              action?: unknown;
              keywords?: unknown;
              reason?: unknown;
              id?: unknown;
            };
            if (input.action === "list") {
              return ok(JSON.stringify(await this.listNotificationMutes(), null, 2));
            }
            if (input.action === "remove") {
              if (typeof input.id !== "string" || !input.id.trim()) {
                throw new Error("id is required for remove");
              }
              return ok(JSON.stringify({ removed: await this.removeNotificationMute(input.id) }));
            }
            if (input.action === "add") {
              const rule = await this.addNotificationMute({
                keywords: input.keywords,
                reason: input.reason,
              });
              return ok(JSON.stringify(rule, null, 2));
            }
            throw new Error("action must be add, list or remove");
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
