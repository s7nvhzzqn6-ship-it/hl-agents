import type { Tool } from "@hl/agent-core";
import type { MemoryScope } from "@hl/protocol";
import { searchHistory } from "./history.ts";
import type { RetrievalCacheLike } from "./context-cache.ts";
import type { ConversationStore } from "./store.ts";
import type { EpisodeStore } from "./episodes.ts";

const MAX_OUTPUT_CHARS = 6_000;
const RETRIEVAL_TTL_MS = 5 * 60 * 1000;

export interface HistoryAccess {
  taskId?: string;
  memoryScope?: MemoryScope;
}

/**
 * 历史检索工具：按关键词与时间窗口检索情景时间线和完整历史。
 * 检索不到时明确返回 no results，配合 system prompt 的拒答要求。
 * access 在每次调用时求值：专助手任务期间只回本任务 Turn 与 scope 内情景。
 */
export function createHistorySearchTool(
  botId: string,
  store: ConversationStore,
  episodes: EpisodeStore,
  access?: () => HistoryAccess | undefined,
  cache?: RetrievalCacheLike,
): Tool {
  return {
    name: "history_search",
    description:
      "Search COMPLETED past turns and the episode timeline for earlier details, decisions, dates or " +
      "commitments that are not in the current context. The current conversation is already visible, " +
      "so do not search for what the user just said. Returns timestamped snippets. " +
      "If it returns no matching history, say you do not know instead of guessing.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "keywords or the user's question to look up" },
        from: { type: "string", description: "optional ISO time lower bound" },
        to: { type: "string", description: "optional ISO time upper bound" },
        limit: { type: "number", description: "max results, default 8" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (raw) => {
      const input = raw as { query?: unknown; from?: unknown; to?: unknown; limit?: unknown };
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query) {
        return {
          ok: false,
          content: "query is required",
          error: { code: "INVALID_ARGS", message: "query is required", retryable: false },
        };
      }
      const filter = access?.();
      const search = {
        query: query.slice(0, 500),
        from: typeof input.from === "string" ? input.from : undefined,
        to: typeof input.to === "string" ? input.to : undefined,
        limit: typeof input.limit === "number" ? input.limit : undefined,
      };
      const scope = filter ? { taskId: filter.taskId, memoryScope: filter.memoryScope } : undefined;
      const load = () => searchHistory(store, episodes, botId, search, scope);
      const hits = cache
        ? await cache.get(
            `history|${botId}|${JSON.stringify(scope ?? null)}|${JSON.stringify(search)}`,
            RETRIEVAL_TTL_MS,
            load,
          )
        : await load();
      if (hits.length === 0) {
        return { ok: true, content: "No matching history." };
      }
      let text = "History results (newest first):\n";
      for (const hit of hits) {
        const line = "- " + hit.at + " [" + hit.kind + "] " + hit.text + "\n";
        if (text.length + line.length > MAX_OUTPUT_CHARS) break;
        text += line;
      }
      return { ok: true, content: text.trimEnd() };
    },
  };
}
