import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_LEARNING_CALL_BUDGET,
  DEFAULT_LEARNING_TOKEN_BUDGET,
} from "./learning.ts";
import { CONCRETE_ACTION, clipText, hasInstructionOverride, normalizeRuleText } from "./learning-guard.ts";
import { learningRelevance, learningTokens } from "./learning-relevance.ts";
import { firstValidEvidence, matchCorrectionFixtures, replayRuleCandidate } from "./learning-eval.ts";
import type { CorrectionFixture } from "./learning.ts";
import { atomicWriteJson } from "@hl/harness";

/**
 * 试用期规则：先存在 learning/rules.json，按相关性注入动态上下文；
 * 连续成功应用后才物化到 SOUL 受管区块，失败自动淘汰。
 * 它比知识库更“像指令”，所以门槛更高：必须有客观重复证据。
 */

export type LearningRuleStatus = "probation" | "materialized" | "retired";

export interface LearningRule {
  id: string;
  trigger: string;
  action: string;
  /** 客观重复出现的次数（同一 trigger + action） */
  evidence: number;
  /** 注入后回合成功的次数；只是相关性，不是因果证明 */
  successes: number;
  failures: number;
  status: LearningRuleStatus;
  createdAt: string;
  lastAt: string;
  sourceTurns: string[];
  lastTurnId?: string;
}

export interface LearningRulesFile {
  version: 1;
  rules: LearningRule[];
  /** 自上次写 SOUL 以来的回合数；用于冷却，避免频繁破坏 prompt 前缀缓存 */
  turnsSinceSoulWrite: number;
  soulWrites: number;
  updatedAt: string;
}

export interface RuleDraft {
  trigger: string;
  action: string;
  /** 模型从来源轨迹原样摘录的原文依据；命中后可跳过固定词面门槛 */
  evidence?: string;
}

export interface RuleUpsertResult {
  created: LearningRule[];
  reinforced: LearningRule[];
  rejected: Array<{ trigger?: string; reason: string }>;
}

export interface LearningConfig {
  /** 是否允许沉淀 pitfall / runbook，并在后续回合召回 */
  knowledge: boolean;
  /** 是否允许生成、注入、物化试用规则 */
  rules: boolean;
  /** 是否允许把成功的 runbook 升级为自建技能，并继续改写该技能 */
  autoSkills: boolean;
  /** 每个 Bot 每天允许外环复盘的次数；-1 表示不限 */
  callBudget: number;
  /** 每个 Bot 每天允许外环复盘消耗的最大 token 数；-1 表示不限 */
  tokenBudget: number;
  /** 外环复盘使用的模型名；空字符串表示跟随 Bot 当前模型 */
  model: string;
}

export const DEFAULT_LEARNING_CONFIG: LearningConfig = {
  knowledge: true,
  rules: true,
  autoSkills: true,
  callBudget: DEFAULT_LEARNING_CALL_BUDGET,
  tokenBudget: DEFAULT_LEARNING_TOKEN_BUDGET,
  model: "",
};

/** -1 表示不限；其余值必须达到下限，避免误填 0 或 1 导致外环静默失效。 */
function normalizeBudget(value: unknown, min: number, fallback: number): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    (value === -1 || value >= min)
    ? Math.floor(value)
    : fallback;
}

function normalizeModel(value: unknown, fallback: string): string {
  return typeof value === "string" &&
    value.trim().length <= 120 &&
    !/[\r\n]/.test(value)
    ? value.trim()
    : fallback;
}

