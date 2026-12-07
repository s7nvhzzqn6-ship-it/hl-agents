import type { Tool, ToolResult } from "@hl/agent-core";
import type { ConversationStore } from "../../store.ts";
import type { EpisodeStore } from "../../episodes.ts";
import type { RetrievalCache } from "../../context-cache.ts";
import type { PrivateNotesStore } from "../../notes.ts";
import { createHistorySearchTool } from "../../history-tool.ts";
import { SecretDetectedError } from "../../secrets.ts";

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
