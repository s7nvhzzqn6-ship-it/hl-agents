import type { LearningPreference } from "./learning-preferences.ts";
import type { LearningRule } from "./learning-rules.ts";
import type { SkillOutcome } from "./learning-skill-outcomes.ts";
import type { TurnTrace } from "./learning.ts";
import type {
  ImprovementEntry,
  ImprovementKind,
  ImprovementLedgerStore,
  ImprovementTrial,
} from "./improvement-ledger.ts";
import { shouldReflect } from "./learning-reflect.ts";
import { taskOutcomeOf } from "./learning-outcome.ts";
import { learningTokens } from "./learning-relevance.ts";

/**
 * 后台自进化 Worker 的纯扫描逻辑：
 * 定期从真实轨迹里找出「还没复盘过的失败/纠正/复杂任务」，并给出应自动撤下的负收益改进。
 * 它不调用模型、不依赖用户提问；真正的复盘由 consolidation 队列执行并受每日预算约束。
 */

export const WORKER_LOOKBACK_DAYS = 7;
export const WORKER_MAX_UNPROCESSED = 20;
export const SLOW_TURN_MS = 60_000;
export const HEAVY_TURN_STEPS = 12;
export const HEAVY_TURN_TOOL_CALLS = 10;
export const NEGATIVE_REAP_MIN_FAILURES = 3;

export interface SelfImprovementMetrics {
  traces: number;
  failures: number;
  corrections: number;
  slowTurns: number;
  heavyTurns: number;
  unprocessed: number;
  negative: number;
}

export interface NegativeImprovementDecision {
  entry: ImprovementEntry;
  reason: string;
}

export interface SelfImprovementScan {
  unprocessedTurnIds: string[];
  negative: NegativeImprovementDecision[];
  metrics: SelfImprovementMetrics;
}

export interface SelfImprovementScanInput {
  traces: readonly TurnTrace[];
  /** 已有诊断记录的 turnId；有诊断说明这一轮已经走过复盘/快筛链路 */
  analyzedTurnIds: ReadonlySet<string>;
  ledger: readonly ImprovementEntry[];
  now?: Date;
}

/** 负收益判定：试用/生效中的改进，至少失败 3 次且失败多于成功，即净值为负。 */
export function negativeImprovements(
  entries: readonly ImprovementEntry[],
): NegativeImprovementDecision[] {
  const out: NegativeImprovementDecision[] = [];
  for (const entry of entries) {
    if (entry.status !== "trial" && entry.status !== "active") continue;
    if (entry.kind === "knowledge") continue;
    const trial = entry.trial;
    if (!trial) continue;
    if (trial.failures < NEGATIVE_REAP_MIN_FAILURES) continue;
    if (trial.failures <= trial.successes || trial.netScore >= 0) continue;
    out.push({
      entry,
      reason: `negative net score (success ${trial.successes} / failure ${trial.failures})`,
    });
  }
  return out;
}

export function scanSelfImprovement(input: SelfImprovementScanInput): SelfImprovementScan {
  const nowMs = (input.now ?? new Date()).getTime();
  const cutoff = nowMs - WORKER_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  let failures = 0;
  let corrections = 0;
  let slowTurns = 0;
  let heavyTurns = 0;
  const unprocessedTurnIds: string[] = [];

  for (const trace of input.traces) {
    const endedAt = trace.endedAt ?? trace.startedAt;
    const inWindow = endedAt >= cutoff;
    if (taskOutcomeOf(trace) === "failure") failures += 1;
    if ((trace.corrections?.length ?? 0) > 0 || (trace.correctionInstructions?.length ?? 0) > 0) {
      corrections += 1;
    }
    const slow = trace.durationMs >= SLOW_TURN_MS;
    const heavy =
      trace.steps >= HEAVY_TURN_STEPS ||
      trace.toolCalls >= HEAVY_TURN_TOOL_CALLS ||
      trace.signals.includes("budget_steps") ||
      trace.signals.includes("budget_tools");
    if (slow) slowTurns += 1;
    if (heavy) heavyTurns += 1;
    if (
      inWindow &&
      !input.analyzedTurnIds.has(trace.turnId) &&
      (shouldReflect(trace) || slow || heavy) &&
      unprocessedTurnIds.length < WORKER_MAX_UNPROCESSED
    ) {
      unprocessedTurnIds.push(trace.turnId);
    }
  }

  const negative = negativeImprovements(input.ledger);
  return {
    unprocessedTurnIds,
    negative,
    metrics: {
      traces: input.traces.length,
      failures,
      corrections,
      slowTurns,
      heavyTurns,
      unprocessed: unprocessedTurnIds.length,
      negative: negative.length,
    },
  };
}

