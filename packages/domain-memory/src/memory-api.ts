import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { mergeUsage } from "@hl/ai";
import type { Provider, Usage } from "@hl/ai";
import type {
  FactProposalStatus,
  FactProposalView,
  FactView,
  HostEvent,
  MemoryBatchAction,
  MemoryCategoryView,
  MemoryHistoryRowView,
  MemoryHistoryView,
  MemorySourceView,
  MemoryTimelineView,
  MemoryTidyConfigView,
  MemoryTidyView,
  EpisodeView,
} from "@hl/contracts";
import type { BotRegistry, ConversationStore, ModelEntry } from "@hl/domain-bots";
import type { ConsolidationStore } from "./consolidation.ts";
import type { RetrievalCache } from "./context-cache.ts";
import type { EpisodeRecord, EpisodeStore } from "./episodes.ts";
import type { FactProposalRecord, FactProposalStore } from "./fact-proposals.ts";
import {
  isDailyEpisode,
  journalDateOf,
  normalizeJournalDate,
  recordDailyEpisode,
  splitJournalBody,
} from "./episodes.ts";
import { applyFactProjection, stripFactProjection, type FactRecord, type FactStore } from "./facts.ts";
import type { MemoryStore } from "./memory.ts";
import { SecretDetectedError, assertNoSecret } from "@hl/domain-security";
import { HttpError } from "@hl/contracts";
import {
  CATEGORY_COLORS,
  MemoryCategoryStore,
  UNCATEGORIZED_ID,
  categoryForFactKey,
  resolveCategoryId,
} from "./categories.ts";
import {
  MemoryHistoryStore,
  historyRowView,
  type MemoryHistoryChangeRecord,
  type MemoryHistoryRowRecord,
} from "./memory-history.ts";
import { buildMemoryTimeline } from "./timeline.ts";
import {
  MemoryTidyStore,
  buildTidyMessages,
  parseTidyOps,
  tidyCandidates,
  tidyNextRunAt,
  type TidyOp,
} from "./memory-tidy.ts";
import { recordModelUsage, type UsageStore } from "@hl/domain-observability";

type StateRef = { record: { botId: string }; facts: FactRecord[] };

/** 事实、情景与 MEMORY.md 的读写界面 */
interface Ctx {
  factProposals: FactProposalStore;
  facts: FactStore;
  consolidation: ConsolidationStore;
  episodes: EpisodeStore;
  memory: MemoryStore;
  categories: MemoryCategoryStore;
  memoryHistoryStore: MemoryHistoryStore;
  tidyStore: MemoryTidyStore;
  registry: BotRegistry;
  store: ConversationStore;
  usage: UsageStore;
  memoryCache: Map<string, string>;
  retrievalCache: RetrievalCache;
  states: Map<string, { facts: FactRecord[] }>;
  ensureState(botId: string): Promise<StateRef>;
  memoryFacts(botId: string): Promise<{ facts: unknown[]; pendingCount: number }>;
  updateFactFields(
    botId: string,
    factId: string,
    patch: { body?: unknown; categoryId?: unknown; locked?: unknown; volatility?: unknown },
  ): Promise<{ facts: unknown[]; pendingCount: number; fact: FactView }>;
  memoryTidyView(botId: string): Promise<MemoryTidyView>;
  memorySources(botId: string, ids: Iterable<string>): Promise<Map<string, MemorySourceView[]>>;
  recordHistory(
    botId: string,
    input: {
      actor: "user" | "tidy" | "undo" | "system";
      summary: string;
      changes: MemoryHistoryChangeRecord[];
      undoable?: boolean;
      undoOf?: string;
      runId?: string;
      skipped?: string[];
    },
  ): Promise<MemoryHistoryRowRecord>;
  invertFactChange(
    botId: string,
    change: MemoryHistoryChangeRecord,
  ): Promise<{ skipped?: string; after?: MemoryHistoryChangeRecord }>;
  invertEpisodeChange(
    botId: string,
    change: MemoryHistoryChangeRecord,
  ): Promise<{ skipped?: string; after?: MemoryHistoryChangeRecord }>;
  refreshFactInjection(state: StateRef): Promise<void>;
  refreshRuntimeContext(state: StateRef): void;
  syncMemoryProjection(state: StateRef): Promise<void>;
  rebuildRuntimesFor(botIds: Iterable<string>): Promise<void>;
  broadcastHost(event: HostEvent): void;
  logger?: (event: Record<string, unknown>) => void;
  proposalView(record: FactProposalRecord): FactProposalView;
  modelEntry(name: string): ModelEntry;
  providerFor(entry: ModelEntry): Provider;
  /** 未显式配置整理模型时优先使用全局执行模型（辅助任务模型路由） */
  auxiliaryModelFor?(primaryName?: string): { entry: ModelEntry; provider: Provider } | undefined;
}

const tidyRunning = new Set<string>();

/** 模型整理正在执行的 Bot 集合（供视图显示运行状态） */
export function memoryTidyRunning(botId: string): boolean {
  return tidyRunning.has(botId);
}

