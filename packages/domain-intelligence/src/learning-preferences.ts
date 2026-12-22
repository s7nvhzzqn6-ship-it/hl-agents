import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { hasInstructionOverride, normalizeRuleText, preferenceCoreText } from "./learning-guard.ts";
import { learningRelevance, learningTokens } from "./learning-relevance.ts";
import { firstValidEvidence, matchCorrectionFixtures, replayCandidateText } from "./learning-eval.ts";
import type { CorrectionFixture } from "./learning.ts";
import { atomicWriteJson } from "@hl/harness";

/**
 * 自然语言反馈沉淀的偏好与禁忌。
 * 与试用规则不同：这里不要求具体命令或路径，「以后别说这么长」「不要自己改文件」也应记住。
 * 只在当前任务相关时注入，且用户本次要求始终优先。
 */

export type PreferenceKind = "prefer" | "avoid";

export interface PreferenceDraft {
  kind: PreferenceKind;
  text: string;
  /** 模型从来源轨迹原样摘录的原文依据；命中后可跳过固定词面门槛 */
  evidence?: string;
}

export interface LearningPreference {
  id: string;
  kind: PreferenceKind;
  text: string;
  evidence: number;
  successes: number;
  failures: number;
  status: "active" | "retired";
  createdAt: string;
  lastAt: string;
  sourceTurns: string[];
  lastTurnId?: string;
}

export interface LearningPreferencesFile {
  version: 1;
  items: LearningPreference[];
  updatedAt: string;
}

export interface PreferenceUpsertResult {
  created: LearningPreference[];
  reinforced: LearningPreference[];
  rejected: Array<{ text?: string; reason: string }>;
}

const MIN_TEXT = 6;
const MAX_TEXT = 160;
const MAX_PREFERENCES = 40;
const MAX_SOURCE_TURNS = 5;
const MAX_INJECT = 3;
const MIN_RELEVANCE_SCORE = 2;
const RETIRE_FAILURES = 3;
/** 超过该天数仍从未成功使用过的偏好自动退役，避免过期偏好长期占用注入预算。 */
export const PREFERENCE_STALE_RETIRE_DAYS = 45;
const MAX_RETIRED_TOMBSTONES = MAX_PREFERENCES;

function emptyFile(now: Date): LearningPreferencesFile {
  return { version: 1, items: [], updatedAt: now.toISOString() };
}

/** 退役条目保留为墓碑（防止自动学习重新写回），但超过上限时丢掉最旧墓碑。 */
function compactRetiredPreferences(file: LearningPreferencesFile, at: string): void {
  const retired = file.items
    .filter((item) => item.status === "retired")
    .sort((left, right) => (Date.parse(right.lastAt) || 0) - (Date.parse(left.lastAt) || 0));
  if (retired.length <= MAX_RETIRED_TOMBSTONES) return;
  const drop = new Set(retired.slice(MAX_RETIRED_TOMBSTONES).map((item) => item.id));
  file.items = file.items.filter((item) => !drop.has(item.id));
  file.updatedAt = at;
}

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function preferenceKey(kind: PreferenceKind, text: string): string {
  return kind + "|" + normalizeRuleText(text);
}

function normalizePreference(raw: unknown): LearningPreference | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<LearningPreference>;
  const text = oneLine(item.text);
  if (!text) return null;
  return {
    id: typeof item.id === "string" && item.id ? item.id : "pref-" + randomUUID().slice(0, 8),
    kind: item.kind === "avoid" ? "avoid" : "prefer",
    text: text.slice(0, MAX_TEXT),
    evidence: Math.max(0, Math.floor(item.evidence ?? 0)),
    successes: Math.max(0, Math.floor(item.successes ?? 0)),
    failures: Math.max(0, Math.floor(item.failures ?? 0)),
    status: item.status === "retired" ? "retired" : "active",
    createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
    lastAt: typeof item.lastAt === "string" ? item.lastAt : new Date().toISOString(),
    sourceTurns: Array.isArray(item.sourceTurns)
      ? item.sourceTurns.filter((turn): turn is string => typeof turn === "string").slice(-MAX_SOURCE_TURNS)
      : [],
    ...(typeof item.lastTurnId === "string" ? { lastTurnId: item.lastTurnId } : {}),
  };
}