/**
 * 近期相关轨迹摘要：把同类失败/纠正/工具错误交给模型一起看，
 * 让它判断是重复模式还是偶发问题，而不是只根据单轮轨迹发挥。
 */
export function relatedTracesDigest(
  traces: readonly TurnTrace[],
  current: TurnTrace,
  options: { now?: Date; limit?: number; lookbackDays?: number } = {},
): string {
  const nowMs = (options.now ?? new Date()).getTime();
  const cutoff = nowMs - (options.lookbackDays ?? 7) * 24 * 60 * 60 * 1000;
  const limit = Math.max(1, options.limit ?? 3);
  const currentTools = new Set(current.tools.map((tool) => tool.name));
  const currentTokens = learningTokens(
    [
      current.user,
      ...(current.corrections ?? []),
      ...(current.correctionInstructions ?? []),
      ...current.tools.map((tool) => tool.summary ?? ""),
    ].join(" "),
  );
  const scored: Array<{ item: TurnTrace; score: number }> = [];
  for (const item of traces) {
    if (item.turnId === current.turnId) continue;
    const endedAt = item.endedAt ?? item.startedAt;
    if (endedAt < cutoff) continue;
    let score = 0;
    for (const tool of item.tools) {
      if (currentTools.has(tool.name)) score += 2;
    }
    for (const signal of item.signals) {
      if (current.signals.includes(signal)) score += 1;
    }
    const tokens = learningTokens(
      [
        item.user,
        ...(item.corrections ?? []),
        ...(item.correctionInstructions ?? []),
        ...item.tools.map((tool) => tool.summary ?? ""),
      ].join(" "),
    );
    let overlap = 0;
    for (const token of tokens) {
      if (currentTokens.has(token)) {
        overlap += 1;
        if (overlap >= 5) break;
      }
    }
    score += overlap;
    if (
      taskOutcomeOf(item) === "failure" ||
      (item.corrections?.length ?? 0) > 0 ||
      (item.correctionInstructions?.length ?? 0) > 0
    ) {
      score += 1;
    }
    if (score < 1) continue;
    scored.push({ item, score });
  }
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      (right.item.endedAt ?? right.item.startedAt) - (left.item.endedAt ?? left.item.startedAt),
  );
  return scored
    .slice(0, limit)
    .map(({ item }) => {
      const failedTools = item.tools
        .filter((tool) => tool.state === "error")
        .slice(0, 2)
        .map(
          (tool) =>
            tool.name +
            (tool.errorCode ? "(" + tool.errorCode + ")" : "") +
            (tool.summary ? ":" + tool.summary.replace(/\s+/g, " ").slice(0, 100) : ""),
        )
        .join("、");
      const parts = [
        "- [" + item.turnId + "]",
        "状态=" + item.status,
        "耗时=" + Math.round((item.durationMs || 0) / 1000) + "s",
        "步数=" + item.steps,
        "工具=" + item.toolCalls,
        "用户：" + item.user.replace(/\s+/g, " ").slice(0, 160),
      ];
      if (item.corrections?.length) {
        parts.push("纠正：" + item.corrections.join(" / ").slice(0, 160));
      }
      if (item.correctionInstructions?.length) {
        parts.push("纠正要求：" + item.correctionInstructions.join(" / ").slice(0, 200));
      }
      if (failedTools) parts.push("失败工具：" + failedTools.slice(0, 240));
      return parts.join(" ");
    })
    .join("\n");
}

const PAST_ACTION_RE =
  /\b(?:ndclish|ndopencli|adr-en|adr|opcli|ndshell|npr|nzt|nr\s+exec|mdrun|python3?|node|bash\s+scripts\/|pre\.sh|run_\d+\.sh|curl)\b/;

