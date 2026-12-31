import { createHash } from "node:crypto";
import { mergeUsage } from "@hl/ai";
import type { Provider, UsageCall } from "@hl/ai";
import type { SkillAuthor } from "@hl/harness";
import type { HostEvent, TurnView } from "@hl/contracts";
import { DEFAULT_BOT_ID, type BotRegistry } from "@hl/domain-bots";
import type { ConnectorCallInput } from "@hl/domain-bots";
import type { ConsolidationItem, ConsolidationStore } from "./consolidation.ts";
import type { RetrievalCache } from "./context-cache.ts";
import type { EpisodeStore } from "./episodes.ts";
import { extractFactProposals, hasRememberCue } from "./fact-extractor.ts";
import { applyFactProjection, type FactStore } from "./facts.ts";
import type { KnowledgeStore } from "./knowledge.ts";
import type { LearningStore, TurnTrace } from "@hl/domain-intelligence";
import type { LearningPreferenceStore } from "@hl/domain-intelligence";
import {
  skillTurnOutcome,
  skillUsageDigest,
  type SkillOutcome,
  type SkillOutcomeStore,
} from "@hl/domain-intelligence";
import {
  applyRecallOutcome,
  evaluateCaseReplay,
  firstValidEvidence,
  improvementFeedbackDigest,
  listTraces,
  negativeImprovements,
  reapNegativeImprovements,
  reflectTrace,
  relatedTracesDigest,
  removeLearnedRule,
  scanSelfImprovement,
  shouldReflect,
  syncImprovementLedger,
  taskOutcomeOf,
  traceGroundingText,
} from "@hl/domain-intelligence";
import type { ImprovementLedgerStore } from "@hl/domain-intelligence";
import type { DiagnosisRouteView } from "@hl/contracts";
import { makeDiagnosis, screenTrace, type DiagnosisWrite } from "@hl/domain-intelligence";
import { finalizeDepth, lightDiagnosis, routeDepth } from "@hl/domain-intelligence";
import type { DiagnosisStore } from "@hl/domain-intelligence";
import {
  DEFAULT_LEARNING_CONFIG,
  type LearningConfig,
  type LearningConfigStore,
  type LearningRuleStore,
} from "@hl/domain-intelligence";
import { materializeLearnedRules, soulSnapshotDir } from "@hl/domain-intelligence";
import {
  draftSkillFromCapabilityGaps,
  promoteRunbookSkills,
  rollbackDegradedSkills,
  syncPromotedSkills,
  type SkillPromotionStore,
} from "@hl/domain-intelligence";
import type { ConversationState } from "@hl/domain-bots";
import { shareVerifiedKnowledge } from "./knowledge-share.ts";
import type { MemoryStore } from "./memory.ts";
import type { ModelEntry } from "@hl/domain-bots";
import { applyProactiveItem, enqueueProactiveIfDue } from "@hl/domain-intelligence";
import type { ProactiveStore } from "@hl/domain-intelligence";
import type { InboxStore } from "@hl/domain-bots";
import { recordModelUsage, type UsageStore } from "@hl/domain-observability";

/** 自动归档的内存节流：每 Bot 最多每 24h 触发一次，重启后重置可接受。 */
const AUTO_ARCHIVE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const autoArchiveAt = new Map<string, number>();

/** 被预检拒绝的候选也需要稳定 id 写入改进账本，便于统计反复失败的候选来源。 */
function rejectedTargetId(kind: "rule" | "preference", turnId: string, text: string): string {
  return (
    kind +
    "-rejected-" +
    createHash("sha256").update(turnId + "|" + text).digest("hex").slice(0, 10)
  );
}

/** 按改进账本净收益撤下负收益的规则/偏好/技能；供复盘结束与后台 Worker 共用。 */
async function reapNegativeFor(ctx: Ctx, state: ConversationState): Promise<number> {
  const botId = state.record.botId;
  const ledger = await ctx.improvements.list(botId, 200).catch(() => []);
  const decisions = negativeImprovements(ledger);
  if (decisions.length === 0) return 0;
  const reaped = await reapNegativeImprovements(botId, decisions, {
    rules: ctx.learningRules,
    preferences: ctx.learningPreferences,
    ledger: ctx.improvements,
    removeSoulRule: (rule) =>
      removeLearnedRule({
        botId,
        soulDir: soulSnapshotDir(ctx.registry.root, botId),
        readSoul: () => ctx.registry.readSoul(botId, { name: state.profile.name || botId }),
        writeSoul: (content) => ctx.registry.writeSoul(botId, content),
        reload: () => ctx.reloadLearnedContext(botId),
        rule,
      }),
    ...(ctx.skillRollback
      ? { rollbackSkill: (name: string) => ctx.skillRollback!(name) }
      : {}),
    markSkillRolledBack: async (skill) => {
      const file = await ctx.learningSkills.read(botId).catch(() => null);
      if (!file) return;
      const promotion = Object.values(file.docs).find((entry) => entry.skill === skill);
      if (!promotion || promotion.rolledBackAt) return;
      await ctx.learningSkills.record(botId, {
        ...promotion,
        rolledBackAt: new Date().toISOString(),
      });
    },
    audit: (record) =>
      ctx.learning.audit(botId, { ...record, turnId: "worker" }).catch(() => undefined),
  });
  if (reaped.length > 0) ctx.retrievalCache.invalidate();
  return reaped.length;
}