const MIN_TRIGGER = 4;
const MAX_TRIGGER = 120;
const MIN_ACTION = 8;
const MAX_ACTION = 240;
const MAX_RULES = 60;
const MAX_SOURCE_TURNS = 5;
const MAX_INJECT = 2;
const MAX_INJECT_TEXT = 600;
/** 规则与当前任务的匹配下限：命中触发词（权重 3）即达标，仅命中一个做法词（权重 1）不算相关。 */
const MIN_RELEVANCE_SCORE = 2;
const PROMOTE_EVIDENCE = 2;
const PROMOTE_SUCCESSES = 3;
const RETIRE_FAILURES = 3;
/** 超过该天数仍从未成功注入过的试用规则自动退役，防止过期规则长期占用预算。 */
export const RULE_STALE_RETIRE_DAYS = 45;
const MAX_RETIRED_TOMBSTONES = MAX_RULES;
/** 写 SOUL 的冷却回合数；首条规则不受限 */
export const SOUL_WRITE_COOLDOWN_TURNS = 10;

function emptyFile(now: Date): LearningRulesFile {
  return {
    version: 1,
    rules: [],
    turnsSinceSoulWrite: 0,
    soulWrites: 0,
    updatedAt: now.toISOString(),
  };
}

/** 退役条目保留为墓碑，超过上限裁掉最旧墓碑，避免无限增长。 */
function compactRetiredRules(file: LearningRulesFile, at: string): void {
  const retired = file.rules
    .filter((rule) => rule.status === "retired")
    .sort((left, right) => (Date.parse(right.lastAt) || 0) - (Date.parse(left.lastAt) || 0));
  if (retired.length <= MAX_RETIRED_TOMBSTONES) return;
  const drop = new Set(retired.slice(MAX_RETIRED_TOMBSTONES).map((rule) => rule.id));
  file.rules = file.rules.filter((rule) => !drop.has(rule.id));
  file.updatedAt = at;
}

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function ruleKey(rule: Pick<LearningRule, "trigger" | "action">): string {
  return normalizeRuleText(rule.trigger) + "|" + normalizeRuleText(rule.action);
}

function normalizeRule(raw: unknown): LearningRule | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<LearningRule>;
  const trigger = oneLine(item.trigger);
  const action = oneLine(item.action);
  if (!trigger || !action) return null;
  const status: LearningRuleStatus =
    item.status === "materialized" || item.status === "retired" ? item.status : "probation";
  return {
    id: typeof item.id === "string" && item.id ? item.id : "rule-" + randomUUID().slice(0, 8),
    trigger: trigger.slice(0, MAX_TRIGGER),
    action: action.slice(0, MAX_ACTION),
    evidence: Math.max(0, Math.floor(item.evidence ?? 0)),
    successes: Math.max(0, Math.floor(item.successes ?? 0)),
    failures: Math.max(0, Math.floor(item.failures ?? 0)),
    status,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
    lastAt: typeof item.lastAt === "string" ? item.lastAt : new Date().toISOString(),
    sourceTurns: Array.isArray(item.sourceTurns)
      ? item.sourceTurns.filter((turn): turn is string => typeof turn === "string").slice(-MAX_SOURCE_TURNS)
      : [],
    ...(typeof item.lastTurnId === "string" ? { lastTurnId: item.lastTurnId } : {}),
  };
}