/**
 * 从最近成功轨迹里找同类任务，输出上次的步数与关键步骤。
 * 目的：越用越熟——再次做同类任务时直接复用上次成功路径，而不是从头探索。
 * 只取 done 轨迹；失败/中止轮次容易带偏，不在此推荐。
 */
export function similarRunsDigest(
  traces: readonly TurnTrace[],
  query: string,
  options: { limit?: number; lookbackDays?: number; now?: Date } = {},
): string {
  const nowMs = (options.now ?? new Date()).getTime();
  const cutoff = nowMs - (options.lookbackDays ?? 30) * 24 * 60 * 60 * 1000;
  const limit = Math.max(1, options.limit ?? 2);
  const queryTokens = learningTokens(query);
  if (queryTokens.size === 0) return "";
  const scored: Array<{ item: TurnTrace; score: number }> = [];
  for (const item of traces) {
    if (item.status !== "done" || item.toolCalls < 3) continue;
    const endedAt = item.endedAt ?? item.startedAt;
    if (endedAt < cutoff) continue;
    const tokens = learningTokens(item.user + " " + item.assistant.slice(0, 400));
    let overlap = 0;
    for (const token of queryTokens) {
      if (tokens.has(token)) {
        overlap += 1;
        if (overlap >= 6) break;
      }
    }
    if (overlap < 2) continue;
    scored.push({ item, score: overlap + Math.min(3, item.toolCalls / 12) });
  }
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      (right.item.endedAt ?? right.item.startedAt) - (left.item.endedAt ?? left.item.startedAt),
  );
  return scored
    .slice(0, limit)
    .map(({ item }) => {
      const compact = (text: string, max: number): string => {
        const oneLine = text.replace(/\s+/g, " ").trim();
        return oneLine.length <= max ? oneLine : oneLine.slice(0, max - 1) + "…";
      };
      const actionTools = item.tools.filter(
        (tool) => tool.state === "done" && tool.summary && PAST_ACTION_RE.test(tool.summary),
      );
      const sourceTools =
        actionTools.length > 0
          ? actionTools
          : item.tools.filter((tool) => tool.state === "done" && tool.summary);
      const seen = new Set<string>();
      const steps: string[] = [];
      for (const tool of sourceTools.slice(-8)) {
        const line = compact(tool.summary ?? "", 140);
        if (!line || seen.has(line)) continue;
        seen.add(line);
        steps.push(line);
        if (steps.length >= 4) break;
      }
      const stepCount = Math.max(item.steps, item.toolCalls);
      const lines = [
        "- 上次同类任务（约 " +
          stepCount +
          " 步完成，用时 " +
          Math.round((item.durationMs || 0) / 1000) +
          "s）：" +
          compact(item.user, 160),
      ];
      if (steps.length > 0) lines.push("  关键步骤：" + steps.join("；"));
      if (item.assistant.trim()) lines.push("  结论：" + compact(item.assistant, 220));
      return lines.join("\n");
    })
    .join("\n");
}

const IMPROVEMENT_KIND_LABEL: Record<string, string> = {
  rule: "规则",
  preference: "偏好",
  skill: "技能",
  knowledge: "知识",
};

/** 近期被拒绝/回滚的改进摘要，供复盘模型避免重复之前的失败尝试。 */
export function improvementFeedbackDigest(
  entries: readonly ImprovementEntry[],
  limit = 8,
): string {
  return entries
    .filter((entry) => entry.status === "rejected" || entry.status === "rolled_back")
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, Math.max(1, limit))
    .map((entry) => {
      const reason = (entry.retiredReason ?? entry.evaluation?.reason ?? "")
        .replace(/\s+/g, " ")
        .slice(0, 200);
      const tag = entry.status === "rejected" ? "已拒绝" : "已回滚";
      return (
        "- " +
        (IMPROVEMENT_KIND_LABEL[entry.kind] ?? entry.kind) +
        "「" +
        entry.title.slice(0, 120) +
        "」" +
        tag +
        (reason ? "：" + reason : "")
      );
    })
    .join("\n");
}

export type ImprovementSyncKind = ImprovementKind;

