import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { SkillAuthor } from "@hl/harness";
import type { KnowledgeDocView } from "@hl/contracts";
import type { LearningDocStat, LearningStore, TurnTrace } from "./learning.ts";
import { hasInstructionOverride } from "./learning-guard.ts";
import { canAutoUpgrade, type SkillOutcome } from "./learning-skill-outcomes.ts";
import {
  compareSkillReplay,
  findPreferenceConflict,
  skillReplayCasesForSkill,
} from "./learning-eval.ts";
import type { ImprovementLedgerStore } from "./improvement-ledger.ts";
import type { KnowledgeStore } from "@hl/domain-memory";
import { atomicWriteJson } from "@hl/harness";

/**
 * runbook → 自建技能：同一份流程在召回后成功用满 2 次才升级，
 * 之后流程正文改进、并且又被成功用过一次，才继续改写技能。
 * 用户手动改过的技能不会被静默覆盖。
 */

export interface SkillPromotion {
  docId: string;
  skill: string;
  at: string;
  /** 上次写入技能时的成功次数基线 */
  successesAt: number;
  bodyHash: string;
  revisions: number;
  /** 自动回滚最近一次自升级的时间；避免同一失败结果反复回滚 */
  rolledBackAt?: string;
  /** 上一次写入技能的正文快照，用于改动前后在历史失败场景上的回归回放 */
  lastBody?: string;
}

export interface SkillPromotionsFile {
  version: 1;
  docs: Record<string, SkillPromotion>;
  updatedAt: string;
}

const MIN_PROMOTE_SUCCESSES = 2;
/** 升级技能至少要比上次多一次成功使用，避免每次复盘都改技能 */
const MIN_UPGRADE_SUCCESSES = 1;
const MAX_REVISIONS = 5;
const MAX_SKILL_BODY = 8_000;
const RUNBOOK_SECTIONS = ["触发条件", "前置检查", "步骤", "验证", "已知坑"] as const;

function hashBody(body: string): string {
  return "sha256:" + createHash("sha256").update(body).digest("hex");
}

function emptyFile(now: Date): SkillPromotionsFile {
  return { version: 1, docs: {}, updatedAt: now.toISOString() };
}

function validSkillName(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{2,63}$/.test(value);
}

/** 从知识文档推导 ASCII 技能名；优先用复盘时给出的英文短名。 */
export function skillNameForDoc(doc: Pick<KnowledgeDocView, "id" | "title" | "tags">): string {
  const tagged = doc.tags
    .find((tag) => tag.startsWith("skill:"))
    ?.slice("skill:".length)
    .trim();
  if (tagged && validSkillName(tagged)) return tagged;
  const base = doc.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const suffix = createHash("sha256").update(doc.id).digest("hex").slice(0, 6);
  return (base.length >= 3 ? "learned-" + base : "learned-runbook") + "-" + suffix;
}

function hasSections(body: string): boolean {
  return RUNBOOK_SECTIONS.every((section) =>
    new RegExp("(^|\\n)\\s*(?:#{1,6}\\s*|[-*]\\s*)?(?:\\*\\*)?" + section).test(body),
  );
}

function triggersFor(doc: KnowledgeDocView): string[] {
  const extra = doc.tags
    .filter((tag) => !tag.startsWith("skill:"))
    .filter((tag) => !["auto", "learned", "runbook", "pitfall"].includes(tag))
    .slice(0, 3);
  return [doc.title.slice(0, 60), ...extra];
}

/** 技能是跨任务流程，不带复盘时追加的 ## 证据 / turn id。 */
function skillBodyOf(body: string): string {
  const marker = "\n## 证据";
  const index = body.indexOf(marker);
  return (index >= 0 ? body.slice(0, index) : body).trim();
}