/** 记忆面板与事实提案：接受/拒绝建议、手动改事实、MEMORY.md 读写。 */
export const memoryApi = {
  proposalView(this: Ctx, record: FactProposalRecord): FactProposalView {
    const view: FactProposalView = { ...record };
    delete (view as { schemaVersion?: number }).schemaVersion;
    return view;
  },

  async factProposalList(this: Ctx, 
    filter: { status?: string; taskId?: string; limit?: number } = {},
  ): Promise<{ proposals: FactProposalView[]; pendingCount: number }> {
    const status =
      filter.status === "pending" ||
      filter.status === "accepted" ||
      filter.status === "rejected"
        ? (filter.status as FactProposalStatus)
        : undefined;
    if (filter.status && !status) {
      throw new HttpError(422, "INVALID_INPUT", "invalid proposal status: " + filter.status);
    }
    const records = await this.factProposals.list({
      status,
      taskId: filter.taskId,
      limit: filter.limit,
    });
    return {
      proposals: records.map((record) => this.proposalView(record)),
      pendingCount: await this.factProposals.pendingCount(),
    };
  },

  /** 接受事实建议：冲突默认拒绝，显式 replace 才覆盖并保留旧版审计 */
  async acceptFactProposal(this: Ctx, 
    id: string,
    input: { replace?: boolean; note?: string } = {},
  ): Promise<FactProposalView> {
    const proposal = await this.factProposals.get(id);
    if (!proposal) throw new HttpError(404, "FACT_PROPOSAL_NOT_FOUND", "proposal not found");
    if (proposal.status !== "pending") {
      throw new HttpError(
        409,
        "FACT_PROPOSAL_NOT_PENDING",
        "proposal is already " + proposal.status,
      );
    }
    const state = await this.ensureState(proposal.targetBotId);
    const active = await this.facts.active(proposal.targetBotId);
    const conflict = active.find(
      (fact) => fact.key === proposal.key && fact.body !== proposal.value,
    );
    if (conflict && input.replace !== true) {
      throw new HttpError(
        409,
        "FACT_CONFLICT",
        "existing fact " + conflict.id + " has a different value; retry with replace=true",
      );
    }
    let recorded: Awaited<ReturnType<FactStore["record"]>>;
    try {
      recorded = await this.facts.record(proposal.targetBotId, {
        key: proposal.key,
        body: proposal.value,
        volatility: "persistent",
        source: "inferred",
        evidenceIds: [proposal.taskId, proposal.id],
        observedAt: proposal.createdAt,
      });
    } catch (error) {
      if (error instanceof SecretDetectedError) {
        throw new HttpError(422, "SECRET_DETECTED", error.message);
      }
      throw error;
    }
    const updated = await this.factProposals.accept(id, {
      factId: recorded.fact.id,
      note:
        conflict && input.replace === true
          ? "replaced existing fact " + conflict.id
          : input.note,
    });
    await this.refreshFactInjection(state).catch((error) => {
      this.logger?.({
        event: "web.fact_proposal.refresh_error",
        proposalId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.broadcastHost({
      type: "proposal.changed",
      id,
      action: "accepted",
    });
    this.logger?.({
      event: "web.fact_proposal.accepted",
      proposalId: id,
      key: proposal.key,
      targetBotId: proposal.targetBotId,
      replaced: Boolean(conflict && input.replace === true),
    });
    return this.proposalView(updated);
  },

  async rejectFactProposal(this: Ctx, id: string, note?: string): Promise<FactProposalView> {
    try {
      const updated = await this.factProposals.reject(id, note);
      this.broadcastHost({
        type: "proposal.changed",
        id,
        action: "rejected",
      });
      return this.proposalView(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("FACT_PROPOSAL_NOT_FOUND")) {
        throw new HttpError(404, "FACT_PROPOSAL_NOT_FOUND", "proposal not found");
      }
      if (message.startsWith("FACT_PROPOSAL_NOT_PENDING")) {
        throw new HttpError(409, "FACT_PROPOSAL_NOT_PENDING", message);
      }
      throw error;
    }
  },

  async memoryFacts(this: Ctx, botId: string) {
    await this.ensureState(botId);
    const [facts, pending] = await Promise.all([
      this.facts.list(botId),
      this.consolidation.list(botId),
    ]);
    return { facts: facts.map((fact) => factView(fact)), pendingCount: pending.length };
  },

  /** 记忆面板：情景时间线（最新在前）；可选包含已归档 */
  async memoryEpisodes(this: Ctx, botId: string, limit = 50, includeArchived = false) {
    await this.ensureState(botId);
    const episodes = await this.episodes.list(botId);
    const visible = includeArchived
      ? episodes
      : episodes.filter((episode) => (episode.status ?? "active") === "active");
    const size = Math.max(1, Math.min(Math.trunc(limit) || 50, 1_000));
    return { episodes: visible.slice().reverse().slice(0, size).map((episode) => episodeView(episode)) };
  },

  /** 每日记录：只取 topic=daily: 的情景，按日期与创建时间倒序 */
  async memoryJournal(this: Ctx, botId: string, limit = 100) {
    await this.ensureState(botId);
    const episodes = await this.episodes.list(botId);
    const size = Math.max(1, Math.min(Math.trunc(limit) || 100, 200));
    const records = episodes
      .filter((episode) => isDailyEpisode(episode))
      .sort(
        (a, b) =>
          journalDateOf(b).localeCompare(journalDateOf(a)) ||
          b.createdAt.localeCompare(a.createdAt),
      )
      .slice(0, size)
      .map((episode) => ({ ...episode, date: journalDateOf(episode) }));
    return { records };
  },

  /** 手动或工具写入每日记录：同内容幂等，不同内容允许同一天多条 */
  async recordDailyRecord(
    this: Ctx,
    botId: string,
    input: { text: string; date?: unknown; title?: unknown },
  ) {
    await this.ensureState(botId);
    const result = await recordDailyEpisode(this.episodes, botId, input);
    if (result.created && result.episode) {
      await this.memoryHistoryStore.append(botId, {
        actor: "user",
        summary: "新增每日记录",
        changes: [
          {
            entity: "episode",
            id: result.episode.id,
            action: "create",
            before: null,
            after: episodeView(result.episode),
            summary: "新增每日记录",
            afterText: result.episode.body,
          },
        ],
      });
      this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    }
    return { ...result, episode: result.episode ? episodeView(result.episode) : null };
  },

  /** 手动修改事实：同键写入新版本，旧条自动撤销 */
  async updateFact(this: Ctx, botId: string, factId: string, rawBody: unknown) {
    return this.updateFactFields(botId, factId, { body: rawBody });
  },

  /** 修改事实：正文/波动性走版本链，分类与锁定只改元数据 */
  async updateFactFields(
    this: Ctx,
    botId: string,
    factId: string,
    patch: { body?: unknown; categoryId?: unknown; locked?: unknown; volatility?: unknown },
  ) {
    const state = await this.ensureState(botId);
    const facts = await this.facts.list(botId);
    const fact = facts.find((entry) => entry.id === factId);
    if (!fact) throw new HttpError(404, "FACT_NOT_FOUND", "fact not found");
    if (fact.status !== "active") {
      throw new HttpError(409, "FACT_SUPERSEDED", "fact is already superseded");
    }
    const categories = await this.categories.list(botId);
    let categoryId = fact.categoryId ?? categoryForFactKey(fact.key);
    if (patch.categoryId !== undefined) {
      const resolved = resolveCategoryOrThrow(categories, patch.categoryId);
      categoryId = resolved ?? UNCATEGORIZED_ID;
    }
    const body = typeof patch.body === "string" ? patch.body.trim() : fact.body;
    if (!body || body.length > 800) {
      throw new HttpError(422, "INVALID_INPUT", "body must be 1..800 characters");
    }
    const volatility =
      patch.volatility === "evolving" || patch.volatility === "persistent"
        ? patch.volatility
        : fact.volatility;
    const currentLocked = fact.locked ?? fact.source === "user_explicit";
    const lockedNext = typeof patch.locked === "boolean" ? patch.locked : currentLocked;
    const currentCategory = fact.categoryId ?? categoryForFactKey(fact.key);
    const bodyChanged = body !== fact.body || volatility !== fact.volatility;
    const metaChanged = categoryId !== currentCategory || lockedNext !== currentLocked;
    if (!bodyChanged && !metaChanged) {
      return { ...(await this.memoryFacts(botId)), fact: factView(fact) };
    }
    let updated: FactRecord;
    if (bodyChanged) {
      try {
        assertNoSecret(body, "fact body");
      } catch (error) {
        throw new HttpError(422, "SECRET_DETECTED", error instanceof Error ? error.message : String(error));
      }
      const result = await this.facts.record(botId, {
        key: fact.key,
        body,
        volatility,
        source: "user_explicit",
        evidenceIds: [...fact.evidenceIds.slice(0, 5), "ui:edit"],
        observedAt: new Date().toISOString(),
        categoryId,
        locked: typeof patch.locked === "boolean" ? patch.locked : true,
        updatedBy: "user",
      });
      updated = result.fact;
    } else {
      const patched = await this.facts.patchMeta(botId, factId, {
        categoryId,
        locked: lockedNext,
      });
      if (!patched) throw new HttpError(404, "FACT_NOT_FOUND", "fact not found");
      updated = { ...patched, updatedBy: "user" };
    }
    await this.recordHistory(botId, {
      actor: "user",
      summary: bodyChanged ? "修改记忆：" + clipText(updated.body, 24) : "调整记忆分类/锁定",
      changes: [
        {
          entity: "fact",
          id: fact.id,
          action: "update",
          before: factView(fact),
          after: factView(updated),
          summary: bodyChanged ? "正文或版本更新" : "分类或锁定变更",
          beforeText: fact.body,
          afterText: updated.body,
        },
      ],
    });
    await this.refreshFactInjection(state);
    this.retrievalCache.invalidate();
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return { ...(await this.memoryFacts(botId)), fact: factView(updated) };
  },

  /** 遗忘事实：旧条标 superseded 并写 validTo，不再注入 */
  async forgetFact(this: Ctx, botId: string, factId: string) {
    const state = await this.ensureState(botId);
    const facts = await this.facts.list(botId);
    const fact = facts.find((entry) => entry.id === factId);
    const retired = await this.facts.retire(botId, factId);
    if (!retired) throw new HttpError(404, "FACT_NOT_FOUND", "active fact not found");
    if (fact) {
      await this.recordHistory(botId, {
        actor: "user",
        summary: "遗忘记忆：" + clipText(fact.body, 24),
        changes: [
          {
            entity: "fact",
            id: fact.id,
            action: "archive",
            before: factView(fact),
            after: factView(retired),
            summary: "遗忘",
            beforeText: fact.body,
          },
        ],
      });
    }
    await this.refreshFactInjection(state);
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return this.memoryFacts(botId);
  },

  /** 恢复一条已遗忘的事实：若同 key 已有生效版本则拒绝 */
  async restoreFact(this: Ctx, botId: string, factId: string) {
    const state = await this.ensureState(botId);
    const facts = await this.facts.list(botId);
    const fact = facts.find((entry) => entry.id === factId);
    if (!fact) throw new HttpError(404, "FACT_NOT_FOUND", "fact not found");
    if (fact.status === "active") return this.memoryFacts(botId);
    if (facts.some((entry) => entry.status === "active" && entry.key === fact.key)) {
      throw new HttpError(409, "FACT_CONFLICT", "该记忆已有新的生效版本，请直接编辑或撤销对应操作");
    }
    const result = await this.facts.record(botId, {
      key: fact.key,
      body: fact.body,
      volatility: fact.volatility,
      source: fact.source,
      evidenceIds: [...fact.evidenceIds, "ui:restore"],
      observedAt: new Date().toISOString(),
      categoryId: fact.categoryId ?? categoryForFactKey(fact.key),
      locked: true,
      updatedBy: "user",
    });
    await this.recordHistory(botId, {
      actor: "user",
      summary: "恢复记忆：" + clipText(fact.body, 24),
      changes: [
        {
          entity: "fact",
          id: result.fact.id,
          action: "restore",
          before: factView(fact),
          after: factView(result.fact),
          summary: "恢复已遗忘记忆",
          afterText: result.fact.body,
        },
      ],
    });
    await this.refreshFactInjection(state);
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return { ...(await this.memoryFacts(botId)), fact: factView(result.fact) };
  },

  async refreshFactInjection(this: Ctx, state: StateRef): Promise<void> {
    state.facts = await this.facts.active(state.record.botId);
    this.retrievalCache.invalidate();
    this.refreshRuntimeContext(state);
    await this.syncMemoryProjection(state);
  },

  /** 当前 MEMORY.md 文本：自动事实投影块由 facts 管理，不在手写视图里显示。 */
  async memoryContent(this: Ctx, botId: string): Promise<string> {
    await this.ensureState(botId);
    const file = path.join(this.registry.memoryDir(botId), "MEMORY.md");
    const raw = await readFile(file, "utf8").catch(() => "# 核心记忆\n\n");
    return stripFactProjection(raw);
  },

  /** 保存 MEMORY.md 的手写部分；自动事实投影块由宿主重新拼接，不覆盖。 */
  async writeMemoryContent(
    this: Ctx,
    botId: string,
    content: string,
  ): Promise<{ content: string; warning?: string }> {
    await this.ensureState(botId);
    if (typeof content !== "string") {
      throw new HttpError(422, "INVALID_INPUT", "content must be a string");
    }
    if (content.length > 20_000) {
      throw new HttpError(413, "TOO_LARGE", "MEMORY.md content exceeds 20000 chars");
    }
    const state = this.states.get(botId);
    const facts = state?.facts ?? (await this.facts.active(botId));
    const handwritten = stripFactProjection(content).trimEnd();
    const next = applyFactProjection(handwritten, facts);
    await this.registry.writeMemory(botId, next);
    this.memoryCache.set(botId, next);
    await this.memory.commit(botId, "user edit MEMORY.md");
    const saved = stripFactProjection(next);
    // 文件已写入并提交；运行时重建失败不应让保存请求返回 5xx。
    try {
      await this.rebuildRuntimesFor([botId]);
    } catch (error) {
      this.logger?.({
        event: "web.memory.rebuild.failed",
        botId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        content: saved,
        warning: "MEMORY.md 已保存，但运行时没有刷新。当前对话可能还在用旧记忆，请再保存一次。",
      };
    }
    return { content: saved };
  },

  async memoryLog(this: Ctx, botId: string, limit?: number) {
    await this.ensureState(botId);
    return this.memory.log(botId, limit);
  },

  /** Git Memory：单次提交 diff */
  async memoryShow(this: Ctx, botId: string, hash: string): Promise<string> {
    await this.ensureState(botId);
    return this.memory.show(botId, hash);
  },

  /** 统一时间线：事实、情景、每日记录按天合并，支持分页/筛选/搜索 */
  async memoryTimeline(
    this: Ctx,
    botId: string,
    options: {
      kind?: string;
      categoryId?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<MemoryTimelineView> {
    await this.ensureState(botId);
    const [facts, episodes, categories] = await Promise.all([
      this.facts.list(botId),
      this.episodes.list(botId),
      this.categories.list(botId),
    ]);
    const kind = options.kind === "fact" || options.kind === "episode" || options.kind === "journal" ? options.kind : "all";
    const view = buildMemoryTimeline(
      { facts, episodes, categories },
      {
        kind,
        categoryId: options.categoryId || undefined,
        query: options.q || "",
        limit: options.limit,
        cursor: options.cursor,
      },
    );
    // 只解析当前页条目的来源回合，复用会话历史
    const evidenceIds = new Set(view.items.flatMap((item) => sourceIdsOf(item)));
    if (evidenceIds.size > 0) {
      const sources = await this.memorySources(botId, evidenceIds);
      for (const item of view.items) {
        const ids = sourceIdsOf(item);
        item.sources = ids.flatMap((id) => sources.get(id) ?? []).slice(0, 3);
        if (item.fact) item.fact.sources = item.sources;
        if (item.episode) item.episode.sources = item.sources;
      }
    }
    return view;
  },

  /** 把证据消息 id 解析为可跳转的会话回合 */
  async memorySources(
    this: Ctx,
    botId: string,
    evidenceIds: Iterable<string>,
  ): Promise<Map<string, MemorySourceView[]>> {
    const wanted = new Set(evidenceIds);
    const map = new Map<string, MemorySourceView[]>();
    if (wanted.size === 0) return map;
    try {
      const history = await this.store.history(botId, 1000);
      for (const entry of history.entries) {
        const userId = entry.user?.id;
        if (!userId || !wanted.has(userId)) continue;
        const excerpt = entry.user.content?.replace(/\s+/g, " ").trim().slice(0, 80) || undefined;
        map.set(userId, [
          {
            turnId: entry.turnId,
            userMessageId: userId,
            ...(excerpt ? { excerpt } : {}),
            ...(entry.startedAt ? { createdAt: new Date(entry.startedAt).toISOString() } : {}),
          },
        ]);
      }
    } catch {
      // 会话历史读取失败不影响记忆展示
    }
    return map;
  },

  async memoryCategories(this: Ctx, botId: string): Promise<{ categories: MemoryCategoryView[] }> {
    await this.ensureState(botId);
    return { categories: await this.categories.list(botId) };
  },

  /** 整体保存分类列表（新增/改名/改色/排序/删除空分类） */
  async memorySaveCategories(
    this: Ctx,
    botId: string,
    rawCategories: unknown,
  ): Promise<{ categories: MemoryCategoryView[] }> {
    await this.ensureState(botId);
    const before = await this.categories.list(botId);
    const saved = await this.categories.save(botId, rawCategories);
    if (!sameCategories(before, saved)) {
      await this.recordHistory(botId, {
        actor: "user",
        summary: "更新记忆分类",
        changes: [
          {
            entity: "category",
            id: "categories",
            action: "update",
            before,
            after: saved,
            summary: "分类列表变更",
          },
        ],
      });
      this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    }
    return { categories: saved };
  },

  /** 删除分类并把其下记忆移动到目标分类（默认未分类） */
  async memoryDeleteCategory(
    this: Ctx,
    botId: string,
    categoryId: string,
    moveTo?: string,
  ): Promise<{ categories: MemoryCategoryView[]; moved: number }> {
    const state = await this.ensureState(botId);
    const before = await this.categories.list(botId);
    const target = before.find((category) => category.id === categoryId);
    if (!target) throw new HttpError(404, "CATEGORY_NOT_FOUND", "category not found");
    if (categoryId === UNCATEGORIZED_ID) {
      throw new HttpError(422, "INVALID_INPUT", "未分类不能删除");
    }
    const targetId =
      before.find((category) => category.id === moveTo && category.id !== categoryId)?.id ??
      UNCATEGORIZED_ID;
    const facts = await this.facts.list(botId);
    const episodes = await this.episodes.list(botId);
    const changes: MemoryHistoryChangeRecord[] = [];
    let moved = 0;
    let factsChanged = false;
    for (const fact of facts.filter((entry) => entry.status === "active" && entry.categoryId === categoryId)) {
      const updated = await this.facts.patchMeta(botId, fact.id, { categoryId: targetId });
      if (!updated) continue;
      moved += 1;
      factsChanged = true;
      changes.push({
        entity: "fact",
        id: fact.id,
        action: "update",
        before: factView(fact),
        after: factView(updated),
        summary: "分类迁移",
      });
    }
    for (const episode of episodes.filter(
      (entry) => (entry.status ?? "active") === "active" && entry.categoryId === categoryId,
    )) {
      const updated = await this.episodes.update(botId, episode.id, { categoryId: targetId });
      if (!updated) continue;
      moved += 1;
      changes.push({
        entity: "episode",
        id: episode.id,
        action: "update",
        before: episodeView(episode),
        after: episodeView(updated),
        summary: "分类迁移",
      });
    }
    const next = before
      .filter((category) => category.id !== categoryId)
      .map((category, index) => ({ ...category, order: index }));
    const saved = await this.categories.save(botId, next);
    await this.recordHistory(botId, {
      actor: "user",
      summary: `删除分类「${target.name}」并移动 ${moved} 条记忆`,
      changes: [
        {
          entity: "category",
          id: "categories",
          action: "delete",
          before,
          after: saved,
          summary: `删除分类「${target.name}」`,
        },
        ...changes,
      ],
    });
    if (factsChanged) await this.refreshFactInjection(state);
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return { categories: saved, moved };
  },

  /** 快速添加一条事实：用户只需内容和分类，技术 key 自动生成 */
  async memoryCreateFact(
    this: Ctx,
    botId: string,
    input: { body?: unknown; categoryId?: unknown; volatility?: unknown },
  ) {
    const state = await this.ensureState(botId);
    const body = typeof input.body === "string" ? input.body.trim() : "";
    if (!body || body.length > 800) {
      throw new HttpError(422, "INVALID_INPUT", "body must be 1..800 characters");
    }
    try {
      assertNoSecret(body, "fact body");
    } catch (error) {
      throw new HttpError(422, "SECRET_DETECTED", error instanceof Error ? error.message : String(error));
    }
    const categories = await this.categories.list(botId);
    const categoryId = resolveCategoryOrThrow(categories, input.categoryId) ?? UNCATEGORIZED_ID;
    const key =
      factNamespaceForCategory(categoryId) +
      ".note_" +
      createHash("sha256").update(body + randomUUID()).digest("hex").slice(0, 10);
    const result = await this.facts.record(botId, {
      key,
      body,
      volatility: input.volatility === "evolving" ? "evolving" : "persistent",
      source: "user_explicit",
      evidenceIds: ["ui:add"],
      observedAt: new Date().toISOString(),
      categoryId,
      locked: true,
      updatedBy: "user",
    });
    await this.recordHistory(botId, {
      actor: "user",
      summary: "新增记忆：" + clipText(body, 24),
      changes: [
        {
          entity: "fact",
          id: result.fact.id,
          action: "create",
          before: null,
          after: factView(result.fact),
          summary: "新增事实",
          afterText: body,
        },
      ],
    });
    await this.refreshFactInjection(state);
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return { ...(await this.memoryFacts(botId)), fact: factView(result.fact) };
  },

  /** 编辑情景/每日记录：标题、摘要、正文、分类、时间、锁定 */
  async memoryUpdateEpisode(
    this: Ctx,
    botId: string,
    episodeId: string,
    patch: {
      title?: unknown;
      summary?: unknown;
      body?: unknown;
      text?: unknown;
      topic?: unknown;
      date?: unknown;
      categoryId?: unknown;
      occurredAt?: unknown;
      locked?: unknown;
    },
  ): Promise<EpisodeView> {
    await this.ensureState(botId);
    const episodes = await this.episodes.list(botId);
    const episode = episodes.find((entry) => entry.id === episodeId);
    if (!episode) throw new HttpError(404, "EPISODE_NOT_FOUND", "episode not found");
    if ((episode.status ?? "active") !== "active") {
      throw new HttpError(409, "EPISODE_ARCHIVED", "episode is archived");
    }
    const journal = isDailyEpisode(episode);
    const categories = await this.categories.list(botId);
    const update: Parameters<EpisodeStore["update"]>[2] = {};
    if (patch.categoryId !== undefined) {
      update.categoryId = resolveCategoryOrThrow(categories, patch.categoryId) ?? UNCATEGORIZED_ID;
    }
    if (journal) {
      const parsed = splitJournalBody(episode);
      const title =
        typeof patch.title === "string" ? patch.title.trim().slice(0, 80) : parsed.title;
      const text =
        typeof patch.text === "string"
          ? patch.text.trim()
          : typeof patch.body === "string"
            ? patch.body.trim()
            : parsed.text;
      if (!text || text.length > 1_000) throw new HttpError(422, "INVALID_INPUT", "text must be 1..1000 characters");
      const date =
        patch.date !== undefined && patch.date !== ""
          ? normalizeJournalDate(patch.date)
          : journalDateOf(episode);
      update.title = title;
      update.summary = text.slice(0, 200);
      update.body = title ? `**${title}**\n\n${text}` : text;
      update.topic = "daily:" + date;
      update.occurredAt = date + "T12:00:00.000Z";
      update.source = "journal";
      update.locked = true;
    } else {
      if (typeof patch.title === "string") update.title = patch.title.trim().slice(0, 120);
      if (typeof patch.summary === "string") update.summary = patch.summary.trim().slice(0, 400);
      if (typeof patch.body === "string") update.body = patch.body.trim();
      if (typeof patch.topic === "string") update.topic = patch.topic.trim().slice(0, 200);
      if (typeof patch.occurredAt === "string" && patch.occurredAt.trim()) {
        const when = new Date(patch.occurredAt);
        if (!Number.isFinite(when.getTime())) throw new HttpError(422, "INVALID_INPUT", "occurredAt 不是有效时间");
        update.occurredAt = when.toISOString();
      }
      update.source = "manual";
      update.locked = typeof patch.locked === "boolean" ? patch.locked : true;
      update.tidyState = "done";
    }
    try {
      const updated = await this.episodes.update(botId, episodeId, update);
      if (!updated) throw new HttpError(404, "EPISODE_NOT_FOUND", "episode not found");
      await this.recordHistory(botId, {
        actor: "user",
        summary: (journal ? "编辑每日记录" : "编辑时间线记忆") + (update.title ? "：" + clipText(update.title, 24) : ""),
        changes: [
          {
            entity: "episode",
            id: episodeId,
            action: "update",
            before: episodeView(episode),
            after: episodeView(updated),
            summary: "编辑内容",
            beforeText: episodeText(episode),
            afterText: episodeText(updated),
          },
        ],
      });
      this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
      return episodeView(updated);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(422, "INVALID_INPUT", error instanceof Error ? error.message : String(error));
    }
  },

  async memoryArchiveEpisode(this: Ctx, botId: string, episodeId: string): Promise<EpisodeView> {
    await this.ensureState(botId);
    const episode = (await this.episodes.list(botId)).find((entry) => entry.id === episodeId);
    if (!episode) throw new HttpError(404, "EPISODE_NOT_FOUND", "episode not found");
    if ((episode.status ?? "active") === "archived") return episodeView(episode);
    const updated = await this.episodes.update(botId, episodeId, {
      status: "archived",
      archivedReason: "manual",
      tidyState: "done",
    });
    if (!updated) throw new HttpError(404, "EPISODE_NOT_FOUND", "episode not found");
    await this.recordHistory(botId, {
      actor: "user",
      summary: "归档记忆：" + clipText(episodeTitle(episode), 24),
      changes: [
        {
          entity: "episode",
          id: episodeId,
          action: "archive",
          before: episodeView(episode),
          after: episodeView(updated),
          summary: "归档",
          beforeText: episodeText(episode),
        },
      ],
    });
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return episodeView(updated);
  },

  async memoryRestoreEpisode(this: Ctx, botId: string, episodeId: string): Promise<EpisodeView> {
    await this.ensureState(botId);
    const episode = (await this.episodes.list(botId)).find((entry) => entry.id === episodeId);
    if (!episode) throw new HttpError(404, "EPISODE_NOT_FOUND", "episode not found");
    if ((episode.status ?? "active") === "active") return episodeView(episode);
    const updated = await this.episodes.update(botId, episodeId, {
      status: "active",
      archivedReason: "",
    });
    if (!updated) throw new HttpError(404, "EPISODE_NOT_FOUND", "episode not found");
    await this.recordHistory(botId, {
      actor: "user",
      summary: "恢复记忆：" + clipText(episodeTitle(episode), 24),
      changes: [
        {
          entity: "episode",
          id: episodeId,
          action: "restore",
          before: episodeView(episode),
          after: episodeView(updated),
          summary: "从归档恢复",
          afterText: episodeText(updated),
        },
      ],
    });
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return episodeView(updated);
  },

  /** 批量操作：一次写入一条历史，支持整批撤销；用户主动操作可越过锁定 */
  async memoryBatch(
    this: Ctx,
    botId: string,
    input: { action?: unknown; ids?: unknown; categoryId?: unknown },
  ): Promise<{ updated: number; skipped: string[] }> {
    const state = await this.ensureState(botId);
    const action = input.action as MemoryBatchAction;
    if (
      action !== "classify" &&
      action !== "lock" &&
      action !== "unlock" &&
      action !== "forget" &&
      action !== "archive" &&
      action !== "restore"
    ) {
      throw new HttpError(422, "INVALID_INPUT", "invalid batch action");
    }
    const ids = Array.isArray(input.ids)
      ? [...new Set(input.ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))].slice(0, 100)
      : [];
    if (ids.length === 0) throw new HttpError(422, "INVALID_INPUT", "ids is required");
    const categories = await this.categories.list(botId);
    const categoryId =
      action === "classify" ? resolveCategoryOrThrow(categories, input.categoryId) : null;
    if (action === "classify" && !categoryId) {
      throw new HttpError(422, "INVALID_INPUT", "分类不存在");
    }
    const facts = await this.facts.list(botId);
    const episodes = await this.episodes.list(botId);
    const changes: MemoryHistoryChangeRecord[] = [];
    const skipped: string[] = [];
    let factsChanged = false;
    const addFactChange = (id: string, change: Omit<MemoryHistoryChangeRecord, "entity" | "id">) => {
      changes.push({ entity: "fact", id, ...change });
    };
    const addEpisodeChange = (id: string, change: Omit<MemoryHistoryChangeRecord, "entity" | "id">) => {
      changes.push({ entity: "episode", id, ...change });
    };
    for (const id of ids) {
      const fact = facts.find((entry) => entry.id === id);
      const episode = episodes.find((entry) => entry.id === id);
      if (action === "restore") {
        if (fact) {
          if (fact.status === "active") continue;
          if (facts.some((entry) => entry.status === "active" && entry.key === fact.key)) {
            skipped.push("事实已有更新版本：" + id);
            continue;
          }
          const result = await this.facts.record(botId, {
            key: fact.key,
            body: fact.body,
            volatility: fact.volatility,
            source: fact.source,
            evidenceIds: [...fact.evidenceIds, "ui:batch-restore"],
            observedAt: new Date().toISOString(),
            categoryId: fact.categoryId ?? categoryForFactKey(fact.key),
            locked: true,
            updatedBy: "user",
          });
          factsChanged = true;
          addFactChange(result.fact.id, {
            action: "restore",
            before: factView(fact),
            after: factView(result.fact),
            summary: "批量恢复",
            afterText: result.fact.body,
          });
          continue;
        }
        if (episode) {
          if ((episode.status ?? "active") === "active") continue;
          const updated = await this.episodes.update(botId, id, { status: "active", archivedReason: "" });
          if (!updated) continue;
          addEpisodeChange(id, {
            action: "restore",
            before: episodeView(episode),
            after: episodeView(updated),
            summary: "批量恢复",
            afterText: episodeText(updated),
          });
          continue;
        }
        skipped.push("条目不存在：" + id);
        continue;
      }
      if (fact && fact.status === "active") {
        if (action === "classify") {
          const updated = await this.facts.patchMeta(botId, id, { categoryId });
          if (!updated) continue;
          factsChanged = true;
          addFactChange(id, {
            action: "update",
            before: factView(fact),
            after: factView(updated),
            summary: "批量改分类",
          });
        } else if (action === "lock" || action === "unlock") {
          if ((fact.locked ?? false) === (action === "lock")) continue;
          const updated = await this.facts.patchMeta(botId, id, { locked: action === "lock" });
          if (!updated) continue;
          addFactChange(id, {
            action: "lock",
            before: factView(fact),
            after: factView(updated),
            summary: action === "lock" ? "锁定" : "解锁",
          });
        } else if (action === "forget" || action === "archive") {
          const retired = await this.facts.retire(botId, id);
          if (!retired) continue;
          factsChanged = true;
          addFactChange(id, {
            action: "archive",
            before: factView(fact),
            after: factView(retired),
            summary: action === "forget" ? "批量遗忘" : "批量归档",
            beforeText: fact.body,
          });
        }
        continue;
      }
      if (episode && (episode.status ?? "active") === "active") {
        if (action === "classify") {
          const updated = await this.episodes.update(botId, id, { categoryId: categoryId ?? undefined });
          if (!updated) continue;
          addEpisodeChange(id, {
            action: "update",
            before: episodeView(episode),
            after: episodeView(updated),
            summary: "批量改分类",
          });
        } else if (action === "lock" || action === "unlock") {
          if ((episode.locked ?? isDailyEpisode(episode)) === (action === "lock")) continue;
          const updated = await this.episodes.update(botId, id, { locked: action === "lock" });
          if (!updated) continue;
          addEpisodeChange(id, {
            action: "lock",
            before: episodeView(episode),
            after: episodeView(updated),
            summary: action === "lock" ? "锁定" : "解锁",
          });
        } else if (action === "forget" || action === "archive") {
          const updated = await this.episodes.update(botId, id, {
            status: "archived",
            archivedReason: action === "forget" ? "forget" : "archive",
            tidyState: "done",
          });
          if (!updated) continue;
          addEpisodeChange(id, {
            action: "archive",
            before: episodeView(episode),
            after: episodeView(updated),
            summary: "批量归档",
            beforeText: episodeText(episode),
          });
        }
      }
    }
    if (changes.length === 0) return { updated: 0, skipped };
    const summaries: Record<string, string> = {
      classify: "批量调整分类",
      lock: "批量锁定",
      unlock: "批量解锁",
      forget: "批量遗忘",
      archive: "批量归档",
      restore: "批量恢复",
    };
    await this.recordHistory(botId, {
      actor: "user",
      summary: `${summaries[action] ?? "批量操作"} ${changes.length} 条`,
      changes,
      skipped,
    });
    if (factsChanged) await this.refreshFactInjection(state);
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return { updated: changes.length, skipped };
  },

  async recordHistory(
    this: Ctx,
    botId: string,
    input: {
      actor: "user" | "tidy" | "undo" | "system";
      summary: string;
      changes: MemoryHistoryChangeRecord[];
      undoable?: boolean;
      undoOf?: string;
      runId?: string;
      skipped?: string[];
    },
  ): Promise<MemoryHistoryRowRecord> {
    let undoable = input.undoable !== false;
    // 疑似密钥的变更不保留可撤销快照，避免历史成为明文副本
    const safeChanges = input.changes.map((change) => {
      try {
        const text = JSON.stringify(change);
        assertNoSecret(text, "memory history");
        return change;
      } catch {
        undoable = false;
        return { ...change, before: null, after: null, beforeText: "[已脱敏]", afterText: "[已脱敏]" };
      }
    });
    return this.memoryHistoryStore.append(botId, { ...input, changes: safeChanges, undoable });
  },

  async memoryHistory(
    this: Ctx,
    botId: string,
    options: { cursor?: string; limit?: number; entityId?: string } = {},
  ): Promise<MemoryHistoryView> {
    await this.ensureState(botId);
    const rows = await this.memoryHistoryStore.list(botId);
    const filtered = options.entityId
      ? rows.filter((row) => row.changes.some((change) => change.id === options.entityId))
      : rows;
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 30) || 30, 100));
    const start = decodeOffsetCursor(options.cursor);
    const page = filtered.slice(start, start + limit);
    const end = start + page.length;
    return {
      rows: page.map(historyRowView),
      nextCursor: end < filtered.length ? encodeOffsetCursor(end) : null,
    };
  },

  /** 撤销一条历史：逐项校验条目是否仍与当时一致，冲突项跳过并说明原因 */
  async undoMemoryHistory(
    this: Ctx,
    botId: string,
    rowId: string,
  ): Promise<{ undone: number; skipped: string[]; row: MemoryHistoryRowView }> {
    const state = await this.ensureState(botId);
    const rows = await this.memoryHistoryStore.list(botId);
    const target = rows.find((row) => row.id === rowId);
    if (!target) throw new HttpError(404, "HISTORY_NOT_FOUND", "history row not found");
    if (!target.undoable) throw new HttpError(409, "HISTORY_NOT_UNDOABLE", "该变更包含敏感内容或不可撤销项");
    if (target.undoneBy) throw new HttpError(409, "HISTORY_ALREADY_UNDONE", "该变更已经撤销");
    const skipped: string[] = [];
    const undoChanges: MemoryHistoryChangeRecord[] = [];
    let factsChanged = false;
    const sorted = [...target.changes].sort((a, b) => (a.entity === "category" ? -1 : 0) - (b.entity === "category" ? -1 : 0));
    for (const change of sorted) {
      try {
        if (change.entity === "category") {
          const current = await this.categories.list(botId);
          if (!sameCategories(current, change.after)) {
            skipped.push("分类列表已变更，跳过：" + change.summary);
            continue;
          }
          if (!Array.isArray(change.before)) {
            skipped.push("分类快照不完整，跳过");
            continue;
          }
          const saved = await this.categories.save(botId, change.before);
          undoChanges.push({
            entity: "category",
            id: change.id,
            action: "update",
            before: current,
            after: saved,
            summary: "撤销分类变更：" + change.summary,
          });
          continue;
        }
        if (change.entity === "fact") {
          const result = await this.invertFactChange(botId, change);
          if (result.skipped) skipped.push(result.skipped);
          if (result.after) {
            factsChanged = true;
            undoChanges.push(result.after);
          }
          continue;
        }
        if (change.entity === "episode") {
          const result = await this.invertEpisodeChange(botId, change);
          if (result.skipped) skipped.push(result.skipped);
          if (result.after) undoChanges.push(result.after);
        }
      } catch (error) {
        skipped.push(
          "撤销失败：" + (error instanceof Error ? error.message : String(error)),
        );
      }
    }
    if (undoChanges.length === 0) {
      throw new HttpError(409, "HISTORY_CONFLICT", skipped.join("；") || "条目已被后续修改，无法撤销");
    }
    const row = await this.recordHistory(botId, {
      actor: "undo",
      summary: "撤销：" + target.summary,
      changes: undoChanges,
      undoOf: target.id,
      skipped,
    });
    await this.memoryHistoryStore.patch(botId, target.id, { undoneBy: row.id });
    if (target.actor === "undo" && target.undoOf) {
      const original = rows.find((entry) => entry.id === target.undoOf);
      if (original && original.undoneBy === target.id) {
        await this.memoryHistoryStore.patch(botId, original.id, { undoneBy: undefined });
      }
    }
    if (factsChanged) await this.refreshFactInjection(state);
    this.broadcastHost({ type: "memory.changed", botId, action: "undone" });
    return { undone: undoChanges.length, skipped, row: historyRowView(row) };
  },

  async invertFactChange(
    this: Ctx,
    botId: string,
    change: MemoryHistoryChangeRecord,
  ): Promise<{ skipped?: string; after?: MemoryHistoryChangeRecord }> {
    const before = change.before as FactRecord | null;
    const after = change.after as FactRecord | null;
    const facts = await this.facts.list(botId);
    const same = (a: FactRecord | undefined, b: FactRecord | null): boolean =>
      Boolean(a && b && factShape(a) === factShape(b));
    const skip = (reason: string) => ({ skipped: "事实已变化，跳过：" + reason });
    if (!after) return skip("缺少变更后快照");
    if (!before || change.action === "create" || change.action === "restore") {
      const current = facts.find((entry) => entry.id === after.id);
      if (!current || current.status !== "active" || !same(current, after)) return skip("条目已被修改或已归档");
      const retired = await this.facts.retire(botId, after.id);
      if (!retired) return skip("条目已归档");
      return {
        after: {
          entity: "fact",
          id: after.id,
          action: "archive",
          before: factView(current),
          after: factView(retired),
          summary: "撤销新增/恢复并遗忘",
          beforeText: current.body,
        },
      };
    }
    if (change.action === "archive") {
      if (facts.some((entry) => entry.status === "active" && entry.key === before.key)) {
        return skip("同一键已有新的生效事实");
      }
      const current = facts.find((entry) => entry.id === before.id);
      if (!current || current.status !== "superseded") return skip("条目状态已变化");
      const result = await this.facts.record(botId, {
        key: before.key,
        body: before.body,
        volatility: before.volatility,
        source: before.source,
        evidenceIds: [...before.evidenceIds, "ui:undo"],
        observedAt: new Date().toISOString(),
        categoryId: before.categoryId ?? categoryForFactKey(before.key),
        locked: before.locked ?? true,
        updatedBy: "system",
      });
      return {
        after: {
          entity: "fact",
          id: result.fact.id,
          action: "restore",
          before: factView(after),
          after: factView(result.fact),
          summary: "撤销遗忘并恢复",
          afterText: result.fact.body,
        },
      };
    }
    if (change.action === "lock" || (before.id === after.id && before.body === after.body)) {
      const current = facts.find((entry) => entry.id === after.id && entry.status === "active");
      if (!current || !same(current, after)) return skip("条目已被修改");
      const restored = await this.facts.patchMeta(botId, after.id, {
        categoryId: before.categoryId ?? categoryForFactKey(before.key),
        locked: before.locked ?? false,
      });
      if (!restored) return skip("条目不存在");
      return {
        after: {
          entity: "fact",
          id: after.id,
          action: "lock",
          before: factView(current),
          after: factView(restored),
          summary: "撤销分类/锁定变更",
        },
      };
    }
    // 正文版本更新：当前版本未变时，把旧正文写成新版本
    const current = facts.find((entry) => entry.id === after.id && entry.status === "active");
    if (!current || !same(current, after)) return skip("条目已被修改，旧版本不能直接覆盖");
    const result = await this.facts.record(botId, {
      key: before.key,
      body: before.body,
      volatility: before.volatility,
      source: before.source,
      evidenceIds: [...before.evidenceIds, "ui:undo"],
      observedAt: new Date().toISOString(),
      categoryId: before.categoryId ?? categoryForFactKey(before.key),
      locked: before.locked ?? true,
      updatedBy: "system",
    });
    return {
      after: {
        entity: "fact",
        id: result.fact.id,
        action: "update",
        before: factView(current),
        after: factView(result.fact),
        summary: "撤销编辑并恢复旧正文",
        beforeText: current.body,
        afterText: result.fact.body,
      },
    };
  },

  async invertEpisodeChange(
    this: Ctx,
    botId: string,
    change: MemoryHistoryChangeRecord,
  ): Promise<{ skipped?: string; after?: MemoryHistoryChangeRecord }> {
    const before = change.before as EpisodeRecord | null;
    const after = change.after as EpisodeRecord | null;
    if (!after) return { skipped: "情景缺少变更后快照" };
    const episodes = await this.episodes.list(botId);
    const current = episodes.find((entry) => entry.id === after.id);
    const same = (entry: EpisodeRecord): boolean => episodeShape(entry) === episodeShape(after);
    if (!current || !same(current)) return { skipped: "情景已被修改，跳过：" + episodeTitle(after) };
    if (!before || change.action === "create" || change.action === "restore") {
      const archived = await this.episodes.update(botId, after.id, {
        status: "archived",
        archivedReason: "undo",
      });
      if (!archived) return { skipped: "情景不存在" };
      return {
        after: {
          entity: "episode",
          id: after.id,
          action: "archive",
          before: episodeView(current),
          after: episodeView(archived),
          summary: "撤销新增/恢复并归档",
          beforeText: episodeText(current),
        },
      };
    }
    const restored = await this.episodes.update(botId, after.id, {
      topic: before.topic,
      body: before.body,
      occurredAt: before.occurredAt,
      title: before.title ?? "",
      summary: before.summary ?? "",
      categoryId: before.categoryId ?? UNCATEGORIZED_ID,
      status: before.status ?? "active",
      locked: before.locked ?? false,
      source: before.source ?? "auto",
      archivedReason: before.archivedReason ?? "",
      tidyState: "done",
    });
    if (!restored) return { skipped: "情景不存在" };
    return {
      after: {
        entity: "episode",
        id: after.id,
        action: "update",
        before: episodeView(current),
        after: episodeView(restored),
        summary: "撤销并恢复上一版本",
        beforeText: episodeText(current),
        afterText: episodeText(restored),
      },
    };
  },

  /** 自动整理状态：配置、待整理数、预算、上次结果、下次时间 */
  async memoryTidyView(this: Ctx, botId: string): Promise<MemoryTidyView> {
    await this.ensureState(botId);
    const [file, episodes] = await Promise.all([
      this.tidyStore.read(botId),
      this.episodes.list(botId),
    ]);
    const now = new Date();
    const pendingCount = tidyCandidates(episodes).length;
    const next = tidyNextRunAt(file.config, now, file.state.lastCheckAt ?? file.state.lastRunAt);
    return {
      config: file.config,
      running: tidyRunning.has(botId),
      pendingCount,
      todayCalls: file.state.calls,
      todayTokens: file.state.tokens,
      nextRunAt: file.config.enabled ? next : undefined,
      ...(file.state.lastRunAt ? { lastRunAt: file.state.lastRunAt } : {}),
      ...(file.state.lastError ? { lastError: file.state.lastError } : {}),
      ...(file.state.lastSummary ? { lastSummary: file.state.lastSummary } : {}),
    };
  },

  async updateMemoryTidyConfig(
    this: Ctx,
    botId: string,
    patch: Partial<MemoryTidyConfigView>,
  ): Promise<MemoryTidyView> {
    await this.ensureState(botId);
    await this.tidyStore.writeConfig(botId, patch);
    this.broadcastHost({ type: "memory.changed", botId, action: "changed" });
    return this.memoryTidyView(botId);
  },

  /**
   * 自动整理：模型只返回操作计划，宿主校验后逐条应用；失败不消耗待整理标记。
   * mode=auto 仅在有 pending 时调用模型；mode=manual 可全量整理旧原始情景。
   */
  async runMemoryTidy(
    this: Ctx,
    botId: string,
    options: { mode?: "auto" | "manual"; includeLegacy?: boolean } = {},
  ): Promise<{ ran: boolean; reason?: string; error?: string }> {
    const mode = options.mode ?? "manual";
    const state = await this.ensureState(botId);
    if (tidyRunning.has(botId)) return { ran: false, reason: "running" };
    const file = await this.tidyStore.read(botId);
    if (mode === "auto" && !file.config.enabled) return { ran: false, reason: "disabled" };
    const episodes = await this.episodes.list(botId);
    const pending = tidyCandidates(episodes, { includeLegacy: options.includeLegacy });
    const now = new Date();
    const nowIso = now.toISOString();
    if (pending.length === 0) {
      await this.tidyStore.writeState(botId, { lastCheckAt: nowIso });
      return { ran: false, reason: "no_pending" };
    }
    if (file.state.calls >= file.config.callBudget || file.state.tokens >= file.config.tokenBudget) {
      await this.tidyStore.writeState(botId, {
        lastCheckAt: nowIso,
        lastError: "今日整理预算已用完",
      });
      this.broadcastHost({ type: "memory.changed", botId, action: "tidy" });
      return { ran: false, reason: "budget" };
    }
    tidyRunning.add(botId);
    let tokensUsed = 0;
    try {
      const [facts, categories] = await Promise.all([
        this.facts.list(botId),
        this.categories.list(botId),
      ]);
      const profile = (state as StateRef & { profile?: { model?: string } }).profile;
      const configuredModel = file.config.model.trim();
      const auxiliary = configuredModel ? undefined : this.auxiliaryModelFor?.(profile?.model);
      const entry = configuredModel
        ? this.modelEntry(configuredModel)
        : auxiliary?.entry ?? this.modelEntry(profile?.model ?? "");
      const provider = auxiliary?.provider ?? this.providerFor(entry);
      let text = "";
      let usage: Usage | undefined;
      const callAt = Date.now();
      for await (const event of provider.complete({
        model: entry.model,
        messages: buildTidyMessages({
          pending,
          facts: facts.filter((fact) => fact.status === "active"),
          categories,
          today: localDateIso(now),
        }) as Parameters<Provider["complete"]>[0]["messages"],
        tools: [],
        maxTokens: 1_600,
      })) {
        if (event.type === "text") text += event.delta;
        if (event.type === "usage") usage = mergeUsage(usage, event.usage);
      }
      if (usage) {
        tokensUsed = usage.inputTokens + usage.outputTokens;
        void recordModelUsage(this.usage, {
          at: callAt,
          botId,
          model: entry.name,
          source: "memory",
          usage,
        });
      }
      const ops = parseTidyOps(text);
      const applied = await applyTidyOps(this, botId, ops, pending, facts, categories);
      // 未产生变更的待整理条目也要标记完成（例如寒暄无需入库），避免每晚重复送模型
      const touched = new Set(applied.touchedEpisodeIds);
      for (const episode of pending) {
        if (touched.has(episode.id)) continue;
        await this.episodes.update(botId, episode.id, { tidyState: "done" }).catch(() => undefined);
      }
      if (applied.changes.length > 0) {
        await this.recordHistory(botId, {
          actor: "tidy",
          summary: `自动整理 ${pending.length} 条：新增/更新 ${applied.summary.learned + applied.summary.updated}，合并 ${applied.summary.merged}，归档 ${applied.summary.archived}，改分类 ${applied.summary.classified}`,
          changes: applied.changes,
          skipped: applied.skipped,
          runId: "tidy-" + randomUUID().slice(0, 8),
        });
      }
      await this.tidyStore.writeState(botId, {
        calls: file.state.calls + 1,
        tokens: file.state.tokens + tokensUsed,
        lastRunAt: nowIso,
        lastCheckAt: nowIso,
        lastError: "",
        lastSummary: applied.summary,
      });
      state.facts = await this.facts.active(botId);
      this.retrievalCache.invalidate();
      this.refreshRuntimeContext(state);
      await this.syncMemoryProjection(state);
      this.broadcastHost({ type: "memory.changed", botId, action: "tidy" });
      return { ran: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.tidyStore
        .writeState(botId, {
          calls: file.state.calls + 1,
          tokens: file.state.tokens + tokensUsed,
          lastCheckAt: nowIso,
          lastError: message.slice(0, 300),
        })
        .catch(() => undefined);
      this.logger?.({ event: "web.memory.tidy_error", botId, error: message });
      this.broadcastHost({ type: "memory.changed", botId, action: "tidy" });
      return { ran: false, error: message };
    } finally {
      tidyRunning.delete(botId);
    }
  },
};

export type MemoryApi = {
  [K in keyof typeof memoryApi]: (...args: Parameters<(typeof memoryApi)[K]>) => ReturnType<(typeof memoryApi)[K]>;
};

function factView(fact: FactRecord): FactView {
  return {
    ...fact,
    categoryId: fact.categoryId ?? categoryForFactKey(fact.key),
    locked: fact.locked ?? fact.source === "user_explicit",
  };
}

function episodeView(episode: EpisodeRecord): EpisodeView {
  const journal = isDailyEpisode(episode);
  return {
    ...episode,
    kind: episode.kind ?? (journal ? "journal" : "event"),
    status: episode.status ?? "active",
    source: episode.source ?? (journal ? "journal" : "auto"),
    locked: episode.locked ?? journal,
    tidyState: episode.tidyState ?? "done",
    categoryId: episode.categoryId ?? (journal ? "events" : UNCATEGORIZED_ID),
  };
}

function episodeTitle(episode: EpisodeRecord): string {
  if (isDailyEpisode(episode)) return splitJournalBody(episode).title || "每日记录";
  return episode.title || episode.topic || clipText(episode.body, 24);
}

function episodeText(episode: EpisodeRecord): string {
  if (isDailyEpisode(episode)) return splitJournalBody(episode).text;
  return episode.summary || episode.body;
}

function clipText(text: string, max: number): string {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function resolveCategoryOrThrow(
  categories: readonly MemoryCategoryView[],
  value: unknown,
): string | null {
  if (value === undefined || value === null || value === "") return null;
  const resolved = resolveCategoryId(categories, value);
  if (!resolved) throw new HttpError(422, "INVALID_CATEGORY", "分类不存在");
  return resolved;
}

function factNamespaceForCategory(categoryId: string): string {
  if (categoryId === "people") return "contact";
  if (categoryId === "work" || categoryId === "events" || categoryId === "decisions") return "project";
  if (categoryId === "lessons") return "tool";
  return "user";
}

function factShape(fact: FactRecord): string {
  return JSON.stringify([
    fact.key,
    fact.body,
    fact.status,
    fact.volatility,
    fact.categoryId ?? categoryForFactKey(fact.key),
    fact.locked ?? fact.source === "user_explicit",
  ]);
}

function episodeShape(episode: EpisodeRecord): string {
  return JSON.stringify([
    episode.topic,
    episode.body,
    episode.occurredAt,
    episode.title ?? "",
    episode.summary ?? "",
    episode.categoryId ?? UNCATEGORIZED_ID,
    episode.status ?? "active",
    episode.locked ?? isDailyEpisode(episode),
  ]);
}

function sameCategories(a: unknown, b: unknown): boolean {
  const normalize = (value: unknown): string =>
    JSON.stringify(
      (Array.isArray(value) ? value : []).map((entry) => {
        const category = entry as Partial<MemoryCategoryView>;
        return [category.id, category.name, category.description ?? "", category.color, category.order ?? 0];
      }),
    );
  return normalize(a) === normalize(b);
}

function sourceIdsOf(item: {
  kind: string;
  fact?: FactView;
  episode?: EpisodeView;
}): string[] {
  const ids = item.fact?.evidenceIds ?? item.episode?.evidenceIds ?? [];
  return ids.filter((id) => !id.startsWith("ui:") && !id.startsWith("daily-record:") && !id.startsWith("tidy"));
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from("o:" + offset, "utf8").toString("base64url");
}

function decodeOffsetCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const match = /^o:(\d+)$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
    return match ? Math.max(0, Number(match[1])) : 0;
  } catch {
    return 0;
  }
}

function localDateIso(now: Date): string {
  const shifted = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 10);
}

interface TidyApplyResult {
  changes: MemoryHistoryChangeRecord[];
  skipped: string[];
  summary: {
    learned: number;
    updated: number;
    merged: number;
    archived: number;
    classified: number;
    skipped: number;
  };
  touchedEpisodeIds: string[];
}

/** 把模型给出的整理操作逐条按实时数据校验并执行；冲突/锁定/越界只跳过，不覆盖用户编辑 */
async function applyTidyOps(
  ctx: Ctx,
  botId: string,
  ops: readonly TidyOp[],
  pending: readonly EpisodeRecord[],
  factsSnapshot: readonly FactRecord[],
  categoriesSnapshot: readonly MemoryCategoryView[],
): Promise<TidyApplyResult> {
  const changes: MemoryHistoryChangeRecord[] = [];
  const skipped: string[] = [];
  const summary = { learned: 0, updated: 0, merged: 0, archived: 0, classified: 0, skipped: 0 };
  const touchedEpisodeIds: string[] = [];
  const pendingIds = new Set(pending.map((episode) => episode.id));
  const snapshots = new Map(pending.map((episode) => [episode.id, episode]));
  const factSnapshots = new Map(factsSnapshot.map((fact) => [fact.id, fact]));
  const liveFacts = new Map((await ctx.facts.list(botId)).map((fact) => [fact.id, fact]));
  const liveEpisodes = new Map((await ctx.episodes.list(botId)).map((episode) => [episode.id, episode]));
  const categoriesBefore = [...categoriesSnapshot];
  let categories = categoriesSnapshot.map((category) => ({ ...category }));
  let categoriesDirty = false;
  const skip = (reason: string) => {
    summary.skipped += 1;
    skipped.push(reason);
  };
  const evidenceFromPending = pending
    .flatMap((episode) => episode.evidenceIds)
    .filter((id) => id.trim())
    .slice(0, 20);
  const evidence = evidenceFromPending.length > 0 ? evidenceFromPending : ["tidy:run"];
  const now = new Date().toISOString();
  const removalCap = Math.max(1, Math.floor(pending.length * 0.25));
  let removedCount = 0;

  const resolveCat = (value: string | undefined): string | null =>
    value ? resolveCategoryId(categories, value) : null;

  // 先处理新分类，后续操作即可引用；单次最多 2 个，避免分类膨胀
  let addedCategories = 0;
  for (const op of ops) {
    if (op.op !== "category_add") continue;
    const name = (op.name ?? op.title ?? "").trim().slice(0, 24);
    if (!name || addedCategories >= 2) continue;
    if (categories.some((category) => category.name.toLowerCase() === name.toLowerCase())) continue;
    if (categories.length >= 30) continue;
    const id = "cat-" + createHash("sha256").update(name + categories.length).digest("hex").slice(0, 8);
    if (categories.some((category) => category.id === id)) continue;
    const uncategorizedIndex = categories.findIndex((category) => category.id === UNCATEGORIZED_ID);
    const category: MemoryCategoryView = {
      id,
      name,
      color: CATEGORY_COLORS[(categories.length - 1) % CATEGORY_COLORS.length]!,
      order: categories.length,
      ...(op.description ? { description: op.description.slice(0, 120) } : {}),
    };
    categories.splice(uncategorizedIndex >= 0 ? uncategorizedIndex : categories.length, 0, category);
    categories = categories.map((entry, index) => ({ ...entry, order: index }));
    categoriesDirty = true;
    addedCategories += 1;
  }

  for (const op of ops) {
    if (op.op === "category_add") continue;
    if (op.op === "fact_add") {
      if (summary.learned >= 6) {
        skip("新增事实超过单次上限 6 条");
        continue;
      }
      const body = (op.body ?? "").trim();
      if (!body) continue;
      try {
        assertNoSecret(body, "fact body");
      } catch {
        skip("新增事实疑似包含敏感信息");
        continue;
      }
      const duplicate = [...liveFacts.values()].some(
        (fact) => fact.status === "active" && clipText(fact.body, 800) === clipText(body, 800),
      );
      if (duplicate) continue;
      const categoryId = categoriesBefore.length > 0 ? resolveCat(op.category) ?? UNCATEGORIZED_ID : UNCATEGORIZED_ID;
      const key =
        factNamespaceForCategory(categoryId) +
        ".tidy_" +
        createHash("sha256").update(body + now).digest("hex").slice(0, 10);
      const result = await ctx.facts.record(botId, {
        key,
        body,
        volatility: op.volatility === "evolving" ? "evolving" : "persistent",
        source: "inferred",
        evidenceIds: evidence,
        observedAt: now,
        categoryId,
        locked: false,
        updatedBy: "tidy",
      });
      liveFacts.set(result.fact.id, result.fact);
      summary.learned += 1;
      changes.push({
        entity: "fact",
        id: result.fact.id,
        action: "create",
        before: null,
        after: factView(result.fact),
        summary: "自动归纳事实",
        afterText: result.fact.body,
      });
      continue;
    }
    if (op.op === "fact_update" || op.op === "fact_reclassify" || op.op === "fact_archive") {
      const id = op.id ?? "";
      const snapshot = factSnapshots.get(id);
      const current = liveFacts.get(id);
      if (!snapshot || !current || current.status !== "active") {
        skip("事实不存在或已遗忘：" + id);
        continue;
      }
      if (factShape(current) !== factShape(snapshot)) {
        skip("事实已被修改，跳过：" + id);
        continue;
      }
      const locked = current.locked ?? current.source === "user_explicit";
      if (op.op === "fact_reclassify") {
        const target = resolveCat(op.category);
        if (!target) {
          skip("分类不存在：" + (op.category ?? ""));
          continue;
        }
        if (locked && current.categoryId) {
          skip("锁定事实不自动改分类：" + id);
          continue;
        }
        if ((current.categoryId ?? categoryForFactKey(current.key)) === target) continue;
        const updated = await ctx.facts.patchMeta(botId, id, { categoryId: target });
        if (!updated) continue;
        liveFacts.set(id, updated);
        summary.classified += 1;
        changes.push({
          entity: "fact",
          id,
          action: "update",
          before: factView(current),
          after: factView(updated),
          summary: "自动改分类",
        });
        continue;
      }
      if (locked) {
        skip("锁定事实不自动改写/归档：" + id);
        continue;
      }
      if (op.op === "fact_archive") {
        if (removedCount >= removalCap) {
          skip("本次归档/合并数量已达上限");
          continue;
        }
        const retired = await ctx.facts.retire(botId, id);
        if (!retired) continue;
        liveFacts.set(id, retired);
        summary.archived += 1;
        removedCount += 1;
        changes.push({
          entity: "fact",
          id,
          action: "archive",
          before: factView(current),
          after: factView(retired),
          summary: "自动归档旧事实：" + (op.reason ?? "stale"),
          beforeText: current.body,
        });
        continue;
      }
      const body = (op.body ?? "").trim();
      if (!body) continue;
      try {
        assertNoSecret(body, "fact body");
      } catch {
        skip("事实疑似包含敏感信息");
        continue;
      }
      const categoryId = resolveCat(op.category) ?? current.categoryId ?? categoryForFactKey(current.key);
      const result = await ctx.facts.record(botId, {
        key: current.key,
        body,
        volatility: current.volatility,
        source: current.source,
        evidenceIds: [...current.evidenceIds.slice(0, 5), "tidy"],
        observedAt: now,
        categoryId,
        locked: false,
        updatedBy: "tidy",
      });
      liveFacts.set(current.id, { ...current, status: "superseded" });
      liveFacts.set(result.fact.id, result.fact);
      summary.updated += 1;
      changes.push({
        entity: "fact",
        id: result.fact.id,
        action: "update",
        before: factView(current),
        after: factView(result.fact),
        summary: "自动修正事实",
        beforeText: current.body,
        afterText: result.fact.body,
      });
      continue;
    }
    if (op.op === "episode_summarize" || op.op === "episode_archive") {
      const id = op.id ?? "";
      const snapshot = snapshots.get(id);
      const current = liveEpisodes.get(id);
      if (!snapshot || !current || !pendingIds.has(id)) {
        skip("情景不在本次待整理范围：" + id);
        continue;
      }
      if ((current.status ?? "active") !== "active" || episodeShape(current) !== episodeShape(snapshot)) {
        skip("情景已被修改或归档，跳过：" + id);
        continue;
      }
      if (current.locked || isDailyEpisode(current) || current.source === "manual") {
        skip("锁定/手动条目不由自动整理改写：" + id);
        continue;
      }
      if (op.op === "episode_archive") {
        if (removedCount >= removalCap) {
          skip("本次归档/合并数量已达上限");
          continue;
        }
        const archived = await ctx.episodes.update(botId, id, {
          status: "archived",
          archivedReason: op.reason ?? "trivial",
          tidyState: "done",
        });
        if (!archived) continue;
        liveEpisodes.set(id, archived);
        touchedEpisodeIds.push(id);
        summary.archived += 1;
        removedCount += 1;
        changes.push({
          entity: "episode",
          id,
          action: "archive",
          before: episodeView(current),
          after: episodeView(archived),
          summary: "自动归档情景：" + (op.reason ?? "trivial"),
          beforeText: episodeText(current),
        });
        continue;
      }
      const title = (op.title ?? "").trim();
      const summaryText = (op.summary ?? "").trim();
      if (!title && !summaryText) continue;
      const categoryId = resolveCat(op.category) ?? current.categoryId ?? UNCATEGORIZED_ID;
      const detail = (op.detail ?? summaryText).trim();
      const updated = await ctx.episodes.update(botId, id, {
        title: title || current.title || clipText(detail, 30),
        summary: summaryText || clipText(detail, 160),
        body: detail || summaryText,
        categoryId,
        source: "tidy",
        tidyState: "done",
      });
      if (!updated) continue;
      liveEpisodes.set(id, updated);
      touchedEpisodeIds.push(id);
      summary.updated += 1;
      if (categoryId !== (current.categoryId ?? UNCATEGORIZED_ID)) summary.classified += 1;
      changes.push({
        entity: "episode",
        id,
        action: "update",
        before: episodeView(current),
        after: episodeView(updated),
        summary: "自动归纳情景",
        beforeText: episodeText(current),
        afterText: episodeText(updated),
      });
      continue;
    }
    if (op.op === "episode_merge") {
      const ids = (op.ids ?? []).filter((id, index, all) => all.indexOf(id) === index);
      if (ids.length < 2) continue;
      const currentList: EpisodeRecord[] = [];
      let valid = true;
      for (const id of ids) {
        const snapshot = snapshots.get(id);
        const current = liveEpisodes.get(id);
        if (
          !snapshot ||
          !current ||
          !pendingIds.has(id) ||
          (current.status ?? "active") !== "active" ||
          episodeShape(current) !== episodeShape(snapshot) ||
          current.locked ||
          isDailyEpisode(current) ||
          current.source === "manual"
        ) {
          valid = false;
          break;
        }
        currentList.push(current);
      }
      if (!valid) {
        skip("合并项已被修改、锁定或不在待整理范围");
        continue;
      }
      if (removedCount + currentList.length - 1 > removalCap) {
        skip("本次归档/合并数量已达上限");
        continue;
      }
      const [keep, ...rest] = currentList as [EpisodeRecord, ...EpisodeRecord[]];
      const title = (op.title ?? "").trim() || keep.title || clipText(op.summary ?? keep.body, 30);
      const summaryText = (op.summary ?? "").trim() || clipText(op.detail ?? keep.body, 160);
      const detail = (op.detail ?? summaryText).trim();
      const categoryId = resolveCat(op.category) ?? keep.categoryId ?? UNCATEGORIZED_ID;
      const merged = await ctx.episodes.update(botId, keep.id, {
        title,
        summary: summaryText,
        body: detail || summaryText,
        categoryId,
        source: "tidy",
        tidyState: "done",
      });
      if (!merged) continue;
      const withEvidence = await ctx.episodes.mergeEvidence(
        botId,
        keep.id,
        rest.flatMap((episode) => episode.evidenceIds),
      );
      const mergedFinal = withEvidence ?? merged;
      liveEpisodes.set(keep.id, mergedFinal);
      touchedEpisodeIds.push(keep.id);
      summary.merged += 1;
      summary.updated += 1;
      changes.push({
        entity: "episode",
        id: keep.id,
        action: "update",
        before: episodeView(keep),
        after: episodeView(mergedFinal),
        summary: "自动合并情景",
        beforeText: episodeText(keep),
        afterText: episodeText(mergedFinal),
      });
      for (const episode of rest) {
        const archived = await ctx.episodes.update(botId, episode.id, {
          status: "archived",
          archivedReason: "merged",
          tidyState: "done",
        });
        if (!archived) continue;
        liveEpisodes.set(episode.id, archived);
        touchedEpisodeIds.push(episode.id);
        summary.archived += 1;
        removedCount += 1;
        changes.push({
          entity: "episode",
          id: episode.id,
          action: "archive",
          before: episodeView(episode),
          after: episodeView(archived),
          summary: "合并到：" + clipText(title, 24),
          beforeText: episodeText(episode),
        });
      }
    }
  }

  if (categoriesDirty) {
    const saved = await ctx.categories.save(botId, categories);
    changes.unshift({
      entity: "category",
      id: "categories",
      action: "create",
      before: categoriesBefore,
      after: saved,
      summary: "自动新增分类",
    });
  }
  return { changes, skipped, summary, touchedEpisodeIds };
}