export interface SyncImprovementLedgerInput {
  botId: string;
  ledger: Pick<ImprovementLedgerStore, "list" | "record" | "patch">;
  rules?: readonly Pick<
    LearningRule,
    "id" | "trigger" | "action" | "status" | "successes" | "failures" | "evidence" | "sourceTurns"
  >[];
  preferences?: readonly Pick<
    LearningPreference,
    "id" | "text" | "status" | "successes" | "failures" | "evidence" | "sourceTurns"
  >[];
  skillOutcomes?: Readonly<Record<string, Pick<SkillOutcome, "successes" | "failures" | "status">>>;
}

function trialOf(successes: number, failures: number): Omit<ImprovementTrial, "startedAt"> {
  return {
    successes: Math.max(0, Math.floor(successes)),
    failures: Math.max(0, Math.floor(failures)),
    netScore: Math.max(0, Math.floor(successes)) - Math.max(0, Math.floor(failures)),
  };
}

function ruleLedgerStatus(rule: Pick<LearningRule, "status">): "trial" | "active" | "rolled_back" {
  if (rule.status === "materialized") return "active";
  if (rule.status === "retired") return "rolled_back";
  return "trial";
}

function preferenceLedgerStatus(
  preference: Pick<LearningPreference, "status" | "successes">,
): "trial" | "active" | "rolled_back" {
  if (preference.status === "retired") return "rolled_back";
  return preference.successes >= 3 ? "active" : "trial";
}

/**
 * 把规则/偏好/技能的真实统计同步进改进账本，保证账本里的状态、试用净收益与存储一致。
 * 账本缺失的旧条目会自动补建；不存在的技能账本不强行补建。
 */
export async function syncImprovementLedger(input: SyncImprovementLedgerInput): Promise<void> {
  const entries = await input.ledger.list(input.botId, 240).catch(() => []);
  const existing = new Map(entries.map((entry) => [entry.kind + ":" + entry.targetId, entry]));

  for (const rule of input.rules ?? []) {
    const key = "rule:" + rule.id;
    const existingEntry = existing.get(key);
    const status = ruleLedgerStatus(rule);
    const trial = trialOf(rule.successes, rule.failures);
    if (!existingEntry) {
      const created = await input.ledger
        .record(input.botId, {
          kind: "rule",
          targetId: rule.id,
          title: rule.trigger,
          sourceTurnIds: rule.sourceTurns,
          status,
          trial,
        })
        .catch(() => null);
      if (created) existing.set(key, created);
      continue;
    }
    await input.ledger
      .patch(input.botId, "rule", rule.id, {
        status,
        trial,
        ...(status === "rolled_back" && !existingEntry.retiredReason
          ? { retiredReason: "rule retired" }
          : {}),
      })
      .catch(() => undefined);
  }

  for (const preference of input.preferences ?? []) {
    const key = "preference:" + preference.id;
    const existingEntry = existing.get(key);
    const status = preferenceLedgerStatus(preference);
    const trial = trialOf(preference.successes, preference.failures);
    if (!existingEntry) {
      const created = await input.ledger
        .record(input.botId, {
          kind: "preference",
          targetId: preference.id,
          title: preference.text,
          sourceTurnIds: preference.sourceTurns,
          status,
          trial,
        })
        .catch(() => null);
      if (created) existing.set(key, created);
      continue;
    }
    await input.ledger
      .patch(input.botId, "preference", preference.id, {
        status,
        trial,
        ...(status === "rolled_back" && !existingEntry.retiredReason
          ? { retiredReason: "preference retired" }
          : {}),
      })
      .catch(() => undefined);
  }

  for (const [skill, outcome] of Object.entries(input.skillOutcomes ?? {})) {
    const existingEntry = existing.get("skill:" + skill);
    if (!existingEntry) continue;
    const status =
      outcome.status === "retired"
        ? "rolled_back"
        : existingEntry.status === "rolled_back"
          ? "rolled_back"
          : outcome.failures === 0 && outcome.successes >= 3
            ? "active"
            : "trial";
    await input.ledger
      .patch(input.botId, "skill", skill, {
        status,
        trial: trialOf(outcome.successes, outcome.failures),
        ...(status === "rolled_back" && !existingEntry.retiredReason
          ? { retiredReason: `skill outcomes degraded (success ${outcome.successes} / failure ${outcome.failures})` }
          : {}),
      })
      .catch(() => undefined);
  }
}