export class SkillPromotionStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string, options: { now?: () => Date } = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
  }

  file(botId: string): string {
    return path.join(this.botsRoot, botId, "learning", "skills.json");
  }

  async read(botId: string): Promise<SkillPromotionsFile> {
    try {
      const raw = JSON.parse(await readFile(this.file(botId), "utf8")) as Partial<SkillPromotionsFile>;
      if (raw && raw.version === 1 && raw.docs && typeof raw.docs === "object" && !Array.isArray(raw.docs)) {
        return {
          version: 1,
          docs: raw.docs as SkillPromotionsFile["docs"],
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : this.now().toISOString(),
        };
      }
    } catch {
      // 首次使用或文件损坏：从空记录开始
    }
    return emptyFile(this.now());
  }

  async list(botId: string): Promise<SkillPromotion[]> {
    return Object.values((await this.read(botId)).docs);
  }

  async record(botId: string, promotion: SkillPromotion): Promise<void> {
    await this.serial(botId, async () => {
      const file = await this.read(botId);
      file.docs[promotion.docId] = promotion;
      file.updatedAt = this.now().toISOString();
      await atomicWriteJson(this.file(botId), file);
    });
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/**
 * 由能力缺口自动生成待确认的技能草稿（不直接发布为技能）：同一缺口重复出现（≥2 次）后创建，
 * 五段式正文给出触发条件、检查项与验证方式；若宿主提供了相关 helper 脚本资产则一并附带。
 * 草稿写入 <bot>/learning/skill-drafts.json，由用户在学习页确认/编辑后发布。
 */
export async function draftSkillFromCapabilityGaps(
  deps: {
    botId: string;
    learning: Pick<LearningStore, "listSkillDrafts" | "upsertSkillDraft">;
    helperAssets?: () => Promise<Array<{ name: string; content: string; path?: string }>>;
    logger?: (event: Record<string, unknown>) => void;
  },
  gaps: ReadonlyArray<{
    id: string;
    summary: string;
    missingCapability: string;
    suggestedSkill?: string;
    evidence: string;
    count: number;
    draftedSkill?: string;
    status: string;
  }>,
): Promise<string[]> {
  const created: string[] = [];
  const existingDrafts = await deps.learning.listSkillDrafts(deps.botId, 100).catch(() => []);
  for (const gap of gaps) {
    if (gap.status !== "open" || gap.draftedSkill || gap.count < 2) continue;
    if (existingDrafts.some((draft) => draft.gapId === gap.id && draft.status !== "dismissed")) {
      continue;
    }
    const name = (gap.suggestedSkill ?? "learned-gap-" + gap.id.slice(-6))
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 40);
    if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(name)) continue;
    const body = [
      "## 触发条件",
      gap.summary,
      "",
      "## 前置检查",
      `确认当前任务缺少该能力：${gap.missingCapability}`,
      "先检查是否已有可复用脚本/命令/技能资产，避免再次临时编写一次性实现。",
      "",
      "## 步骤",
      "1. 根据本次任务确认输入、输出与验收标准。",
      `2. 按复盘证据补齐缺失能力：${gap.missingCapability}`,
      "3. 若使用脚本/模板资产，优先复用本技能 assets 中的文件并按其说明执行。",
      "4. 完成后把可复用命令或脚本更新回本技能，保持短小、可重复执行。",
      "",
      "## 验证",
      "运行最小验证命令，确认退出码为 0 且输出满足任务验收标准；失败时先核对前置检查项。",
      "",
      "## 已知坑",
      `- 复盘证据摘要：${gap.evidence}`,
      "- 不要忽略工具失败输出；同一失败方案不要原样重复两次。",
    ].join("\n");
    let assets: Array<{ name: string; content: string }> | undefined;
    if (deps.helperAssets) {
      const available = await deps.helperAssets().catch(() => []);
      const rawTokens = [name, gap.summary, gap.missingCapability]
        .join(" ")
        .toLowerCase()
        .split(/[^a-z0-9\u4e00-\u9fff]+/)
        .filter((token) => token.length >= 2)
        .slice(0, 12);
      const keywords = [...new Set([name, ...rawTokens])];
      const matched = available
        .filter((asset) => {
          const haystack = (asset.name + " " + (asset.path ?? "") + " " + asset.content).toLowerCase();
          return keywords.some((token) => haystack.includes(token));
        })
        .slice(0, 2);
      const clean = matched
        .map((asset) => {
          const base = asset.name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "");
          if (!base || !/\.[A-Za-z0-9]+$/.test(base)) return null;
          return { name: base.slice(0, 64), content: asset.content };
        })
        .filter((asset): asset is { name: string; content: string } => asset !== null);
      if (clean.length > 0) assets = clean;
    }
    const draft = await deps.learning.upsertSkillDraft(deps.botId, {
      gapId: gap.id,
      name,
      description: gap.summary.slice(0, 200),
      triggers: [gap.summary.slice(0, 60), gap.missingCapability.slice(0, 60)].filter(Boolean),
      body,
      ...(assets ? { assets } : {}),
    });
    created.push(draft.name);
    deps.logger?.({
      event: "web.learning.capability_gap_skill_drafted",
      botId: deps.botId,
      gapId: gap.id,
      draftId: draft.id,
      skill: draft.name,
      assets: assets?.length ?? 0,
    });
  }
  return created;
}

