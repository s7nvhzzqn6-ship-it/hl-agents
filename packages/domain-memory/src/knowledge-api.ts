import type { KnowledgeView } from "@hl/contracts";
import { BotRegistry } from "@hl/domain-bots";
import { KnowledgeError, KnowledgeStore } from "./knowledge.ts";
import { SecretDetectedError } from "@hl/domain-security";
import { HttpError } from "@hl/contracts";

interface Ctx {
  ensureState(botId: string): Promise<unknown>;
  knowledge: KnowledgeStore;
  registry: BotRegistry;
  refreshKnowledgeSummary(botId: string): Promise<void>;
}

function knowledgeHttpError(error: unknown): HttpError {
  if (error instanceof SecretDetectedError) {
    return new HttpError(422, "SECRET_DETECTED", error.message);
  }
  if (error instanceof KnowledgeError) {
    const status =
      error.code === "NOT_FOUND"
        ? 404
        : error.code === "ALREADY_EXISTS" || error.code === "LOCKED" || error.code === "TYPE_MISMATCH"
          ? 409
          : error.code === "TOO_LARGE" || error.code === "TOO_MANY"
            ? 413
            : error.code === "SECRET_DETECTED"
              ? 422
              : 400;
    return new HttpError(status, error.code, error.message);
  }
  return new HttpError(500, "KNOWLEDGE_FAILED", error instanceof Error ? error.message : String(error));
}

