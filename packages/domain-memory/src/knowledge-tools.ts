import type { Tool, ToolResult } from "@hl/agent-core";
import { KnowledgeError, KnowledgeStore } from "./knowledge.ts";
import type { RetrievalCache } from "./context-cache.ts";

/** 知识库检索缓存 TTL；与 history 检索保持一致 */
const RETRIEVAL_TTL_MS = 5 * 60 * 1000;

interface Ctx {
  knowledge: KnowledgeStore;
  retrievalCache: RetrievalCache;
  refreshKnowledgeSummary(botId: string): Promise<void>;
}

/** 专属知识库工具：每个 Bot 只能访问自己的 knowledge/，与 memory 完全分开。 */
export const knowledgeTools = {
  buildKnowledgeTools(this: Ctx, botId: string): Tool[] {
    const ok = (content: string, meta?: Record<string, unknown>): ToolResult => ({
      ok: true,
      content,
      ...(meta ? { meta } : {}),
    });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    const errorResult = (error: unknown): ToolResult =>
      toolError(
        error instanceof KnowledgeError ? error.code : "KNOWLEDGE_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    const validTypes = ["pitfall", "runbook", "concept", "tool", "project"];

    return [
      {
        name: "knowledge_list",
        description:
          "List this bot's own knowledge base. Knowledge is separate from memory: it stores reusable methods, pitfalls and decisions, not personal recollections.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            type: { type: "string", enum: validTypes },
            status: { type: "string", enum: ["active", "draft", "archived"] },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { type?: string; status?: string; limit?: number };
            const view = await this.knowledge.view(botId);
            const docs = view.docs
              .filter((doc) => !input.type || doc.type === input.type)
              .filter((doc) => !input.status || doc.status === input.status)
              .slice(0, Math.max(1, Math.min(input.limit ?? 50, 200)));
            return ok(
              JSON.stringify(
                docs.map((doc) => ({
                  id: doc.id,
                  title: doc.title,
                  type: doc.type,
                  tags: doc.tags,
                  status: doc.status,
                  updatedAt: doc.updatedAt,
                  lockedByUser: doc.lockedByUser,
                })),
                null,
                2,
              ),
            );
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_search",
        description:
          "Search this bot's own knowledge base by keyword, tag or type. Use this before writing to avoid duplicate documents.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            type: { type: "string", enum: validTypes },
            tags: { type: "array", items: { type: "string" } },
            limit: { type: "number" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as { query?: string; type?: string; tags?: string[]; limit?: number };
            if (typeof input.query !== "string" || !input.query.trim()) {
              return toolError("INVALID_ARGS", "query is required");
            }
            const query = input.query.trim();
            const searchOptions = {
              type: validTypes.includes(input.type ?? "") ? (input.type as never) : undefined,
              tags: Array.isArray(input.tags)
                ? input.tags.filter((tag) => typeof tag === "string")
                : undefined,
              limit: Math.max(1, Math.min(input.limit ?? 10, 50)),
            };
            const results = await this.retrievalCache.get(
              `knowledge|${botId}|${JSON.stringify({ query, ...searchOptions })}`,
              RETRIEVAL_TTL_MS,
              () => this.knowledge.search(botId, query, searchOptions),
            );
            return ok(JSON.stringify(results, null, 2), { ctx: { purpose: "knowledge", target: "search" } });
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_maintenance",
        description:
          "List pending knowledge-base cleanup suggestions (duplicates, stale or fragment docs). Suggestions are advisory only: a user must approve the merge or archive.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            const suggestions = await this.knowledge.maintenance(botId);
            return ok(JSON.stringify(suggestions, null, 2));
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_read",
        description: "Read one document from this bot's own knowledge base by id.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as { id?: string };
            if (typeof input.id !== "string" || !input.id.trim()) {
              return toolError("INVALID_ARGS", "id is required");
            }
            const doc = await this.knowledge.read(botId, input.id.trim());
            if (!doc) return toolError("NOT_FOUND", "knowledge document not found");
            return ok(
              "# " + doc.title + "\n\n" + doc.body,
              { ctx: { purpose: "knowledge", target: ctx.turnId } },
            );
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_write",
        description:
          "Create or append a reusable knowledge document for this bot. Use create for a new lesson, append to add an update to an existing one. " +
          "Default status is draft; draft entries still participate in knowledge_search recall, and passing status=\"active\" makes the entry active immediately. Never store secrets or copy large raw tool output.",
        risk: "write",
        idempotent: false,
        // 同 Bot 的知识库写入串行排队；可与无关工具并发
        parallelSafe: true,
        parallelKey: () => "knowledge",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "existing document id when appending" },
            title: { type: "string" },
            type: { type: "string", enum: validTypes },
            tags: { type: "array", items: { type: "string" } },
            body: { type: "string" },
            mode: { type: "string", enum: ["create", "append"] },
            status: {
              type: "string",
              enum: ["active", "draft"],
              description: "Document status (default draft). draft still participates in recall; use active to make it active immediately.",
            },
          },
          required: ["title", "type", "body", "mode"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as {
              id?: string;
              title?: string;
              type?: string;
              tags?: string[];
              body?: string;
              mode?: string;
              status?: string;
            };
            if (
              typeof input.title !== "string" ||
              typeof input.body !== "string" ||
              !validTypes.includes(input.type ?? "") ||
              (input.mode !== "create" && input.mode !== "append")
            ) {
              return toolError("INVALID_ARGS", "title, type, body and mode are required");
            }
            if (
              input.status !== undefined &&
              input.status !== "active" &&
              input.status !== "draft"
            ) {
              return toolError("INVALID_ARGS", "status must be active or draft");
            }
            const doc = await this.knowledge.write(botId, {
              id: input.id,
              title: input.title,
              type: input.type as never,
              tags: Array.isArray(input.tags) ? input.tags.filter((tag) => typeof tag === "string") : [],
              body: input.body,
              mode: input.mode,
              ...(input.status ? { status: input.status as "active" | "draft" } : {}),
              actor: "bot",
              sourceTurns: [ctx.turnId],
              sourceTools: [ctx.callId],
            });
            await this.refreshKnowledgeSummary(botId);
            return ok(
              JSON.stringify({
                id: doc.id,
                title: doc.title,
                status: doc.status,
                mode: input.mode,
                recall: "draft 也参与检索召回；需要立即生效可传 status=active",
              }),
            );
          } catch (error) {
            return errorResult(error);
          }
        },
      },
    ];
  },

  /** 保管库工具：只回引用与元数据，写入先生成待确认条目 */
};

export type KnowledgeTools = {
  [K in keyof typeof knowledgeTools]: (...args: Parameters<(typeof knowledgeTools)[K]>) => ReturnType<(typeof knowledgeTools)[K]>;
};