export interface PromoteDeps {
  botId: string;
  knowledge: KnowledgeStore;
  learning: Pick<LearningStore, "readStats">;
  promotions: SkillPromotionStore;
  /** 技能使用结果；有记录时失败技能不自动升级 */
  skillOutcomes?: Readonly<Record<string, SkillOutcome>>;
  /** 当前活跃偏好/禁忌；技能正文直接违反 avoid 偏好时跳过自动写入 */
  preferences?: ReadonlyArray<{ kind: "prefer" | "avoid"; text: string; status?: string }>;
  /** 最近轨迹；技能正文更新前用于历史失败/纠正场景的回归回放 */
  traceHistory?: readonly TurnTrace[];
  /** 改进账本：记录技能候选的来源、回放评测与最终状态 */
  improvements?: Pick<ImprovementLedgerStore, "record" | "patch">;
  author: SkillAuthor;
  /** 回滚自建技能到上一快照（宿主技能库提供）；缺省时不自动回滚 */
  rollbackSkill?: (name: string) => Promise<unknown>;
  audit: (record: {
    action: "skill.promote" | "skill.upgrade" | "skill.rollback" | "skill.skip";
    target?: string;
    title?: string;
    reason?: string;
  }) => Promise<void>;
  logger?: (event: Record<string, unknown>) => void;
  now?: () => Date;
}

export interface PromoteResult {
  created: string[];
  updated: string[];
  skipped: Array<{ docId: string; reason: string }>;
}

function outcomeStat(stats: { docs: Record<string, LearningDocStat> }, docId: string): LearningDocStat | null {
  return stats.docs[docId] ?? null;
}

/**
 * 召回成功的 runbook 达到 2 次后升级为自建技能。
 * 只处理本轮实际召回的文档，避免把无关知识也变成技能。
 */
export async function promoteRunbookSkills(
  deps: PromoteDeps,
  trace: TurnTrace,
): Promise<PromoteResult> {
  const result: PromoteResult = { created: [], updated: [], skipped: [] };
  const hits = (trace.lessons ?? []).filter((hit) => hit.type === "runbook");
  if (hits.length === 0) return result;
  const stats = await deps.learning.readStats(deps.botId).catch(() => null);
  if (!stats) return result;
  const known = await deps.promotions.read(deps.botId).catch(() => emptyFile(new Date()));

  for (const hit of hits) {
    if (known.docs[hit.id]) continue;
    const stat = outcomeStat(stats, hit.id);
    if (!stat || stat.successes < MIN_PROMOTE_SUCCESSES) {
      result.skipped.push({ docId: hit.id, reason: "not enough successful recalls" });
      continue;
    }
    const doc = await deps.knowledge.read(deps.botId, hit.id).catch(() => null);
    if (!doc || doc.status !== "active" || doc.lockedByUser) {
      result.skipped.push({ docId: hit.id, reason: "document not promotable" });
      continue;
    }
    if (!doc.tags.includes("auto") || doc.userEdited) {
      result.skipped.push({ docId: hit.id, reason: "document is not an automatic runbook" });
      continue;
    }
    const body = skillBodyOf(doc.body);
    if (body.length < 80 || body.length > MAX_SKILL_BODY || !hasSections(body)) {
      result.skipped.push({ docId: hit.id, reason: "runbook body is not skill-ready" });
      continue;
    }
    if (hasInstructionOverride(body)) {
      result.skipped.push({ docId: hit.id, reason: "instruction-override text" });
      continue;
    }
    const conflict = findPreferenceConflict(body, deps.preferences ?? []);
    if (conflict) {
      result.skipped.push({ docId: hit.id, reason: "conflicts with active preference" });
      await deps.audit({
        action: "skill.skip",
        target: hit.id,
        title: doc.title,
        reason: "conflicts with active preference: " + conflict,
      }).catch(() => undefined);
      continue;
    }
    const name = skillNameForDoc(doc);
    const response = await deps.author({
      action: "create",
      name,
      description: doc.title.slice(0, 200),
      triggers: triggersFor(doc),
      body,
    }).catch((error: unknown) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      name: undefined,
    }));
    if (!response.ok) {
      result.skipped.push({ docId: hit.id, reason: response.message });
      await deps.audit({
        action: "skill.skip",
        target: hit.id,
        title: doc.title,
        reason: response.message,
      }).catch(() => undefined);
      continue;
    }
    await deps.promotions.record(deps.botId, {
      docId: doc.id,
      skill: response.name ?? name,
      at: (deps.now ?? (() => new Date()))().toISOString(),
      successesAt: stat.successes,
      bodyHash: hashBody(body),
      revisions: 1,
      lastBody: body.slice(0, MAX_SKILL_BODY),
    });
    result.created.push(response.name ?? name);
    const cases = skillReplayCasesForSkill(deps.traceHistory ?? [], response.name ?? name);
    const replay = compareSkillReplay("", body, cases);
    await deps.improvements
      ?.record(deps.botId, {
        kind: "skill",
        targetId: response.name ?? name,
        title: doc.title,
        sourceTurnIds: [trace.turnId],
        status: "trial",
        evaluation: {
          before: 0,
          after: replay.after,
          delta: replay.after,
          cases: cases.length,
          passed: true,
          source: "replay",
        },
      })
      .catch(() => undefined);
    await deps.audit({
      action: "skill.promote",
      target: doc.id,
      title: doc.title,
      reason: "runbook recalled and succeeded " + stat.successes + " times",
    }).catch(() => undefined);
    deps.logger?.({
      event: "web.learning.skill.promoted",
      botId: deps.botId,
      docId: doc.id,
      skill: response.name ?? name,
    });
  }
  return result;
}

