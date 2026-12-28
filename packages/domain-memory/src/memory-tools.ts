import type { Tool, ToolResult } from "@hl/agent-core";
import type { ConversationStore } from "@hl/domain-bots";
import type { EpisodeStore } from "./episodes.ts";
import { recordDailyEpisode } from "./episodes.ts";
import type { RetrievalCache } from "./context-cache.ts";
import type { PrivateNotesStore } from "@hl/domain-security";
import { createHistorySearchTool } from "@hl/domain-bots";
import { SecretDetectedError } from "@hl/domain-security";

interface Ctx {
  notes: PrivateNotesStore;
  store: ConversationStore;
  episodes: EpisodeStore;
  retrievalCache: RetrievalCache;
}

/** 记忆类工具：Bot 私有笔记与历史检索。 */
export const memoryTools = {
  buildNoteTools(this: Ctx, botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "note_write",
        description:
          "Write a private note for this bot only. Notes are isolated from other bots; " +
          "never store passwords, OTP codes, card numbers or other credentials.",
        risk: "write",
        idempotent: true,
        parallelSafe: true,
        parallelKey: (input) => {
          if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
          const name = (input as { name?: unknown }).name;
          return typeof name === "string" && name.trim() ? "note:" + name.trim() : undefined;
        },
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "file name, letters/digits/._-" },
            content: { type: "string" },
          },
          required: ["name", "content"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { name?: unknown; content?: unknown };
          if (typeof input.name !== "string" || typeof input.content !== "string") {
            return toolError("INVALID_ARGS", "name and content are required");
          }
          try {
            const note = await this.notes.write(botId, input.name, input.content);
            return ok(JSON.stringify(note));
          } catch (error) {
            return toolError(
              error instanceof SecretDetectedError ? "SECRET_DETECTED" : "NOTE_WRITE_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "note_read",
        description: "Read one of this bot's private notes by file name.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { name?: unknown };
          if (typeof input.name !== "string") {
            return toolError("INVALID_ARGS", "name is required");
          }
          const content = await this.notes.read(botId, input.name);
          if (content === null) return toolError("NOTE_NOT_FOUND", "note not found");
          return ok(content);
        },
      },
      {
        name: "note_list",
        description: "List this bot's private notes.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => ok(JSON.stringify(await this.notes.list(botId), null, 2)),
      },
      {
        name: "daily_record",
        description:
          "Record a concise daily journal entry (what happened, wins, mood, follow-ups) into this bot's timeline, grouped by date. Use when the user shares day events or when wrapping up a meaningful day; one entry per meaningful event, do not log every trivial chat line. Same content is idempotent; multiple entries per day are allowed.",
        risk: "write",
        idempotent: true,
        // 不同日期写不同文件可并行；同一天多条日记串行，避免追加写竞态
        parallelSafe: true,
        parallelKey: (input) => {
          if (!input || typeof input !== "object" || Array.isArray(input)) return "daily:today";
          const date = (input as { date?: unknown }).date;
          return "daily:" + (typeof date === "string" && date.trim() ? date.trim() : "today");
        },
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string", description: "日记正文，简洁要点即可" },
            date: {
              type: "string",
              description: "YYYY-MM-DD；缺省为今天（本地日期）",
            },
            title: { type: "string", description: "可选短标题" },
          },
          required: ["text"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = (raw ?? {}) as { text?: unknown; date?: unknown; title?: unknown };
          if (typeof input.text !== "string" || !input.text.trim()) {
            return toolError("INVALID_ARGS", "text is required");
          }
          try {
            const result = await recordDailyEpisode(this.episodes, botId, {
              text: input.text,
              ...(input.date !== undefined ? { date: input.date } : {}),
              ...(input.title !== undefined ? { title: input.title } : {}),
            });
            return {
              ok: true,
              content: JSON.stringify(result, null, 2),
              meta: {
                date: result.date,
                ...(result.episode ? { episodeId: result.episode.id } : {}),
                created: result.created,
              },
            };
          } catch (error) {
            return toolError(
              error instanceof SecretDetectedError ? "SECRET_DETECTED" : "JOURNAL_WRITE_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
    ];
  },

  /** 历史检索工具：按关键词与时间窗口检索已完成 Turn 与情景时间线 */
  buildHistoryTools(this: Ctx, botId: string): Tool[] {
    return [createHistorySearchTool(botId, this.store, this.episodes, this.retrievalCache)];
  },
};

export type MemoryTools = {
  [K in keyof typeof memoryTools]: (...args: Parameters<(typeof memoryTools)[K]>) => ReturnType<(typeof memoryTools)[K]>;
};