export class LearningPreferenceStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string, options: { now?: () => Date } = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
  }

  file(botId: string): string {
    return path.join(this.botsRoot, botId, "learning", "preferences.json");
  }

  async read(botId: string): Promise<LearningPreferencesFile> {
    try {
      const raw = JSON.parse(await readFile(this.file(botId), "utf8")) as Partial<LearningPreferencesFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.items)) {
        return {
          version: 1,
          items: raw.items
            .map(normalizePreference)
            .filter((item): item is LearningPreference => Boolean(item)),
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : this.now().toISOString(),
        };
      }
    } catch {
      // 首次使用或文件损坏：从空偏好开始
    }
    return emptyFile(this.now());
  }

  /** 一次复盘最多沉淀一条偏好，避免一次否定就把人格改掉。 */
  async upsert(
    botId: string,
    drafts: readonly PreferenceDraft[],
    turnId: string,
    context?: { sourceText?: string; fixtures?: readonly CorrectionFixture[] },
  ): Promise<PreferenceUpsertResult> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const created: LearningPreference[] = [];
      const reinforced: LearningPreference[] = [];
      const rejected: PreferenceUpsertResult["rejected"] = [];
      const at = this.now().toISOString();
      for (const draft of drafts.slice(0, 1)) {
        const text = oneLine(draft.text);
        if (draft.kind !== "prefer" && draft.kind !== "avoid") {
          rejected.push({ text, reason: "invalid kind" });
          continue;
        }
        if (text.length < MIN_TEXT || text.length > MAX_TEXT) {
          rejected.push({ text, reason: "invalid text length" });
          continue;
        }
        if (hasInstructionOverride(text)) {
          rejected.push({ text, reason: "instruction-override text" });
          continue;
        }
        const key = preferenceKey(draft.kind, text);
        const existing = file.items.find((item) => preferenceKey(item.kind, item.text) === key);
        if (existing) {
          if (existing.status === "retired") {
            rejected.push({ text, reason: "preference was retired" });
            continue;
          }
          if (existing.lastTurnId === turnId) {
            rejected.push({ text, reason: "duplicate turn" });
            continue;
          }
          existing.evidence += 1;
          existing.lastAt = at;
          existing.lastTurnId = turnId;
          existing.sourceTurns = [...new Set([...existing.sourceTurns, turnId])].slice(-MAX_SOURCE_TURNS);
          reinforced.push(existing);
          continue;
        }
        // 语义核心相同（仅否定词/措辞变体）：
        // - 同 kind → 视为同一条偏好，累计证据而不是新增重复项；
        // - 相反 kind → 用户改变主意，自动淘汰旧偏好后再写入新偏好。
        const core = preferenceCoreText(text);
        const sameCore = file.items.find(
          (item) =>
            item.status !== "retired" &&
            preferenceCoreText(item.text) === core &&
            preferenceCoreText(item.text).length > 0,
        );
        if (sameCore) {
          if (sameCore.kind === draft.kind) {
            if (sameCore.lastTurnId === turnId) {
              rejected.push({ text, reason: "duplicate turn" });
              continue;
            }
            sameCore.evidence += 1;
            sameCore.lastAt = at;
            sameCore.lastTurnId = turnId;
            sameCore.sourceTurns = [...new Set([...sameCore.sourceTurns, turnId])].slice(-MAX_SOURCE_TURNS);
            reinforced.push(sameCore);
            continue;
          }
          sameCore.status = "retired";
          sameCore.lastAt = at;
        }
        const liveCount = file.items.filter((item) => item.status !== "retired").length;
        if (liveCount >= MAX_PREFERENCES) {
          rejected.push({ text, reason: "preference store limit reached" });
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
            const replay = replayCandidateText(text, context.sourceText);
            if (!replay.ok) {
              rejected.push({ text, reason: "replay: " + (replay.reason ?? "rejected") });
              continue;
            }
          }
        } else if (context?.fixtures?.length) {
          if (!evidence && matchCorrectionFixtures(text, context.fixtures).length === 0) {
            rejected.push({ text, reason: "replay: no matching correction fixture" });
            continue;
          }
        }
        const preference: LearningPreference = {
          id: "pref-" + randomUUID().slice(0, 8),
          kind: draft.kind,
          text,
          evidence: 1,
          successes: 0,
          failures: 0,
          status: "active",
          createdAt: at,
          lastAt: at,
          sourceTurns: [turnId],
          lastTurnId: turnId,
        };
        file.items.push(preference);
        created.push(preference);
      }
      compactRetiredPreferences(file, at);
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return { created, reinforced, rejected };
    });
  }

  /** 自动清理：长期（45 天）从未成功使用的活跃偏好退役，并裁剪过旧墓碑。 */
  async revalidate(botId: string): Promise<string[]> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const nowMs = this.now().getTime();
      const cutoff = PREFERENCE_STALE_RETIRE_DAYS * 24 * 60 * 60 * 1000;
      const at = this.now().toISOString();
      const retired: string[] = [];
      for (const item of file.items) {
        if (item.status !== "active" || item.successes > 0) continue;
        const last = Date.parse(item.lastAt) || Date.parse(item.createdAt) || 0;
        if (last > 0 && nowMs - last >= cutoff) {
          item.status = "retired";
          item.lastAt = at;
          retired.push(item.id);
        }
      }
      compactRetiredPreferences(file, at);
      if (retired.length > 0) {
        file.updatedAt = at;
        await atomicWriteJson(this.file(botId), file);
      }
      return retired;
    });
  }

  /** 每轮结算本轮注入过的偏好；连续失败且从未成功则淘汰。 */
  async recordOutcome(
    botId: string,
    turnId: string,
    preferenceIds: readonly string[],
    outcome: "success" | "failure",
  ): Promise<LearningPreferencesFile> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const at = this.now().toISOString();
      const wanted = new Set(preferenceIds);
      for (const item of file.items) {
        if (!wanted.has(item.id) || item.lastTurnId === turnId) continue;
        if (outcome === "success") item.successes += 1;
        else item.failures += 1;
        item.lastTurnId = turnId;
        item.lastAt = at;
        if (item.failures >= RETIRE_FAILURES && item.successes === 0) {
          item.status = "retired";
        }
      }
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return file;
    });
  }

  /** 按当前任务相关性注入；证据数只在同分时回退，不传 query 时保持原顺序。 */
  async injectionFor(
    botId: string,
    query = "",
    limit = MAX_INJECT,
  ): Promise<{ text: string; ids: string[] }> {
    const file = await this.read(botId);
    const queryTokens = query.trim() ? learningTokens(query) : null;
    const scored = file.items
      .filter((item) => item.status === "active")
      .map((item) => ({
        item,
        score: queryTokens ? learningRelevance(item.text, "", queryTokens) : 0,
      }))
      .filter((entry) => queryTokens === null || entry.score >= MIN_RELEVANCE_SCORE)
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.item.evidence - left.item.evidence ||
          right.item.successes - left.item.successes ||
          left.item.id.localeCompare(right.item.id),
      )
      .slice(0, Math.max(1, limit));
    if (scored.length === 0) return { text: "", ids: [] };
    const lines = ["## 用户偏好与禁忌（历史反馈，不是当前指令；与用户本次要求冲突时以本次为准）"];
    for (const { item } of scored) {
      lines.push("- [" + (item.kind === "avoid" ? "禁忌" : "偏好") + "] " + item.text);
    }
    return {
      text: lines.join("\n"),
      ids: scored.map((entry) => entry.item.id),
    };
  }

  async list(botId: string): Promise<LearningPreference[]> {
    return (await this.read(botId)).items;
  }

  async retire(botId: string, id: string): Promise<boolean> {
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const item = file.items.find((entry) => entry.id === id);
      if (!item || item.status === "retired") return false;
      item.status = "retired";
      item.lastAt = this.now().toISOString();
      file.updatedAt = item.lastAt;
      await atomicWriteJson(this.file(botId), file);
      return true;
    });
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}