/**
 * 自升级技能效果变差时自动回滚到上一快照：
 * 技能被自动改写后若出现连续失败（退役或失败多于成功且至少 3 次失败），
 * 宿主回滚技能库并记录审计；同一失败结果只回滚一次，避免反复抖动。
 */
export async function rollbackDegradedSkills(deps: PromoteDeps): Promise<{
  rolledBack: string[];
  skipped: Array<{ skill: string; reason: string }>;
}> {
  const result: { rolledBack: string[]; skipped: Array<{ skill: string; reason: string }> } = {
    rolledBack: [],
    skipped: [],
  };
  if (!deps.skillOutcomes || !deps.rollbackSkill) return result;
  const file = await deps.promotions.read(deps.botId).catch(() => emptyFile(new Date()));
  for (const promotion of Object.values(file.docs)) {
    const outcome = deps.skillOutcomes[promotion.skill];
    if (!outcome) continue;
    const degraded =
      outcome.status === "retired" ||
      (outcome.failures >= 3 && outcome.failures > outcome.successes);
    if (!degraded) continue;
    if (promotion.rolledBackAt) continue;
    if (promotion.revisions <= 1) {
      result.skipped.push({ skill: promotion.skill, reason: "no earlier skill version to roll back" });
      continue;
    }
    const at = (deps.now ?? (() => new Date()))().toISOString();
    try {
      await deps.rollbackSkill(promotion.skill);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      result.skipped.push({ skill: promotion.skill, reason });
      await deps.audit({
        action: "skill.skip",
        target: promotion.skill,
        title: promotion.docId,
        reason: "auto rollback failed: " + reason,
      }).catch(() => undefined);
      continue;
    }
    await deps.promotions.record(deps.botId, { ...promotion, rolledBackAt: at });
    result.rolledBack.push(promotion.skill);
    await deps.improvements
      ?.patch(deps.botId, "skill", promotion.skill, {
        status: "rolled_back",
        retiredReason: `skill outcomes degraded (success ${outcome.successes} / failure ${outcome.failures})`,
      })
      .catch(() => undefined);
    await deps.audit({
      action: "skill.rollback",
      target: promotion.skill,
      title: promotion.docId,
      reason: `skill outcomes degraded (success ${outcome.successes} / failure ${outcome.failures}); rolled back last self-upgrade`,
    }).catch(() => undefined);
    deps.logger?.({
      event: "web.learning.skill.rolled_back",
      botId: deps.botId,
      docId: promotion.docId,
      skill: promotion.skill,
      successes: outcome.successes,
      failures: outcome.failures,
    });
  }
  return result;
}

/**
 * 已经升级为技能的流程，在正文改进且再次成功使用后同步改写技能。
 * 只有作者自己的自建技能能被改写；用户手改过的技能会被宿主拒绝。
 */
