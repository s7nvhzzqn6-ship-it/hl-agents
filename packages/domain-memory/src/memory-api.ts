import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FactProposalStatus, FactProposalView, HostEvent } from "@hl/contracts";
import type { BotRegistry } from "@hl/domain-bots";
import type { ConsolidationStore } from "./consolidation.ts";
import type { RetrievalCache } from "./context-cache.ts";
import type { EpisodeStore } from "./episodes.ts";
import type { FactProposalRecord, FactProposalStore } from "./fact-proposals.ts";
import { isDailyEpisode, journalDateOf, recordDailyEpisode } from "./episodes.ts";
import { applyFactProjection, stripFactProjection, type FactRecord, type FactStore } from "./facts.ts";
import type { MemoryStore } from "./memory.ts";
import { SecretDetectedError } from "@hl/domain-security";
import { HttpError } from "@hl/contracts";

type StateRef = { record: { botId: string }; facts: FactRecord[] };

/** 事实、情景与 MEMORY.md 的读写界面 */
interface Ctx {
  factProposals: FactProposalStore;
  facts: FactStore;
  consolidation: ConsolidationStore;
  episodes: EpisodeStore;
  memory: MemoryStore;
  registry: BotRegistry;
  memoryCache: Map<string, string>;
  retrievalCache: RetrievalCache;
  states: Map<string, { facts: FactRecord[] }>;
  ensureState(botId: string): Promise<StateRef>;
  memoryFacts(botId: string): Promise<{ facts: unknown[]; pendingCount: number }>;
  refreshFactInjection(state: StateRef): Promise<void>;
  refreshRuntimeContext(state: StateRef): void;
  syncMemoryProjection(state: StateRef): Promise<void>;
  rebuildRuntimesFor(botIds: Iterable<string>): Promise<void>;
  broadcastHost(event: HostEvent): void;
  logger?: (event: Record<string, unknown>) => void;
  proposalView(record: FactProposalRecord): FactProposalView;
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
    return { facts, pendingCount: pending.length };
  },

  /** 记忆面板：情景时间线（最新在前） */
  async memoryEpisodes(this: Ctx, botId: string, limit = 50) {
    await this.ensureState(botId);
    const episodes = await this.episodes.list(botId);
    const size = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
    return { episodes: episodes.slice().reverse().slice(0, size) };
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
    return recordDailyEpisode(this.episodes, botId, input);
  },

  /** 手动修改事实：同键写入新版本，旧条自动撤销 */
  async updateFact(this: Ctx, botId: string, factId: string, rawBody: unknown) {
    const state = await this.ensureState(botId);
    const body = typeof rawBody === "string" ? rawBody.trim() : "";
    if (!body || body.length > 800) {
      throw new HttpError(422, "INVALID_INPUT", "body must be 1..800 characters");
    }
    const facts = await this.facts.list(botId);
    const fact = facts.find((entry) => entry.id === factId);
    if (!fact) throw new HttpError(404, "FACT_NOT_FOUND", "fact not found");
    if (fact.status !== "active") {
      throw new HttpError(409, "FACT_SUPERSEDED", "fact is already superseded");
    }
    await this.facts.record(botId, {
      key: fact.key,
      body,
      volatility: fact.volatility,
      source: "user_explicit",
      evidenceIds: [...fact.evidenceIds.slice(0, 5), "ui:edit"],
      observedAt: new Date().toISOString(),
    });
    await this.refreshFactInjection(state);
    return this.memoryFacts(botId);
  },

  /** 遗忘事实：旧条标 superseded 并写 validTo，不再注入 */
  async forgetFact(this: Ctx, botId: string, factId: string) {
    const state = await this.ensureState(botId);
    const retired = await this.facts.retire(botId, factId);
    if (!retired) throw new HttpError(404, "FACT_NOT_FOUND", "active fact not found");
    await this.refreshFactInjection(state);
    return this.memoryFacts(botId);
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
};

export type MemoryApi = {
  [K in keyof typeof memoryApi]: (...args: Parameters<(typeof memoryApi)[K]>) => ReturnType<(typeof memoryApi)[K]>;
};