/** 整合任务需要的 BotManager 能力；只声明本模块实际使用的部分。 */
interface Ctx {
  states: Map<string, ConversationState>;
  registry: BotRegistry;
  memory: MemoryStore;
  knowledge: KnowledgeStore;
  consolidation: ConsolidationStore;
  facts: FactStore;
  episodes: EpisodeStore;
  learning: LearningStore;
  diagnosis: DiagnosisStore;
  usage: UsageStore;
  learningRules: LearningRuleStore;
  learningPreferences: LearningPreferenceStore;
  learningSkills: SkillPromotionStore;
  learningSkillOutcomes: SkillOutcomeStore;
  learningConfig: LearningConfigStore;
  improvements: Pick<ImprovementLedgerStore, "record" | "patch" | "list">;
  proactive: ProactiveStore;
  inbox: InboxStore;
  memoryCache: Map<string, string>;
  retrievalCache: RetrievalCache;
  broadcastHost(event: HostEvent): void;
  recomputeUnread(): Promise<void>;
  notificationCallConnector(
    input: ConnectorCallInput,
  ): Promise<{ ok: boolean; error?: { message: string } }>;
  notificationResolveSecret(ref: string): Promise<string | null>;
  logger?: (event: Record<string, unknown>) => void;
  isClosing(): boolean;
  track(task: Promise<unknown>): void;
  modelEntry(name: string): ModelEntry;
  models: ModelEntry[];
  providerFor(entry: ModelEntry): Provider;
  /** 辅助后台任务（事实抽取/反思等）的执行模型；未配置主从分工时返回 undefined 回退主模型 */
  auxiliaryModelFor?(primaryName?: string): { entry: ModelEntry; provider: Provider } | undefined;
  toolOutput(botId: string, callId: string): Promise<string | null>;
  refreshKnowledgeSummary(botId: string): Promise<void>;
  refreshRuntimeContext(state: ConversationState): void;
  reloadLearnedContext(botId: string): Promise<void>;
  skillAuthorFor(botId: string): SkillAuthor;
  /** 可复用的子代理 helper 脚本资产（宿主实现；可选） */
  helperAssetsFor?(botId: string): Promise<Array<{ name: string; content: string; path?: string }>>;
  hasOwnRunningTurn(state: ConversationState): boolean;
  /** 宿主技能库回滚自建技能（由 skillsApi.skillRollback 提供） */
  skillRollback?(name: string): Promise<unknown>;
  scheduleConsolidation(state: ConversationState): void;
  syncMemoryProjection(state: ConversationState): Promise<void>;
}

/** 本轮可消费的条目：跳过死信与尚未到退避时间的条目。 */
export function dueConsolidationItems(
  items: readonly ConsolidationItem[],
  nowMs = Date.now(),
): ConsolidationItem[] {
  return items.filter((item) => {
    if (item.status === "dead") return false;
    if (!item.nextAttemptAt) return true;
    const next = Date.parse(item.nextAttemptAt);
    return !Number.isFinite(next) || next <= nowMs;
  });
}

/** 所有仍需处理的 reflect 轨迹，包括退避期内稍后重试的条目。 */
export function pendingReflectTurnIds(items: readonly ConsolidationItem[]): string[] {
  return items
    .filter((item) => item.status !== "dead" && item.type === "reflect")
    .map((item) => (item.payload as { turnId?: unknown }).turnId)
    .filter((turnId): turnId is string => typeof turnId === "string");
}

function consolidate(ctx: Ctx, botId: string): Promise<void> {
  const task = runConsolidation(ctx, botId);
  ctx.track(task);
  return task;
}

