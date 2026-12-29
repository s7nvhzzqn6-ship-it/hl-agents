import type { BotSettingsView, BotSummary } from "@hl/contracts";
import type { Tool, ToolResult } from "@hl/agent-core";
import type { BotCapabilityRow } from "./bot-views.ts";
import { DEFAULT_BOT_ID } from "./bots.ts";

interface Ctx {
  botSummaries(): BotSummary[];
  botCapabilities(): Promise<BotCapabilityRow[]>;
  proposeBot?(
    proposerBotId: string,
    input: {
      name?: unknown;
      purpose?: unknown;
      reason?: unknown;
      examples?: unknown;
      notFor?: unknown;
      autonomy?: unknown;
      proactive?: { lookAround?: unknown; followUps?: unknown };
    },
  ): Promise<unknown>;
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
        name: "bot_propose",
        description:
          "建议用户新增一位专长助理（创建提案卡片）。用户接受后才会真正创建；不要直接创建。当用户反复提出同一类现有助理接不住的需求，或用户明确说“建一个…助理”时使用。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "助理名字，1..40 字" },
            purpose: { type: "string", description: "一句话说明它能帮用户什么（≤200 字）" },
            reason: { type: "string", description: "为什么现在建议新增（例如最近反复出现的需求）" },
            examples: {
              type: "array",
              items: { type: "string" },
              description: "3–5 个典型求助，例如“帮我整理体检指标”",
            },
            notFor: { type: "array", items: { type: "string" }, description: "不擅长/不接的事，最多 5 条" },
            autonomy: { type: "string", enum: ["standard", "cautious"] },
            lookAround: { type: "boolean", description: "是否开启只读巡视（结果只进建议/简报）" },
            followUps: { type: "boolean", description: "到期跟进是否进入今天/简报" },
          },
          required: ["name", "purpose"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            if (!this.proposeBot) throw new Error("proposeBot is unavailable");
            const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const proposal = await this.proposeBot(DEFAULT_BOT_ID, {
              name: input.name,
              purpose: input.purpose,
              reason: input.reason,
              examples: input.examples,
              notFor: input.notFor,
              autonomy: input.autonomy,
              ...(input.lookAround !== undefined || input.followUps !== undefined
                ? { proactive: { lookAround: input.lookAround, followUps: input.followUps } }
                : {}),
            });
            return ok(JSON.stringify({ ok: true, proposal, note: "已生成创建建议卡片；等用户在「我的助理」里确认后才会创建。" }));
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "bot_create",
        description:
          "Create a new bot immediately. Returns the created bot summary. " +
          "Prefer bot_propose unless the user explicitly asked to create and configure the bot right now. " +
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