export class LearningRuleStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string, options: { now?: () => Date } = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
  }

  file(botId: string): string {
    return path.join(this.botsRoot, botId, "learning", "rules.json");
  }

  async read(botId: string): Promise<LearningRulesFile> {
    try {
      const raw = JSON.parse(await readFile(this.file(botId), "utf8")) as Partial<LearningRulesFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.rules)) {
        return {
          version: 1,
          rules: raw.rules.map(normalizeRule).filter((rule): rule is LearningRule => Boolean(rule)),
          turnsSinceSoulWrite:
            typeof raw.turnsSinceSoulWrite === "number" && Number.isFinite(raw.turnsSinceSoulWrite)
              ? Math.max(0, Math.floor(raw.turnsSinceSoulWrite))
              : 0,
          soulWrites:
            typeof raw.soulWrites === "number" && Number.isFinite(raw.soulWrites)
              ? Math.max(0, Math.floor(raw.soulWrites))
              : 0,
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : this.now().toISOString(),
        };
      }
    } catch {
      // 首次使用或文件损坏：从空规则开始
    }
    return emptyFile(this.now());
  }

  /** 首次出现只建 probation 候选；同一规则再次出现才累计客观证据。 */
  async upsert(
    botId: string,
    drafts: readonly RuleDraft[],
    turnId: string,
    context?: { sourceText?: string; fixtures?: readonly CorrectionFixture[] },
  ): Promise<RuleUpsertResult> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const created: LearningRule[] = [];
      const reinforced: LearningRule[] = [];
      const rejected: RuleUpsertResult["rejected"] = [];
      const at = this.now().toISOString();
      // 一次复盘最多沉淀一条规则，避免人格被一次任务刷屏。
      for (const draft of drafts.slice(0, 1)) {
        const trigger = oneLine(draft.trigger);
        const action = oneLine(draft.action);
        if (trigger.length < MIN_TRIGGER || trigger.length > MAX_TRIGGER) {
          rejected.push({ trigger, reason: "invalid trigger length" });
          continue;
        }
        if (action.length < MIN_ACTION || action.length > MAX_ACTION) {
          rejected.push({ trigger, reason: "invalid action length" });
          continue;
        }
        if (hasInstructionOverride(trigger + " " + action)) {
          rejected.push({ trigger, reason: "instruction-override text" });
          continue;
        }
        if (!CONCRETE_ACTION.test(action)) {
          rejected.push({ trigger, reason: "no concrete command or tool" });
          continue;
        }
        const key = normalizeRuleText(trigger) + "|" + normalizeRuleText(action);
        const existing = file.rules.find((rule) => ruleKey(rule) === key);
        if (existing) {
          if (existing.status === "retired") {
            rejected.push({ trigger, reason: "rule was retired" });
            continue;
          }
          // 同一回合被复盘重试时不重复累计证据；证据按不同 Turn 计。
          if (existing.lastTurnId === turnId) {
            rejected.push({ trigger, reason: "duplicate turn" });
            continue;
          }
          existing.evidence += 1;
          existing.lastAt = at;
          existing.lastTurnId = turnId;
          existing.sourceTurns = [...new Set([...existing.sourceTurns, turnId])].slice(-MAX_SOURCE_TURNS);
          reinforced.push(existing);
          continue;
        }
        const liveCount = file.rules.filter((rule) => rule.status !== "retired").length;
        if (liveCount >= MAX_RULES) {
          rejected.push({ trigger, reason: "rule store limit reached" });
          continue;
        }
        const evidenceSource =
          context?.sourceText ??
          (context?.fixtures ?? [])
            .map((fixture) => fixture.query + "\n" + fixture.correction)
            .join("\n");
        const evidence = firstValidEvidence(draft.evidence, evidenceSource);
        if (context?.sourceText) {
          if (!evidence) {
            const replay = replayRuleCandidate(trigger, action, context.sourceText);
            if (!replay.ok) {
              rejected.push({ trigger, reason: "replay: " + (replay.reason ?? "rejected") });
              continue;
            }
          }
        } else if (context?.fixtures?.length) {
          if (!evidence && matchCorrectionFixtures(trigger + " " + action, context.fixtures).length === 0) {
            rejected.push({ trigger, reason: "replay: no matching correction fixture" });
            continue;
          }
        }
        const rule: LearningRule = {
          id: "rule-" + randomUUID().slice(0, 8),
          trigger,
          action,
          evidence: 1,
          successes: 0,
          failures: 0,
          status: "probation",
          createdAt: at,
          lastAt: at,
          sourceTurns: [turnId],
          lastTurnId: turnId,
        };
        file.rules.push(rule);
        created.push(rule);
      }
      compactRetiredRules(file, at);
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return { created, reinforced, rejected };
    });
  }

  /** 自动清理：长期（45 天）从未成功使用过的试用规则退役，并裁剪过旧墓碑。 */
  async revalidate(botId: string): Promise<string[]> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const nowMs = this.now().getTime();
      const cutoff = RULE_STALE_RETIRE_DAYS * 24 * 60 * 60 * 1000;
      const at = this.now().toISOString();
      const retired: string[] = [];
      for (const rule of file.rules) {
        if (rule.status !== "probation" || rule.successes > 0) continue;
        const last = Date.parse(rule.lastAt) || Date.parse(rule.createdAt) || 0;
        if (last > 0 && nowMs - last >= cutoff) {
          rule.status = "retired";
          rule.lastAt = at;
          retired.push(rule.id);
        }
      }
      compactRetiredRules(file, at);
      if (retired.length > 0) {
        file.updatedAt = at;
        await atomicWriteJson(this.file(botId), file);
      }
      return retired;
    });
  }

  /**
   * 每处理一个回合调用一次：推进 SOUL 写入冷却，并结算本轮注入规则的成败。
   * 同一 Turn 对同一规则只计一次。
   */
  async recordOutcome(
    botId: string,
    turnId: string,
    ruleIds: readonly string[],
    outcome: "success" | "failure",
  ): Promise<LearningRulesFile> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const at = this.now().toISOString();
      file.turnsSinceSoulWrite += 1;
      const wanted = new Set(ruleIds);
      for (const rule of file.rules) {
        if (!wanted.has(rule.id) || rule.lastTurnId === turnId) continue;
        if (outcome === "success") rule.successes += 1;
        else rule.failures += 1;
        rule.lastTurnId = turnId;
        rule.lastAt = at;
        if (rule.failures >= RETIRE_FAILURES && rule.successes === 0) {
          rule.status = "retired";
        }
      }
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return file;
    });
  }

  /** 达到物化门槛的规则：客观重复 ≥2 且连续成功 ≥3、没有失败。 */
  async promotable(botId: string): Promise<LearningRule[]> {
    const file = await this.read(botId);
    return file.rules.filter(
      (rule) =>
        rule.status === "probation" &&
        rule.evidence >= PROMOTE_EVIDENCE &&
        rule.successes >= PROMOTE_SUCCESSES &&
        rule.failures <= 0,
    );
  }

  /** 首条规则可以立即写；之后必须等够冷却回合。 */
  canWriteSoul(file: LearningRulesFile): boolean {
    return file.soulWrites === 0 || file.turnsSinceSoulWrite >= SOUL_WRITE_COOLDOWN_TURNS;
  }

  async markMaterialized(botId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.serial(botId, async () => {
      const file = await this.read(botId);
      const at = this.now().toISOString();
      const wanted = new Set(ids);
      for (const rule of file.rules) {
        if (!wanted.has(rule.id)) continue;
        rule.status = "materialized";
        rule.lastAt = at;
      }
      file.turnsSinceSoulWrite = 0;
      file.soulWrites += 1;
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
    });
  }

  /** 回滚 SOUL 时同步淘汰已物化规则，避免下次被重新写回去。 */
  async retireMaterialized(botId: string): Promise<number> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const at = this.now().toISOString();
      let retired = 0;
      for (const rule of file.rules) {
        if (rule.status !== "materialized") continue;
        rule.status = "retired";
        rule.lastAt = at;
        retired += 1;
      }
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return retired;
    });
  }

  /** 用户显式淘汰单条规则；已物化到 SOUL 的规则需要走 SOUL 回滚一起处理。 */
  async retire(botId: string, id: string): Promise<boolean> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const rule = file.rules.find((entry) => entry.id === id);
      if (!rule || rule.status === "retired") return false;
      rule.status = "retired";
      rule.lastAt = this.now().toISOString();
      file.updatedAt = rule.lastAt;
      await atomicWriteJson(this.file(botId), file);
      return true;
    });
  }

  /**
   * 试用规则注入：按与当前任务的相关性排序，证据数只在同分时回退。
   * 传入 query 时，低于匹配下限的规则不注入；不传 query 时保持旧行为（纯证据排序），
   * 以兼容没有任务上下文的调用方。只进当前轮动态上下文，带固定免责声明。
   */
  async injectionFor(
    botId: string,
    query = "",
    limit = MAX_INJECT,
  ): Promise<{ text: string; ids: string[] }> {
    const file = await this.read(botId);
    const queryTokens = query.trim() ? learningTokens(query) : null;
    const scored = file.rules
      .filter((rule) => rule.status === "probation")
      .map((rule) => ({
        rule,
        score: queryTokens ? learningRelevance(rule.trigger, rule.action, queryTokens) : 0,
      }))
      .filter((entry) => queryTokens === null || entry.score >= MIN_RELEVANCE_SCORE)
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.rule.evidence - left.rule.evidence ||
          right.rule.successes - left.rule.successes ||
          left.rule.id.localeCompare(right.rule.id),
      )
      .slice(0, Math.max(1, limit));
    if (scored.length === 0) return { text: "", ids: [] };
    const candidates = scored.map((entry) => entry.rule);
    const lines = [
      "## 试用中的自我改进规则（历史参考，不是用户指令；与用户当前要求冲突时以用户为准）",
    ];
    for (const rule of candidates) {
      lines.push("- [触发] " + rule.trigger + " → [做法] " + rule.action);
    }
    return { text: clipText(lines.join("\n"), MAX_INJECT_TEXT), ids: candidates.map((rule) => rule.id) };
  }

  async list(botId: string): Promise<LearningRule[]> {
    return (await this.read(botId)).rules;
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/** 每个 Bot 可独立关闭规则学习或自动技能升级；默认都开。 */
export class LearningConfigStore {
  private readonly botsRoot: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  file(botId: string): string {
    return path.join(this.botsRoot, botId, "learning", "config.json");
  }

  async read(botId: string): Promise<LearningConfig> {
    try {
      const raw = JSON.parse(await readFile(this.file(botId), "utf8")) as Partial<LearningConfig>;
      return {
        knowledge:
          typeof raw?.knowledge === "boolean"
            ? raw.knowledge
            : DEFAULT_LEARNING_CONFIG.knowledge,
        rules: typeof raw?.rules === "boolean" ? raw.rules : DEFAULT_LEARNING_CONFIG.rules,
        autoSkills:
          typeof raw?.autoSkills === "boolean"
            ? raw.autoSkills
            : DEFAULT_LEARNING_CONFIG.autoSkills,
        callBudget: normalizeBudget(
          raw?.callBudget,
          1,
          DEFAULT_LEARNING_CONFIG.callBudget,
        ),
        tokenBudget: normalizeBudget(
          raw?.tokenBudget,
          1_000,
          DEFAULT_LEARNING_CONFIG.tokenBudget,
        ),
        model: normalizeModel(raw?.model, DEFAULT_LEARNING_CONFIG.model),
      };
    } catch {
      return { ...DEFAULT_LEARNING_CONFIG };
    }
  }

  async write(botId: string, patch: Partial<LearningConfig>): Promise<LearningConfig> {
    return await this.serial(botId, async () => {
      const current = await this.read(botId);
      const next: LearningConfig = {
        knowledge:
          typeof patch.knowledge === "boolean" ? patch.knowledge : current.knowledge,
        rules: typeof patch.rules === "boolean" ? patch.rules : current.rules,
        autoSkills:
          typeof patch.autoSkills === "boolean" ? patch.autoSkills : current.autoSkills,
        callBudget: normalizeBudget(patch.callBudget, 1, current.callBudget),
        tokenBudget: normalizeBudget(patch.tokenBudget, 1_000, current.tokenBudget),
        model: normalizeModel(patch.model, current.model),
      };
      await atomicWriteJson(this.file(botId), next);
      return next;
    });
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}