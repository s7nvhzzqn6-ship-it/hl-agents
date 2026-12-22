import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeRuleText } from "./learning-guard.ts";
import type { LearningRule, LearningRuleStore } from "./learning-rules.ts";

/**
 * SOUL.md 受管区块：只维护 `<!-- hl:learned:start --> ... <!-- hl:learned:end -->`，
 * 区块外的人格正文原样保留。写入前存快照，支持显式回滚。
 */

export const LEARNED_START = "<!-- hl:learned:start -->";
export const LEARNED_END = "<!-- hl:learned:end -->";
export const MAX_SOUL_RULES = 12;
export const MAX_BLOCK_CHARS = 1_500;
const MAX_SNAPSHOTS = 10;

export interface SoulRule {
  trigger: string;
  action: string;
  evidence: number;
}

export interface SoulMergeResult {
  soul: string;
  /** 合并后确实存在于受管区块里的规则 */
  accepted: Array<SoulRule & { id?: string }>;
  /** 因容量不足被丢弃的规则数 */
  dropped: number;
  malformed: boolean;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").replace(/\|/g, "｜").trim();
}

export function renderLearnedRules(rules: readonly SoulRule[]): string {
  const lines = [LEARNED_START, "## 自动学习规则（系统维护）"];
  for (const rule of rules) {
    lines.push(
      "- [触发] " +
        oneLine(rule.trigger) +
        " | [做法] " +
        oneLine(rule.action) +
        " | [证据] " +
        Math.max(1, Math.floor(rule.evidence)) +
        " 次",
    );
  }
  lines.push(LEARNED_END);
  return lines.join("\n");
}

/** 解析受管区块；没有区块返回空数组，标记不完整时返回 malformed。 */
export function parseLearnedRules(soul: string): { rules: SoulRule[]; malformed: boolean } {
  const start = soul.indexOf(LEARNED_START);
  const end = soul.indexOf(LEARNED_END);
  if (start < 0 && end < 0) return { rules: [], malformed: false };
  if (start < 0 || end < start) return { rules: [], malformed: true };
  const body = soul.slice(start + LEARNED_START.length, end);
  const rules: SoulRule[] = [];
  for (const line of body.split(/\r?\n/)) {
    const match = /^-\s*\[触发\]\s*(.+?)\s*\|\s*\[做法\]\s*(.+?)\s*\|\s*\[证据\]\s*(\d+)/.exec(
      line.trim(),
    );
    if (!match) continue;
    rules.push({
      trigger: match[1]!.trim(),
      action: match[2]!.trim(),
      evidence: Number(match[3]),
    });
  }
  return { rules, malformed: false };
}

/**
 * 只替换受管区块；区块外内容逐字保留。
 * 已存在的同规则保留更高证据；超出 12 条或 1500 字时丢弃证据最低的条目。
 */
export function mergeLearnedRules(
  soul: string,
  incoming: readonly (SoulRule & { id?: string })[],
): SoulMergeResult {
  const parsed = parseLearnedRules(soul);
  if (parsed.malformed) {
    return { soul, accepted: [], dropped: incoming.length, malformed: true };
  }
  const merged: Array<SoulRule & { id?: string }> = parsed.rules.map((rule) => ({ ...rule }));
  const index = new Map(
    merged.map((rule) => [normalizeRuleText(rule.trigger) + "|" + normalizeRuleText(rule.action), rule]),
  );
  for (const rule of incoming) {
    const key = normalizeRuleText(rule.trigger) + "|" + normalizeRuleText(rule.action);
    const existing = index.get(key);
    if (existing) {
      existing.evidence = Math.max(existing.evidence, rule.evidence, 1);
      if (rule.id) existing.id = rule.id;
      continue;
    }
    const next = { ...rule };
    merged.push(next);
    index.set(key, next);
  }

  // 容量淘汰：先按证据升序找可丢弃项，保证高证据规则优先保留。
  let dropped = 0;
  const trimmed = [...merged];
  while (trimmed.length > MAX_SOUL_RULES) {
    trimmed.sort((left, right) => left.evidence - right.evidence);
    trimmed.shift();
    dropped += 1;
  }
  const kept: Array<SoulRule & { id?: string }> = [];
  for (const rule of trimmed.sort((left, right) => right.evidence - left.evidence)) {
    const candidate = [...kept, rule];
    if (renderLearnedRules(candidate).length > MAX_BLOCK_CHARS) {
      dropped += 1;
      continue;
    }
    kept.push(rule);
  }

  const block = renderLearnedRules(kept);
  const nextSoul =
    parsed.rules.length === 0 && soul.indexOf(LEARNED_START) < 0
      ? (soul.replace(/\s+$/, "") ? soul.replace(/\s+$/, "") + "\n\n" : "") + block + "\n"
      : soul.slice(0, soul.indexOf(LEARNED_START)) +
        block +
        soul.slice(soul.indexOf(LEARNED_END) + LEARNED_END.length);

  return {
    soul: nextSoul,
    accepted: kept.filter((rule) => rule.id),
    dropped,
    malformed: false,
  };
}

export function soulSnapshotDir(botsRoot: string, botId: string): string {
  return path.join(botsRoot, botId, "learning", "soul");
}

/** 快照按时间命名，保留最近 10 份。 */
export async function snapshotSoul(
  dir: string,
  content: string,
  now: () => Date = () => new Date(),
): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = now().toISOString().replace(/[:.]/g, "-") + ".md";
  await writeFile(path.join(dir, name), content, { mode: 0o600 });
  const files = await listSoulSnapshots(dir, 100);
  for (const stale of files.slice(MAX_SNAPSHOTS)) {
    await rm(stale, { force: true }).catch(() => undefined);
  }
  return name;
}

