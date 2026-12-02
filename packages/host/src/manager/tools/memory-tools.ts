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
  delegateToBot(fromBotId: string, raw: string, task: string): Promise<string>;
}

/** 记忆与协作类工具：专助手私有笔记、Bot 间异步委派、历史检索。 */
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
          "Write a private note for this specialist only. Notes are isolated from the user and other bots; " +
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
        description: "Read one of this specialist's private notes by file name.",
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
        description: "List this specialist's private notes.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => ok(JSON.stringify(await this.notes.list(botId), null, 2)),
      },
    ];
  },

  /** 专属知识库工具：每个 Bot 只能访问自己的 knowledge/，与 memory 完全分开 */

  buildBotTools(this: Ctx, botId: string): Tool[] {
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
      createHistorySearchTool(botId, this.store, this.episodes, undefined, this.retrievalCache),
    ];
  },
};

export type MemoryTools = {
  [K in keyof typeof memoryTools]: (...args: Parameters<(typeof memoryTools)[K]>) => ReturnType<(typeof memoryTools)[K]>;
};