export interface ReapNegativeDeps {
  rules?: Pick<LearningRuleStoreLike, "list" | "retire">;
  preferences?: Pick<LearningPreferenceStoreLike, "retire">;
  ledger: Pick<ImprovementLedgerStore, "patch">;
  /** 已物化到 SOUL 的规则需要从受管区块移除 */
  removeSoulRule?: (rule: LearningRule) => Promise<boolean>;
  /** 自升级技能需要回滚到上一快照 */
  rollbackSkill?: (name: string) => Promise<unknown>;
  /** 回滚成功后标记技能升级记录，避免下一轮再次回滚 */
  markSkillRolledBack?: (name: string) => Promise<void>;
  audit?: (record: {
    action: "rule.retire" | "preference.retire" | "skill.rollback";
    target?: string;
    title?: string;
    reason?: string;
  }) => Promise<void>;
}

interface LearningRuleStoreLike {
  list(botId: string): Promise<LearningRule[]>;
  retire(botId: string, id: string): Promise<boolean>;
}

interface LearningPreferenceStoreLike {
  retire(botId: string, id: string): Promise<boolean>;
}

export interface ReapedImprovement {
  kind: ImprovementKind;
  targetId: string;
  reason: string;
}

/**
 * 按账本净收益自动撤下负收益改进：
 * 规则/偏好直接退役（物化规则同时从 SOUL 受管区块移除），技能回滚上一快照。
 * 任一步失败时保留原状态，不写审计，等待下一轮重试。
 */
export async function reapNegativeImprovements(
  botId: string,
  decisions: readonly NegativeImprovementDecision[],
  deps: ReapNegativeDeps,
): Promise<ReapedImprovement[]> {
  const reaped: ReapedImprovement[] = [];
  for (const decision of decisions) {
    const { entry, reason } = decision;
    try {
      if (entry.kind === "rule") {
        if (!deps.rules) continue;
        const rule = (await deps.rules.list(botId)).find((item) => item.id === entry.targetId);
        if (!rule || rule.status === "retired") continue;
        const retired = await deps.rules.retire(botId, rule.id);
        if (!retired) continue;
        if (rule.status === "materialized" && deps.removeSoulRule) {
          await deps.removeSoulRule(rule).catch(() => undefined);
        }
        await deps.ledger
          .patch(botId, "rule", rule.id, { status: "rolled_back", retiredReason: reason })
          .catch(() => undefined);
        await deps.audit?.({
          action: "rule.retire",
          target: rule.id,
          title: rule.trigger,
          reason,
        }).catch(() => undefined);
        reaped.push({ kind: "rule", targetId: rule.id, reason });
        continue;
      }
      if (entry.kind === "preference") {
        if (!deps.preferences) continue;
        const retired = await deps.preferences.retire(botId, entry.targetId);
        if (!retired) continue;
        await deps.ledger
          .patch(botId, "preference", entry.targetId, { status: "rolled_back", retiredReason: reason })
          .catch(() => undefined);
        await deps.audit?.({
          action: "preference.retire",
          target: entry.targetId,
          title: entry.title,
          reason,
        }).catch(() => undefined);
        reaped.push({ kind: "preference", targetId: entry.targetId, reason });
        continue;
      }
      if (entry.kind === "skill") {
        if (!deps.rollbackSkill) continue;
        await deps.rollbackSkill(entry.targetId);
        await deps.markSkillRolledBack?.(entry.targetId).catch(() => undefined);
        await deps.ledger
          .patch(botId, "skill", entry.targetId, { status: "rolled_back", retiredReason: reason })
          .catch(() => undefined);
        await deps.audit?.({
          action: "skill.rollback",
          target: entry.targetId,
          title: entry.title,
          reason,
        }).catch(() => undefined);
        reaped.push({ kind: "skill", targetId: entry.targetId, reason });
      }
    } catch {
      // 撤下失败不阻塞其他条目；下一轮 Worker 扫描还会再次尝试。
    }
  }
  return reaped;
}