export const knowledgeApi = {
  async knowledgeView(this: Ctx, botId: string): Promise<KnowledgeView> {
    await this.ensureState(botId);
    return await this.knowledge.view(botId);
  },

  async knowledgeRead(this: Ctx, botId: string, id: string) {
    await this.ensureState(botId);
    const doc = await this.knowledge.read(botId, id);
    if (!doc) throw new HttpError(404, "NOT_FOUND", "knowledge document not found");
    return doc;
  },

  async knowledgeCreate(this: Ctx, botId: string, body: Record<string, unknown>) {
    await this.ensureState(botId);
    try {
      const doc = await this.knowledge.write(botId, {
        id: typeof body.id === "string" ? body.id : undefined,
        title: typeof body.title === "string" ? body.title : "",
        type: body.type as never,
        tags: Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : [],
        body: typeof body.body === "string" ? body.body : "",
        mode: "create",
        actor: "user",
        status: body.status === "active" || body.status === "draft" ? body.status : "draft",
        confidence:
          body.confidence === "high" || body.confidence === "low" ? body.confidence : "medium",
        lockedByUser: typeof body.lockedByUser === "boolean" ? body.lockedByUser : undefined,
      });
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeUpdate(this: Ctx, botId: string, id: string, body: Record<string, unknown>) {
    await this.ensureState(botId);
    const existing = await this.knowledge.read(botId, id);
    if (!existing) throw new HttpError(404, "NOT_FOUND", "knowledge document not found");
    try {
      const doc = await this.knowledge.write(botId, {
        id,
        title: typeof body.title === "string" && body.title.trim() ? body.title : existing.title,
        type: (["pitfall", "runbook", "concept", "tool", "project"] as string[]).includes(
          String(body.type),
        )
          ? (body.type as never)
          : existing.type,
        tags: Array.isArray(body.tags)
          ? body.tags.filter((tag): tag is string => typeof tag === "string")
          : existing.tags,
        body: typeof body.body === "string" ? body.body : existing.body,
        mode: "replace",
        actor: "user",
        status:
          body.status === "active" || body.status === "draft" || body.status === "archived"
            ? body.status
            : existing.status,
        confidence:
          body.confidence === "high" || body.confidence === "medium" || body.confidence === "low"
            ? body.confidence
            : existing.confidence,
        lockedByUser:
          typeof body.lockedByUser === "boolean" ? body.lockedByUser : existing.lockedByUser,
      });
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeArchive(this: Ctx, botId: string, id: string): Promise<boolean> {
    await this.ensureState(botId);
    const changed = await this.knowledge.archive(botId, id);
    if (changed) await this.refreshKnowledgeSummary(botId);
    return changed;
  },

  async knowledgeRestore(this: Ctx, botId: string, id: string): Promise<boolean> {
    await this.ensureState(botId);
    const changed = await this.knowledge.restore(botId, id);
    if (changed) await this.refreshKnowledgeSummary(botId);
    return changed;
  },

  async knowledgeDelete(this: Ctx, botId: string, id: string): Promise<boolean> {
    await this.ensureState(botId);
    const changed = await this.knowledge.delete(botId, id);
    if (changed) await this.refreshKnowledgeSummary(botId);
    return changed;
  },

  async knowledgeMoveDoc(this: Ctx, botId: string, id: string, folder: string) {
    await this.ensureState(botId);
    try {
      const doc = await this.knowledge.moveDoc(botId, id, folder);
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeCreateFolder(this: Ctx, botId: string, folderId: string) {
    await this.ensureState(botId);
    try {
      return await this.knowledge.createFolder(botId, folderId);
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeMoveFolder(
    this: Ctx,
    botId: string,
    folderId: string,
    parent: string,
    name?: string,
  ) {
    await this.ensureState(botId);
    try {
      return await this.knowledge.moveFolder(botId, folderId, parent, name);
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeRenameDoc(this: Ctx, botId: string, id: string, title: string) {
    await this.ensureState(botId);
    try {
      const doc = await this.knowledge.renameDoc(botId, id, title);
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeDeleteFolder(this: Ctx, botId: string, folderId: string): Promise<boolean> {
    await this.ensureState(botId);
    try {
      return await this.knowledge.deleteFolder(botId, folderId);
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeMaintenance(this: Ctx, botId: string) {
    await this.ensureState(botId);
    return await this.knowledge.maintenance(botId);
  },

  async knowledgeApplySuggestion(
    this: Ctx,
    botId: string,
    suggestionId: string,
    action: "merge" | "archive" | "delete",
  ) {
    await this.ensureState(botId);
    try {
      const result = await this.knowledge.applySuggestion(botId, suggestionId, action);
      await this.refreshKnowledgeSummary(botId);
      return result;
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeSearch(this: Ctx, botId: string, query: string, options: Record<string, unknown> = {}) {
    await this.ensureState(botId);
    return await this.knowledge.search(botId, query, {
      type: typeof options.type === "string" ? (options.type as never) : undefined,
      tags: Array.isArray(options.tags)
        ? options.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined,
      limit: typeof options.limit === "number" ? options.limit : undefined,
    });
  },

  async knowledgeCommits(this: Ctx, botId: string, id?: string) {
    await this.ensureState(botId);
    return await this.knowledge.commits(botId, id);
  },

  async knowledgeDiff(this: Ctx, botId: string, hash: string): Promise<string> {
    await this.ensureState(botId);
    try {
      return await this.knowledge.diff(botId, hash);
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },

  async knowledgeExport(
    this: Ctx,
    botId: string,
    options: { format?: string; doc?: string; scope?: string },
  ) {
    await this.ensureState(botId);
    const format = options.format === "json" || options.format === "zip" ? options.format : "md";
    try {
      if (options.scope === "all") {
        const bots = await this.registry.list();
        return await this.knowledge.exportAll(format === "json" ? "json" : "zip", bots.map((bot) => bot.id));
      }
      return await this.knowledge.export(botId, format === "json" ? "json" : format === "zip" ? "zip" : "md", options.doc);
    } catch (error) {
      throw knowledgeHttpError(error);
    }
  },
};

export type KnowledgeApi = {
  [K in keyof typeof knowledgeApi]: (...args: Parameters<(typeof knowledgeApi)[K]>) => ReturnType<(typeof knowledgeApi)[K]>;
};