function runConsolidation(ctx: Ctx, botId: string): Promise<void> {
  const state = ctx.states.get(botId);
  if (!state || state.consolidation) return Promise.resolve();
  if (ctx.hasOwnRunningTurn(state)) {
    ctx.scheduleConsolidation(state);
    return Promise.resolve();
  }
  // 同步占位：list()/maintenance() 都在任务内部 await，期间也必须被视为“正在整合”，
  // 否则回合结束会再排一轮，两个任务处理同一批条目并互相覆盖 controller。
  const controller = new AbortController();
  if (ctx.isClosing()) controller.abort();
  state.consolidationController = controller;
  let task: Promise<void>;
  task = (async () => {
    if (controller.signal.aborted) return;
    const items = await ctx.consolidation.list(botId);
    const nowMs = Date.now();
    // 死信与退避期内的条目保留在队列里，但不参与本轮消费。
    const active = dueConsolidationItems(items, nowMs);
    // 剪枝必须避开还没复盘的轨迹：退避期内的条目本轮不消费，但稍后还会重试。
    await ctx.learning.prune(botId, pendingReflectTurnIds(items)).catch(() => undefined);
    await ctx.diagnosis.prune(botId, pendingReflectTurnIds(items)).catch(() => undefined);
    // 空闲时顺带刷新知识库整理建议缓存；只生成建议，不自动改写文档。
    // 与事实整合并行：它要跑 git，串行会拖慢队列；但仍登记为后台任务，close 会等它。
    ctx.track(ctx.knowledge.maintenance(botId).catch(() => undefined));
    // 定期整理：归档长期未转正的自动草稿，防止知识库只增不减。
    // 用内存时间戳节流（每 Bot 每 24h 一次），重启后重置是可接受的。
    const now = Date.now();
    if (now - (autoArchiveAt.get(botId) ?? 0) >= AUTO_ARCHIVE_INTERVAL_MS) {
      autoArchiveAt.set(botId, now);
      ctx.track(
        ctx.knowledge
          .autoArchiveStaleDrafts(botId)
          .then((ids) => {
            for (const id of ids) {
              ctx.logger?.({
                event: "web.knowledge.auto_archived",
                botId,
                id,
              });
            }
          })
          .catch(() => undefined),
      );
    }
    if (controller.signal.aborted || active.length === 0) return;

    const done: string[] = [];
    let factsChanged = false;
    for (const item of active) {
      if (controller.signal.aborted) break;
      try {
        if (item.type === "remember") {
          factsChanged =
            (await applyRememberItem(ctx, state, item, controller.signal)) || factsChanged;
        } else if (item.type === "reflect") {
          await applyReflectItem(ctx, state, item, controller.signal);
        } else if (item.type === "suggest") {
          await applyProactiveItem(ctx, state);
        } else {
          await applyTurnItem(ctx, state, item);
        }
        done.push(item.id);
      } catch (error) {
        if (controller.signal.aborted) break;
        ctx.logger?.({
          event: "web.consolidation.item_error",
          botId,
          itemId: item.id,
          error: error instanceof Error ? error.message : String(error),
        });
        // 失败不删除：记录尝试次数与退避，留给下次空闲重试或转死信。
        const failed = await ctx.consolidation
          .markFailed(botId, item, error)
          .catch(() => null);
        if (failed?.status === "dead") {
          ctx.logger?.({
            event: "web.consolidation.item_dead",
            botId,
            itemId: item.id,
            attempts: failed.attempts,
            error: failed.lastError,
          });
          if (item.type === "reflect") {
            const turnId = (item.payload as { turnId?: unknown }).turnId;
            if (typeof turnId === "string") state.learningPhases.delete(turnId);
          }
        }
      }
    }
    if (done.length) await ctx.consolidation.remove(botId, done);
    if (factsChanged) {
      state.facts = await ctx.facts.active(botId);
      ctx.retrievalCache.invalidate();
      ctx.refreshRuntimeContext(state);
      await ctx.syncMemoryProjection(state);
    }
    ctx.logger?.({ event: "web.consolidation.done", botId, processed: done.length });
    if (done.length > 0) {
      // 跨 Bot 通用经验自动共享：只扩散已在本 Bot 验证过的通用 pitfall/runbook，
      // 目标 Bot 只收 draft（仍需自己召回验证），且不覆盖同名用户文档。
      try {
        const sourceDef = await ctx.registry.get(botId);
        const ownerKey = sourceDef?.ownerUserId ?? "__owner__";
        const targetBotIds = (await ctx.registry.list())
          .filter(
            (bot) =>
              bot.id !== botId &&
              bot.status === "active" &&
              (bot.ownerUserId ?? "__owner__") === ownerKey,
          )
          .map((bot) => bot.id);
        const shared = await shareVerifiedKnowledge({
          sourceBotId: botId,
          targetBotIds,
          knowledge: ctx.knowledge,
          learning: ctx.learning,
          sourceWorkspace: state.profile.workspace,
          logger: ctx.logger,
        });
        if (shared.shared.length > 0) {
          ctx.retrievalCache.invalidate();
          for (const targetId of new Set(shared.shared.map((entry) => entry.toBotId))) {
            await ctx.refreshKnowledgeSummary(targetId).catch(() => undefined);
          }
          ctx.logger?.({
            event: "web.learning.cross_bot_shared_batch",
            botId,
            count: shared.shared.length,
          });
        }
      } catch (error) {
        ctx.logger?.({
          event: "web.learning.cross_bot_share_error",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  })()
    .catch((error) => {
      ctx.logger?.({
        event: "web.consolidation.error",
        botId,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      // 只清自己这一轮，避免误清后来者；closing 后不再排下一轮。
      if (state.consolidation === task) {
        state.consolidation = null;
        state.consolidationController = null;
      }
      if (state.consolidationPending) {
        state.consolidationPending = false;
        ctx.scheduleConsolidation(state);
      }
    });
  state.consolidation = task;
  return task;
}

async function applyTurnItem(
  ctx: Ctx,
  state: ConversationState,
  item: ConsolidationItem,
): Promise<void> {
  const payload = item.payload as {
    userContent?: unknown;
    userMessageId?: unknown;
    occurredAt?: unknown;
    topic?: unknown;
  };
  if (typeof payload.userContent !== "string" || !payload.userContent.trim()) return;
  if (typeof payload.userMessageId !== "string" || typeof payload.occurredAt !== "string") {
    return;
  }
  await ctx.episodes.append(state.record.botId, {
    topic: typeof payload.topic === "string" ? payload.topic : "",
    body: payload.userContent,
    occurredAt: payload.occurredAt,
    evidenceIds: [payload.userMessageId],
  });
}

async function applyRememberItem(
  ctx: Ctx,
  state: ConversationState,
  item: ConsolidationItem,
  signal: AbortSignal,
): Promise<boolean> {
  const payload = item.payload as {
    userText?: unknown;
    userMessageId?: unknown;
    observedAt?: unknown;
  };
  if (typeof payload.userText !== "string" || !payload.userText.trim()) return false;
  if (typeof payload.userMessageId !== "string") return false;
  if (typeof payload.observedAt !== "string") return false;

  const auxiliary = ctx.auxiliaryModelFor?.(state.profile.model);
  const entry = auxiliary?.entry ?? ctx.modelEntry(state.profile.model);
  const active = await ctx.facts.active(state.record.botId);
  const proposals = await extractFactProposals(
    auxiliary?.provider ?? ctx.providerFor(entry),
    entry.model,
    { userText: payload.userText, activeFacts: active },
    signal,
    (usage, at) => {
      void recordModelUsage(ctx.usage, {
        at,
        botId: state.record.botId,
        model: entry.name,
        source: "turn",
        usage,
      });
    },
  );
  let changed = false;
  for (const proposal of proposals) {
    const result = await ctx.facts.record(state.record.botId, {
      ...proposal,
      source: "user_explicit",
      evidenceIds: [payload.userMessageId],
      observedAt: payload.observedAt,
    });
    if (!result.created) continue;
    changed = true;
    ctx.logger?.({
      event: "web.fact.promoted",
      botId: state.record.botId,
      key: result.fact.key,
      superseded: result.superseded.length,
    });
  }
  return changed;
}

async function applyReflectItem(
  ctx: Ctx,
  state: ConversationState,
  item: ConsolidationItem,
  signal: AbortSignal,
): Promise<void> {
  const payload = item.payload as { turnId?: unknown };
  const turnId = typeof payload.turnId === "string" ? payload.turnId : "";
  if (!turnId) return;
  state.learningPhases.set(turnId, "running");
  try {
    await applyReflectItemInner(ctx, state, item, signal, turnId);
  } finally {
    // 成功、失败或被抢占都必须释放状态机，避免永久阻塞主动思考。
    state.learningPhases.delete(turnId);
  }
}

async function applyReflectItemInner(
  ctx: Ctx,
  state: ConversationState,
  item: ConsolidationItem,
  signal: AbortSignal,
  turnId: string,
): Promise<void> {
  if (signal.aborted) throw new Error("aborted");
  const botId = state.record.botId;
  let config: LearningConfig = await ctx.learningConfig
    .read(botId)
    .catch(() => ({ ...DEFAULT_LEARNING_CONFIG }));
  if (!config.knowledge) return;
  const trace: TurnTrace | null = await ctx.learning.readTrace(botId, turnId);
  if (!trace) return;
  // 委派任务的轨迹只允许沉淀专业知识与技能，不生成个人规则/偏好，更不自动改写 SOUL。
  if (trace.delegated) config = { ...config, rules: false };
  const usedSkills = ctx.learningSkillOutcomes.skillsUsed(trace);
  const skillOutcomeFile = await ctx.learningSkillOutcomes
    .recordOutcome(botId, turnId, usedSkills, skillTurnOutcome(trace))
    .catch(() => null);
  const skillOutcomes: Readonly<Record<string, SkillOutcome>> = skillOutcomeFile?.skills ?? {};
  const skillUsage = usedSkills.length > 0 ? skillUsageDigest(trace, skillOutcomes) : "";

  // 召回效果回收先做：即使这轮不跑模型，也要更新统计和生命周期。
  await applyRecallOutcome(
    {
      learning: ctx.learning,
      knowledge: ctx.knowledge,
      botId,
      improvements: ctx.improvements,
      logger: ctx.logger,
    },
    trace,
  ).catch((error) => {
    ctx.logger?.({
      event: "web.learning.recall_outcome_error",
      botId,
      turnId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  if ((trace.lessons?.length ?? 0) > 0) {
    // 生命周期可能把 draft 改成 active 或归档；刷新知识摘要和召回缓存。
    await ctx.refreshKnowledgeSummary(botId).catch(() => undefined);
    ctx.retrievalCache.invalidate();
  }

  const auditLearning = (
    record: {
      action:
        | "rule.proposed"
        | "rule.materialize"
        | "rule.retire"
        | "preference.proposed"
        | "preference.retire"
        | "skill.promote"
        | "skill.upgrade"
        | "skill.rollback"
        | "skill.skip";
      target?: string;
      title?: string;
      reason?: string;
    },
  ): Promise<void> =>
    ctx.learning.audit(botId, { ...record, turnId }).catch(() => undefined);
  const materializeRules = (): Promise<unknown> =>
    materializeLearnedRules({
      botId,
      rules: ctx.learningRules,
      soulDir: soulSnapshotDir(ctx.registry.root, botId),
      readSoul: () => ctx.registry.readSoul(botId, { name: state.profile.name || botId }),
      writeSoul: (content) => ctx.registry.writeSoul(botId, content),
      reload: () => ctx.reloadLearnedContext(botId),
      audit: auditLearning,
      logger: ctx.logger,
    }).catch((error) => {
      ctx.logger?.({
        event: "web.learning.soul.error",
        botId,
        turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

  // 自动技能升级只依赖召回统计，即使这轮不跑模型也要结算。
  if (config.autoSkills) {
    const promoteDeps = {
      botId,
      knowledge: ctx.knowledge,
      learning: ctx.learning,
      promotions: ctx.learningSkills,
      skillOutcomes,
      preferences: await ctx.learningPreferences.list(botId).catch(() => []),
      traceHistory: await listTraces(ctx.learning, botId, 100).catch(() => []),
      improvements: ctx.improvements,
      author: ctx.skillAuthorFor(botId),
      ...(ctx.skillRollback
        ? { rollbackSkill: (name: string) => ctx.skillRollback!(name) }
        : {}),
      audit: auditLearning,
      logger: ctx.logger,
    };
    // 先回滚已经劣化的自升级技能，再考虑是否继续升级。
    const rolledBack = await rollbackDegradedSkills(promoteDeps).catch(() => null);
    const promoted = await promoteRunbookSkills(promoteDeps, trace).catch(() => null);
    const upgraded = await syncPromotedSkills(promoteDeps).catch(() => null);
    const changed =
      (promoted?.created.length ?? 0) +
      (promoted?.updated.length ?? 0) +
      (upgraded?.created.length ?? 0) +
      (upgraded?.updated.length ?? 0) +
      (rolledBack?.rolledBack.length ?? 0);
    if (changed > 0) ctx.retrievalCache.invalidate();
    await syncImprovementLedger({
      botId,
      ledger: ctx.improvements,
      skillOutcomes: skillOutcomeFile?.skills ?? {},
    }).catch(() => undefined);
  }

  // 试用期规则与偏好：每次复盘按统一任务结果口径结算注入过的条目。
  if (config.rules) {
    const outcome = taskOutcomeOf(trace);
    await ctx.learningPreferences
      .recordOutcome(botId, turnId, trace.preferences ?? [], outcome)
      .catch((error) => {
        ctx.logger?.({
          event: "web.learning.preference.outcome_error",
          botId,
          turnId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    await ctx.learningRules
      .recordOutcome(botId, turnId, trace.rules ?? [], outcome)
      .catch((error) => {
        ctx.logger?.({
          event: "web.learning.rule.outcome_error",
          botId,
          turnId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    const stalePreferences = await ctx.learningPreferences.revalidate(botId).catch(() => []);
    for (const id of stalePreferences) {
      await auditLearning({
        action: "preference.retire",
        target: id,
        reason: "stale 45 days without successful use",
      });
    }
    const staleRules = await ctx.learningRules.revalidate(botId).catch(() => []);
    for (const id of staleRules) {
      await auditLearning({
        action: "rule.retire",
        target: id,
        reason: "stale 45 days without successful use",
      });
    }
    if (stalePreferences.length > 0 || staleRules.length > 0) {
      ctx.retrievalCache.invalidate();
    }
    await materializeRules();
    const [rulesNow, preferencesNow] = await Promise.all([
      ctx.learningRules.list(botId).catch(() => []),
      ctx.learningPreferences.list(botId).catch(() => []),
    ]);
    await syncImprovementLedger({
      botId,
      ledger: ctx.improvements,
      rules: rulesNow,
      preferences: preferencesNow,
    }).catch(() => undefined);
    await reapNegativeFor(ctx, state).catch(() => undefined);
  }

  // ===== AI 在环诊断：规则快筛 → 预算 → 轻度诊断 → 双向路由 → 条件深度复盘 =====
  const screen = screenTrace(trace);
  const routes: DiagnosisRouteView[] = [{ from: "start", to: "screen", reason: screen.reason, at: Date.now() }];
  // 快筛无异常就直接留一条 screen 记录结束，不花模型预算。
  // 召回命中/注入规则的结算已在上面完成，不需要模型诊断；若这里仍跑 light 会平白消耗预算。
  if (!screen.escalate) {
    await ctx.diagnosis
      .write(makeDiagnosis({ turnId, botId, at: Date.now(), depth: "screen", metrics: screen.metrics, routes }))
      .catch(() => undefined);
    return;
  }
  if (!(await ctx.learning.consumeReflectBudget(botId, config.callBudget, config.tokenBudget))) {
    await ctx.learning
      .audit(botId, { turnId, action: "reflect.skip", reason: "daily reflect budget exhausted" })
      .catch(() => undefined);
    return;
  }

  try {
    const configuredModel = config.model.trim();
    const knownModel = configuredModel
      ? ctx.models.some((model) => model.name === configuredModel)
      : false;
    if (configuredModel && !knownModel) {
      ctx.logger?.({
        event: "web.learning.model_fallback",
        botId,
        turnId,
        model: configuredModel,
        reason: "model not found, using bot model",
      });
    }
    // 显式配置了学习模型就用它；否则主从分工时优先用执行模型（低成本后台任务），
    // 未配置执行模型时回退 Bot 主模型，保持原行为。
    const auxiliary = knownModel ? undefined : ctx.auxiliaryModelFor?.(state.profile.model);
    const entry = auxiliary?.entry ?? ctx.modelEntry(knownModel ? configuredModel : state.profile.model);
    const provider = auxiliary?.provider ?? ctx.providerFor(entry);
    const recordReflectCall = (call: UsageCall): void => {
      void recordModelUsage(ctx.usage, {
        at: call.at,
        botId,
        model: call.model,
        source: "reflect",
        usage: call.usage,
      });
    };

    // 轻度诊断：结构化事实 + 最小判定，AI 决定是否升级深度复盘。
    const light = await lightDiagnosis(
      { provider, model: entry.model, modelName: entry.name, signal, onUsage: recordReflectCall },
      trace,
      screen,
    );
    const decision = routeDepth({ screen, light, trace });
    routes.push(decision.route);
    let usage = light.usage;
    let result: Awaited<ReturnType<typeof reflectTrace>> | null = null;
    const fixtures = await ctx.learning.listCorrectionFixtures(botId, 20).catch(() => []);

    if (decision.depth === "deep") {
      const [knownRules, knownPreferences, knownSkills, recentTraces, ledgerEntries] =
        await Promise.all([
          ctx.learningRules.list(botId).catch(() => []),
          ctx.learningPreferences.list(botId).catch(() => []),
          ctx.learningSkills.list(botId).catch(() => []),
          listTraces(ctx.learning, botId, 100).catch(() => []),
          ctx.improvements.list(botId, 80).catch(() => []),
        ]);
      const relatedHistory = relatedTracesDigest(recentTraces, trace);
      const improvementFeedback = improvementFeedbackDigest(ledgerEntries);
      const knownLearnings = [
        ...knownRules
          .filter((rule) => rule.status !== "retired")
          .slice(0, 12)
          .map(
            (rule) =>
              "- 规则（" +
              (rule.status === "materialized" ? "已生效" : "试用") +
              "）：" +
              rule.trigger.slice(0, 80) +
              " → " +
              rule.action.slice(0, 160),
          ),
        ...knownPreferences
          .filter((item) => item.status !== "retired")
          .slice(0, 12)
          .map(
            (item) =>
              "- 偏好（" + (item.kind === "avoid" ? "禁忌" : "偏好") + "）：" + item.text.slice(0, 160),
          ),
        ...knownSkills.slice(0, 10).map((promotion) => "- 自建技能：" + promotion.skill),
      ]
        .join("\n")
        .slice(0, 4_000);
      result = await reflectTrace(
        {
          botId,
          provider,
          model: entry.model,
          modelName: entry.name,
          onUsage: recordReflectCall,
          knowledge: ctx.knowledge,
          signal,
          toolOutput: (callId) => ctx.toolOutput(botId, callId),
          ...(skillUsage ? { skillUsage } : {}),
          fixtures,
          knownLearnings,
          ...(relatedHistory ? { relatedHistory } : {}),
          ...(improvementFeedback ? { improvementFeedback } : {}),
          logger: ctx.logger,
        },
        trace,
      );
      usage = mergeUsage(usage, result.usage);
      if (result.capabilityGaps.length > 0) {
        try {
          const touched = await ctx.learning.recordCapabilityGaps(
            botId,
            turnId,
            result.capabilityGaps,
          );
          ctx.logger?.({
            event: "web.learning.capability_gaps",
            botId,
            turnId,
            count: result.capabilityGaps.length,
          });
          if (touched.length > 0) {
            await draftSkillFromCapabilityGaps(
              {
                botId,
                learning: ctx.learning,
                author: ctx.skillAuthorFor(botId),
                ...(ctx.helperAssetsFor ? { helperAssets: () => ctx.helperAssetsFor!(botId) } : {}),
                ...(ctx.logger ? { logger: ctx.logger } : {}),
              },
              touched,
            ).catch((draftError: unknown) => {
              ctx.logger?.({
                event: "web.learning.capability_gap_skill_error",
                botId,
                turnId,
                error: draftError instanceof Error ? draftError.message : String(draftError),
              });
            });
          }
        } catch (error) {
          ctx.logger?.({
            event: "web.learning.capability_gaps_error",
            botId,
            turnId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // 深度复盘没有任何写入 → 降级为轻度记录，避免坏经验污染。
      const final = finalizeDepth({ routed: "deep", wrote: result.written.length > 0 || result.rules.length > 0 || result.preferences.length > 0 });
      if (final.route) routes.push(final.route);
    }

    const writes: DiagnosisWrite[] = [];
    for (const written of result?.written ?? []) writes.push({ kind: "knowledge", id: written.id });
    const selfAssessment = result?.selfAssessment || undefined;
    await ctx.learning
      .recordReflectUsage(botId, usage)
      .catch((error) => {
        ctx.logger?.({
          event: "web.learning.budget_error",
          botId,
          turnId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    for (const written of result?.written ?? []) {
      await ctx.learning
        .audit(botId, {
          turnId,
          action: "knowledge.write",
          kind: written.kind,
          target: written.id,
          title: written.title,
          confidence: written.confidence,
          reason: written.mode,
        })
        .catch(() => undefined);
      await ctx.improvements
        .record(botId, {
          kind: "knowledge",
          targetId: written.id,
          title: written.title,
          sourceTurnIds: [turnId],
          status: "trial",
        })
        .catch(() => undefined);
    }
    for (const skipped of result?.skipped ?? []) {
      ctx.logger?.({
        event: "web.learning.reflect.skip",
        botId,
        turnId,
        title: skipped.title,
        reason: skipped.reason,
      });
    }
    const sourceText = traceGroundingText(trace);
    const [activeRules, activePreferences] = await Promise.all([
      ctx.learningRules.list(botId).catch(() => []),
      ctx.learningPreferences.list(botId).catch(() => []),
    ]);
    const activeBehaviorTexts = [
      ...activeRules
        .filter((rule) => rule.status !== "retired")
        .map((rule) => rule.trigger + " " + rule.action),
      ...activePreferences
        .filter((item) => item.status !== "retired")
        .map((item) => item.text),
    ];
    const turnFixture = fixtures.find((fixture) => fixture.turnId === turnId);
    const gateOptionsFor = (evidence: string | undefined) => ({
      ...(turnFixture ? { requireFixtureId: turnFixture.id } : {}),
      ...(evidence ? { groundedEvidence: evidence, evidenceSourceText: sourceText } : {}),
    });
    if (config.rules && (result?.rules.length ?? 0) > 0) {
      const draft = result!.rules[0]!;
      const candidateText = draft.trigger + " " + draft.action;
      const evidence = firstValidEvidence(draft.evidence, sourceText);
      const evaluation = evaluateCaseReplay(
        fixtures,
        activeBehaviorTexts,
        candidateText,
        gateOptionsFor(evidence),
      );
      if (!evaluation.passed) {
        const reason = "replay: " + (evaluation.reason ?? "rejected");
        ctx.logger?.({
          event: "web.learning.preflight_rejected",
          botId,
          turnId,
          kind: "rule",
          reason,
        });
        await ctx.improvements
          .record(botId, {
            kind: "rule",
            targetId: rejectedTargetId("rule", turnId, candidateText),
            title: draft.trigger,
            sourceTurnIds: [turnId],
            status: "rejected",
            evaluation: {
              ...evaluation,
              source: evaluation.groundedByEvidence ? "model" : "replay",
            },
            retiredReason: reason,
          })
          .catch(() => undefined);
      } else {
        const upsert = await ctx.learningRules
          .upsert(botId, [draft], turnId, { sourceText, fixtures })
          .catch(() => null);
        if (upsert) {
          for (const rejected of upsert.rejected) {
            ctx.logger?.({
              event: "web.learning.preflight_rejected",
              botId,
              turnId,
              kind: "rule",
              reason: rejected.reason,
            });
            await ctx.improvements
              .record(botId, {
                kind: "rule",
                targetId: rejectedTargetId(
                  "rule",
                  turnId,
                  rejected.trigger ?? candidateText,
                ),
                title: rejected.trigger || draft.trigger,
                sourceTurnIds: [turnId],
                status: "rejected",
                evaluation: {
                  before: evaluation.before,
                  after: evaluation.after,
                  delta: evaluation.delta,
                  cases: evaluation.cases,
                  passed: false,
                  source: "preflight",
                  reason: rejected.reason,
                },
                retiredReason: rejected.reason,
              })
              .catch(() => undefined);
          }
          for (const rule of [...upsert.created, ...upsert.reinforced]) {
            writes.push({ kind: "rule", id: rule.id });
            await auditLearning({
              action: "rule.proposed",
              target: rule.id,
              title: rule.trigger,
              reason: "objective evidence " + rule.evidence,
            });
            await ctx.improvements
              .record(botId, {
                kind: "rule",
                targetId: rule.id,
                title: rule.trigger,
                sourceTurnIds: [turnId],
                status: rule.status === "materialized" ? "active" : "trial",
                evaluation: {
                  ...evaluation,
                  source: evaluation.groundedByEvidence ? "model" : "replay",
                },
              })
              .catch(() => undefined);
          }
          // 已处于试用期的规则可能在这次复盘中累计到第二次证据，立即尝试物化。
          await materializeRules();
        }
      }
    }
    if (config.rules && (result?.preferences.length ?? 0) > 0) {
      const draft = result!.preferences[0]!;
      const candidateText = draft.text;
      const evidence = firstValidEvidence(draft.evidence, sourceText);
      const evaluation = evaluateCaseReplay(
        fixtures,
        activeBehaviorTexts,
        candidateText,
        gateOptionsFor(evidence),
      );
      if (!evaluation.passed) {
        const reason = "replay: " + (evaluation.reason ?? "rejected");
        ctx.logger?.({
          event: "web.learning.preflight_rejected",
          botId,
          turnId,
          kind: "preference",
          reason,
        });
        await ctx.improvements
          .record(botId, {
            kind: "preference",
            targetId: rejectedTargetId("preference", turnId, candidateText),
            title: draft.text,
            sourceTurnIds: [turnId],
            status: "rejected",
            evaluation: {
              ...evaluation,
              source: evaluation.groundedByEvidence ? "model" : "replay",
            },
            retiredReason: reason,
          })
          .catch(() => undefined);
      } else {
        const upsert = await ctx.learningPreferences
          .upsert(botId, [draft], turnId, { sourceText, fixtures })
          .catch(() => null);
        if (upsert) {
          for (const rejected of upsert.rejected) {
            ctx.logger?.({
              event: "web.learning.preflight_rejected",
              botId,
              turnId,
              kind: "preference",
              reason: rejected.reason,
            });
            await ctx.improvements
              .record(botId, {
                kind: "preference",
                targetId: rejectedTargetId(
                  "preference",
                  turnId,
                  rejected.text ?? candidateText,
                ),
                title: rejected.text || draft.text,
                sourceTurnIds: [turnId],
                status: "rejected",
                evaluation: {
                  before: evaluation.before,
                  after: evaluation.after,
                  delta: evaluation.delta,
                  cases: evaluation.cases,
                  passed: false,
                  source: "preflight",
                  reason: rejected.reason,
                },
                retiredReason: rejected.reason,
              })
              .catch(() => undefined);
          }
          for (const preference of [...upsert.created, ...upsert.reinforced]) {
            writes.push({ kind: "preference", id: preference.id });
            await auditLearning({
              action: "preference.proposed",
              target: preference.id,
              title: preference.text,
              reason: "user correction " + preference.evidence,
            });
            await ctx.improvements
              .record(botId, {
                kind: "preference",
                targetId: preference.id,
                title: preference.text,
                sourceTurnIds: [turnId],
                status: preference.successes >= 3 ? "active" : "trial",
                evaluation: {
                  ...evaluation,
                  source: evaluation.groundedByEvidence ? "model" : "replay",
                },
              })
              .catch(() => undefined);
          }
        }
      }
    }
    if (config.rules) {
      const [rulesNow, preferencesNow] = await Promise.all([
        ctx.learningRules.list(botId).catch(() => []),
        ctx.learningPreferences.list(botId).catch(() => []),
      ]);
      await syncImprovementLedger({
        botId,
        ledger: ctx.improvements,
        rules: rulesNow,
        preferences: preferencesNow,
      }).catch(() => undefined);
    }
    if ((result?.written.length ?? 0) > 0) {
      await ctx.refreshKnowledgeSummary(botId);
      ctx.retrievalCache.invalidate();
    }

    // 落 AI 诊断记录：判定、双向路由、写入清单、用量、自评都集中在此。
    const finalDepth = routes.some((route) => route.from === "deep" && route.to === "light")
      ? "light"
      : decision.depth;
    const diagnosis = makeDiagnosis({
      turnId,
      botId,
      at: Date.now(),
      depth: finalDepth,
      metrics: light.metrics,
      routes,
      ...(selfAssessment ? { selfAssessment } : {}),
      writes,
      usage,
    });
    await ctx.diagnosis.write(diagnosis).catch(() => undefined);
    await ctx.diagnosis.appendLog(botId, {
      event: "diagnosis.done",
      turnId,
      depth: finalDepth,
      verdict: diagnosis.verdict,
      routes: routes.length,
    });
    ctx.logger?.({
      event: "web.learning.reflect.done",
      botId,
      turnId,
      depth: finalDepth,
      verdict: diagnosis.verdict,
      written: result?.written.length ?? 0,
      skipped: result?.skipped.length ?? 0,
    });
  } catch (error) {
    // 新回合抢占导致的取消：不要把条目标记为已完成，留给下次空闲重试。
    if (signal.aborted) throw error;
    await ctx.learning
      .audit(botId, {
        turnId,
        action: "reflect.error",
        reason: error instanceof Error ? error.message : String(error),
      })
      .catch(() => undefined);
    ctx.logger?.({
      event: "web.learning.reflect.error",
      botId,
      turnId,
      error: error instanceof Error ? error.message : String(error),
    });
    // 让外层 Worker 记录失败并退避重试；取消以外的错误不能当作已处理。
    throw error;
  }
}

/**
 * 新用户回合进入时，撤销尚未执行的主动建议条目。
 * 主动思考是机会型任务，不能跨用户回合排队，否则会抢到旧上下文里的模型调用。
 */
async function dropPendingSuggestions(ctx: Ctx, botId: string): Promise<void> {
  const items = await ctx.consolidation.list(botId).catch(() => []);
  const ids = items
    .filter((item) => item.type === "suggest" && item.status !== "dead")
    .map((item) => item.id);
  if (ids.length > 0) await ctx.consolidation.remove(botId, ids);
}

export const consolidationRunner = {
  /** Turn 结束：Bot 可能改了记忆文件 → 刷新缓存 + git commit（一次 Turn 一个 commit） */
  async afterTurnMemory(this: Ctx, state: ConversationState, turn: TurnView): Promise<void> {
    const botId = state.record.botId;
    await this.memory
      .commit(
        botId,
        "turn: " +
          (turn.user.content.split("\n")[0].trim() ||
            turn.user.attachments?.[0]?.name ||
            "附件").slice(0, 120),
      )
      .catch(() => undefined);
    this.memoryCache.set(botId, await this.registry.readMemory(botId));
  },

  /** 在线只落队列：回合事件 +（用户明确记住时）事实提取请求 */
  async enqueueConsolidation(this: Ctx, state: ConversationState, turn: TurnView): Promise<void> {
    // 委派/后台 Turn 不进入目标 Bot 的长期记忆整合
    if (turn.forwardedTo || turn.forwardedBy) return;
    // 编码执行手的完整过程只存在 code-agents/<botId>/runs/*.log，never 进这里：
    // 这里只处理 turn.user.content（用户输入），且只入队非 internal 的 Turn。
    // 所以「只有输入输出进 Bot，执行细节不进记忆」是结构性保证，不靠约定。
    if (turn.internal) return;
    const text = turn.user.content?.trim();
    if (!text) return;
    const botId = state.record.botId;
    const occurredAt = new Date(turn.user.createdAt).toISOString();
    try {
      await this.consolidation.enqueue(botId, {
        type: "turn",
        payload: {
          userContent: text,
          userMessageId: turn.user.id,
          occurredAt,
          topic: state.sessionState?.currentTopic ?? "",
        },
      });
      if (hasRememberCue(text)) {
        await this.consolidation.enqueue(botId, {
          type: "remember",
          payload: { userText: text, userMessageId: turn.user.id, observedAt: occurredAt },
        });
      }
    } catch (error) {
      this.logger?.({
        event: "web.consolidation.enqueue_error",
        botId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /** 回合结束后入队复盘；只有值得学或需要回收召回效果的 Turn 才进队列 */
  async enqueueReflect(
    this: Ctx,
    state: ConversationState,
    trace: TurnTrace,
  ): Promise<void> {
    if (this.isClosing()) return;
    const config: LearningConfig = await this.learningConfig
      .read(state.record.botId)
      .catch(() => ({ ...DEFAULT_LEARNING_CONFIG }));
    if (!config.knowledge) return;
    if (
      (trace.lessons?.length ?? 0) === 0 &&
      (trace.rules?.length ?? 0) === 0 &&
      !shouldReflect(trace)
    ) {
      return;
    }
    try {
      // 同一 trace 可能因用户重跑/纠正被再次入队；已有待处理条目时不再重复排。
      const existing = await this.consolidation.list(state.record.botId).catch(() => []);
      if (
        existing.some(
          (item) =>
            item.type === "reflect" &&
            item.status !== "dead" &&
            (item.payload as { turnId?: unknown }).turnId === trace.turnId,
        )
      ) {
        return;
      }
      await this.consolidation.enqueue(state.record.botId, {
        type: "reflect",
        payload: { turnId: trace.turnId },
      });
      this.scheduleConsolidation(state);
    } catch (error) {
      this.logger?.({
        event: "web.learning.reflect_queue_error",
        botId: state.record.botId,
        turnId: trace.turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /** 空闲时触发整合；有回合在跑时留到下一次 */
  scheduleConsolidation(this: Ctx, state: ConversationState): void {
    if (this.isClosing()) return;
    if (state.consolidation) {
      state.consolidationPending = true;
      return;
    }
    if (state.consolidationTimer) return;
    state.consolidationTimer = setTimeout(() => {
      state.consolidationTimer = null;
      const botId = state.record.botId;
      // 先消费既有队列（复盘优先），再入队主动思考，避免抢走同一个模型回复。
      void consolidate(this, botId).finally(() => {
        if (this.isClosing()) return;
        // 主 Bot 是思考中心：子 Bot 的回合结束后也只唤醒主 Bot 的主动思考。
        const main = this.states.get(DEFAULT_BOT_ID);
        if (!main) return;
        // 主动思考入队后不再立即再排一轮 consolidation：否则刚入队的 suggest 被
        // 下一轮立刻消费、isDue 又为真再入队，形成每 250ms 一次的无限自我循环，
        // 持续吃 CPU 并挤占主对话资源。留到下一次回合结束/空闲调度再处理即可。
        void enqueueProactiveIfDue(this, main).catch(() => undefined);
      });
    }, 250);
    state.consolidationTimer.unref?.();
  },

  /** 新回合开始：让出资源给主对话，未处理条目留给下次空闲 */
  preemptConsolidation(this: Ctx, state: ConversationState): void {
    state.consolidationController?.abort();
    if (state.consolidationTimer) {
      clearTimeout(state.consolidationTimer);
      state.consolidationTimer = null;
    }
    // 任意 Bot 开始新回合都撤销主 Bot 的待执行主动建议；旧上下文不该再触发通知。
    const botIds = new Set([state.record.botId, DEFAULT_BOT_ID]);
    for (const id of botIds) void dropPendingSuggestions(this, id).catch(() => undefined);
  },

  /**
   * 后台自进化 Worker：定期扫描真实使用轨迹，不依赖用户新提问：
   * - 同步规则/偏好/技能的真实效果到改进账本；
   * - 找出还没复盘过的失败/纠正/复杂/慢任务，入队补复盘（受每日预算约束）；
   * - 按账本净收益自动撤下负收益的规则/偏好/技能。
   */
  async runSelfImprovementSweep(this: Ctx): Promise<{
    scannedBots: number;
    enqueued: number;
    reaped: number;
  }> {
    const summary = { scannedBots: 0, enqueued: 0, reaped: 0 };
    for (const state of this.states.values()) {
      if (this.isClosing()) break;
      const botId = state.record.botId;
      if (this.hasOwnRunningTurn(state)) continue;
      const config: LearningConfig = await this.learningConfig
        .read(botId)
        .catch(() => ({ ...DEFAULT_LEARNING_CONFIG }));
      if (!config.knowledge) continue;
      summary.scannedBots += 1;
      try {
        const [rules, preferences, outcomes, traces, diagnoses, queue] = await Promise.all([
          this.learningRules.list(botId).catch(() => []),
          this.learningPreferences.list(botId).catch(() => []),
          this.learningSkillOutcomes.list(botId).catch(() => []),
          listTraces(this.learning, botId, 100).catch(() => []),
          this.diagnosis.list(botId, 200).catch(() => []),
          this.consolidation.list(botId).catch(() => []),
        ]);
        await syncImprovementLedger({
          botId,
          ledger: this.improvements,
          rules,
          preferences,
          skillOutcomes: Object.fromEntries(outcomes.map((outcome) => [outcome.skill, outcome])),
        }).catch(() => undefined);
        const ledger = await this.improvements.list(botId, 200).catch(() => []);
        const analyzedTurnIds = new Set(diagnoses.map((diagnosis) => diagnosis.turnId));
        const scan = scanSelfImprovement({ traces, analyzedTurnIds, ledger });
        const reapedHere = await reapNegativeFor(this, state).catch(() => 0);
        summary.reaped += reapedHere;
        const existingReflect = new Set(
          queue
            .filter((item) => item.type === "reflect")
            .map((item) => (item.payload as { turnId?: unknown }).turnId)
            .filter((turnId): turnId is string => typeof turnId === "string"),
        );
        let enqueuedHere = 0;
        for (const turnId of scan.unprocessedTurnIds) {
          if (existingReflect.has(turnId)) continue;
          try {
            await this.consolidation.enqueue(botId, {
              type: "reflect",
              payload: { turnId },
            });
            existingReflect.add(turnId);
            enqueuedHere += 1;
          } catch (error) {
            this.logger?.({
              event: "web.learning.worker_enqueue_error",
              botId,
              turnId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        summary.enqueued += enqueuedHere;
        this.logger?.({
          event: "web.learning.worker_scan",
          botId,
          ...scan.metrics,
          enqueued: enqueuedHere,
          reaped: reapedHere,
        });
        const hasDueReflect =
          enqueuedHere > 0 ||
          queue.some(
            (item) =>
              item.type === "reflect" && dueConsolidationItems([item]).length > 0,
          );
        if (hasDueReflect) this.scheduleConsolidation(state);
      } catch (error) {
        this.logger?.({
          event: "web.learning.worker_error",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return summary;
  },

  /** 把生效事实投影到 MEMORY.md 的宿主块；块外的手写笔记原样保留 */
  async syncMemoryProjection(this: Ctx, state: ConversationState): Promise<void> {
    const botId = state.record.botId;
    const current = await this.registry.readMemory(botId);
    const next = applyFactProjection(current, state.facts);
    if (next === current) return;
    await this.registry.writeMemory(botId, next);
    this.memoryCache.set(botId, next);
  },
};

export type ConsolidationRunner = {
  [K in keyof typeof consolidationRunner]: (
    ...args: Parameters<(typeof consolidationRunner)[K]>
  ) => ReturnType<(typeof consolidationRunner)[K]>;
};