export async function syncPromotedSkills(deps: PromoteDeps): Promise<PromoteResult> {
  const result: PromoteResult = { created: [], updated: [], skipped: [] };
  const file = await deps.promotions.read(deps.botId).catch(() => emptyFile(new Date()));
  const promotions = Object.values(file.docs);
  if (promotions.length === 0) return result;
  const stats = await deps.learning.readStats(deps.botId).catch(() => null);
  if (!stats) return result;

  for (const promotion of promotions) {
    const doc = await deps.knowledge.read(deps.botId, promotion.docId).catch(() => null);
    if (!doc || doc.status === "archived" || doc.lockedByUser) continue;
    const body = skillBodyOf(doc.body);
    if (hasInstructionOverride(body) || !hasSections(body)) continue;
    const conflict = findPreferenceConflict(body, deps.preferences ?? []);
    if (conflict) {
      result.skipped.push({ docId: doc.id, reason: "conflicts with active preference" });
      await deps.audit({
        action: "skill.skip",
        target: promotion.skill,
        title: doc.title,
        reason: "conflicts with active preference: " + conflict,
      }).catch(() => undefined);
      continue;
    }
    const stat = outcomeStat(stats, doc.id);
    if (!stat) continue;
    const hash = hashBody(body);
    if (hash === promotion.bodyHash) continue;
    if (deps.skillOutcomes && !canAutoUpgrade(deps.skillOutcomes[promotion.skill])) {
      result.skipped.push({ docId: doc.id, reason: "skill has repeated failures" });
      await deps.audit({
        action: "skill.skip",
        target: promotion.skill,
        title: doc.title,
        reason: "skill outcome history blocks automatic upgrade",
      }).catch(() => undefined);
      continue;
    }
    if (stat.successes < promotion.successesAt + MIN_UPGRADE_SUCCESSES) continue;
    if (promotion.revisions >= MAX_REVISIONS) {
      result.skipped.push({ docId: doc.id, reason: "revision limit reached" });
      continue;
    }
    let replayEvaluation:
      | { before: number; after: number; delta: number; cases: number; passed: boolean }
      | undefined;
    if (promotion.lastBody && deps.traceHistory?.length) {
      const cases = skillReplayCasesForSkill(deps.traceHistory, promotion.skill);
      const replay = compareSkillReplay(promotion.lastBody, body, cases);
      if (!replay.ok) {
        result.skipped.push({ docId: doc.id, reason: "skill replay regression" });
        await deps.improvements
          ?.record(deps.botId, {
            kind: "skill",
            targetId: promotion.skill,
            title: doc.title,
            evaluation: {
              before: replay.before,
              after: replay.after,
              delta: replay.after - replay.before,
              cases: cases.length,
              passed: false,
              source: "replay",
              ...(replay.reason ? { reason: replay.reason } : {}),
            },
          })
          .catch(() => undefined);
        await deps.audit({
          action: "skill.skip",
          target: promotion.skill,
          title: doc.title,
          reason: replay.reason ?? "skill replay regression",
        }).catch(() => undefined);
        continue;
      }
      replayEvaluation = {
        before: replay.before,
        after: replay.after,
        delta: replay.after - replay.before,
        cases: cases.length,
        passed: true,
      };
    }
    const response = await deps.author({
      action: "update",
      name: promotion.skill,
      description: doc.title.slice(0, 200),
      triggers: triggersFor(doc),
      body,
    }).catch((error: unknown) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      name: undefined,
    }));
    if (!response.ok) {
      result.skipped.push({ docId: doc.id, reason: response.message });
      await deps.audit({
        action: "skill.skip",
        target: promotion.skill,
        title: doc.title,
        reason: response.message,
      }).catch(() => undefined);
      continue;
    }
    if (replayEvaluation) {
      await deps.improvements
        ?.record(deps.botId, {
          kind: "skill",
          targetId: promotion.skill,
          title: doc.title,
          evaluation: { ...replayEvaluation, source: "replay" },
        })
        .catch(() => undefined);
    }
    const { rolledBackAt: _rolledBackAt, ...upgradedPromotion } = promotion;
    await deps.promotions.record(deps.botId, {
      ...upgradedPromotion,
      at: (deps.now ?? (() => new Date()))().toISOString(),
      successesAt: stat.successes,
      bodyHash: hash,
      revisions: promotion.revisions + 1,
      lastBody: body.slice(0, MAX_SKILL_BODY),
    });
    result.updated.push(promotion.skill);
    await deps.audit({
      action: "skill.upgrade",
      target: promotion.skill,
      title: doc.title,
      reason: "runbook body improved after successful reuse",
    }).catch(() => undefined);
    deps.logger?.({
      event: "web.learning.skill.upgraded",
      botId: deps.botId,
      docId: doc.id,
      skill: promotion.skill,
      revision: promotion.revisions + 1,
    });
  }
  return result;
}

export { hashBody as promotionBodyHash };