export async function listSoulSnapshots(dir: string, limit = MAX_SNAPSHOTS): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(dir, entry.name))
    .sort()
    .reverse()
    .slice(0, Math.max(1, limit));
}

export interface SoulMaterializeDeps {
  botId: string;
  rules: LearningRuleStore;
  soulDir: string;
  readSoul: () => Promise<string>;
  writeSoul: (content: string) => Promise<void>;
  reload: (botId: string) => Promise<void>;
  audit: (record: {
    action: "rule.materialize" | "rule.retire";
    target?: string;
    title?: string;
    reason?: string;
    evidence?: string[];
  }) => Promise<void>;
  logger?: (event: Record<string, unknown>) => void;
  now?: () => Date;
}

export interface SoulMaterializeResult {
  materialized: string[];
  reason?: string;
}

/**
 * 把达到门槛的试用规则写进 SOUL 受管区块。
 * 冷却期内、区块标记不完整或没有可容纳的规则时不做任何写入。
 */
export async function materializeLearnedRules(
  deps: SoulMaterializeDeps,
): Promise<SoulMaterializeResult> {
  const file = await deps.rules.read(deps.botId);
  if (!deps.rules.canWriteSoul(file)) return { materialized: [], reason: "soul write cooldown" };
  const candidates = await deps.rules.promotable(deps.botId);
  if (candidates.length === 0) return { materialized: [] };

  const soul = await deps.readSoul();
  const merged = mergeLearnedRules(
    soul,
    candidates.map((rule: LearningRule) => ({
      trigger: rule.trigger,
      action: rule.action,
      evidence: rule.evidence,
      id: rule.id,
    })),
  );
  if (merged.malformed) {
    deps.logger?.({ event: "web.learning.soul.malformed", botId: deps.botId });
    return { materialized: [], reason: "malformed managed block" };
  }
  const accepted = merged.accepted.filter((rule) => rule.id);
  if (accepted.length === 0) return { materialized: [], reason: "no rule fit in managed block" };

  if (merged.soul !== soul) {
    await snapshotSoul(deps.soulDir, soul, deps.now ?? (() => new Date()));
    await deps.writeSoul(merged.soul);
    await deps.reload(deps.botId);
  }
  const ids = accepted.map((rule) => rule.id!);
  await deps.rules.markMaterialized(deps.botId, ids);
  for (const rule of accepted) {
    await deps.audit({
      action: "rule.materialize",
      target: rule.id,
      title: rule.trigger,
      reason: "repeated evidence + " + rule.evidence + " successful uses",
    });
  }
  deps.logger?.({
    event: "web.learning.soul.materialized",
    botId: deps.botId,
    rules: ids,
    dropped: merged.dropped,
  });
  return { materialized: ids };
}

/** 从 SOUL 受管区块移除单条规则；用于负收益规则自动撤下，区块外内容保持不变。 */
export async function removeLearnedRule(deps: {
  botId: string;
  soulDir: string;
  readSoul: () => Promise<string>;
  writeSoul: (content: string) => Promise<void>;
  reload: (botId: string) => Promise<void>;
  rule: Pick<LearningRule, "trigger" | "action">;
  now?: () => Date;
}): Promise<boolean> {
  const soul = await deps.readSoul();
  const parsed = parseLearnedRules(soul);
  if (parsed.malformed) return false;
  const key = normalizeRuleText(deps.rule.trigger) + "|" + normalizeRuleText(deps.rule.action);
  const remaining = parsed.rules.filter(
    (rule) => normalizeRuleText(rule.trigger) + "|" + normalizeRuleText(rule.action) !== key,
  );
  if (remaining.length === parsed.rules.length) return false;
  const start = soul.indexOf(LEARNED_START);
  const end = soul.indexOf(LEARNED_END);
  if (start < 0 || end < start) return false;
  const before = soul.slice(0, start);
  const after = soul.slice(end + LEARNED_END.length);
  const block = remaining.length > 0 ? renderLearnedRules(remaining) : "";
  const withoutBlock = (before + after).replace(/\n{3,}/g, "\n\n").trim();
  const next = block ? before + block + after : withoutBlock ? withoutBlock + "\n" : "";
  if (next === soul) return false;
  await snapshotSoul(deps.soulDir, soul, deps.now ?? (() => new Date()));
  await deps.writeSoul(next);
  await deps.reload(deps.botId);
  return true;
}

/**
 * 显式回滚：恢复最近一份 SOUL 快照，并淘汰已物化规则，防止下次重新写回。
 * 使用过的快照改名为 .restored，再回滚一次会退到更早的版本。
 */
export async function rollbackLearnedSoul(deps: {
  botId: string;
  soulDir: string;
  writeSoul: (content: string) => Promise<void>;
  reload: (botId: string) => Promise<void>;
  rules?: LearningRuleStore;
}): Promise<{ restored: string; retired: number } | null> {
  const snapshots = await listSoulSnapshots(deps.soulDir, 20);
  const latest = snapshots[0];
  if (!latest) return null;
  const content = await readFile(latest, "utf8");
  // 先写回再标记快照；写入失败时快照仍在，可以重试。
  await deps.writeSoul(content);
  await rename(latest, latest + ".restored").catch(() => undefined);
  await deps.reload(deps.botId);
  const retired = (await deps.rules?.retireMaterialized(deps.botId)) ?? 0;
  return { restored: path.basename(latest), retired };
}