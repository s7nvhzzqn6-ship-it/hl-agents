import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProactiveChannelView } from "@hl/contracts";
import { atomicWriteJson } from "@hl/domain-bots";
import { renameWithRetry } from "@hl/harness";

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const MAX_SUGGESTIONS = 80;
const RETENTION_DAYS = 30;
const MAX_AUDIT = 200;
const MAX_CHANNELS = 8;

export type ProactiveChannel = ProactiveChannelView;

export interface ProactiveConfig {
  enabled: boolean;
  /** 两次主动思考的最小间隔（分钟） */
  intervalMinutes: number;
  /** 每日最多建议条数；-1 表示不限 */
  maxPerDay: number;
  /** 通知方式；邮件与未来 IM 通过 connector 通道接入 */
  channels: ProactiveChannel[];
  /** 外环思考使用的模型名；空字符串表示跟随全局默认模型 */
  model: string;
}

export const DEFAULT_PROACTIVE_CONFIG: ProactiveConfig = {
  enabled: true,
  /** 默认不设冷却；主 Bot 空闲即可审核并推送 */
  intervalMinutes: 0,
  maxPerDay: 4,
  channels: [{ type: "inbox" }],
  model: "",
};

export type ProactiveStatus = "pending" | "accepted" | "dismissed";
export type ProactiveSource = "session" | "learning" | "knowledge" | "skill" | "bot" | "self";

export interface ProactiveDraft {
  title: string;
  detail: string;
  reason: string;
  confidence: "high" | "medium" | "low";
  source: ProactiveSource;
  prompt?: string;
}

export interface ProactiveSuggestion extends ProactiveDraft {
  id: string;
  botId: string;
  status: ProactiveStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveBudget {
  date: string;
  calls: number;
  tokens: number;
  lastRunAt: number;
}

function localDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() + "-" + month + "-" + day;
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}

function normalizeChannels(raw: unknown, fallback: readonly ProactiveChannel[]): ProactiveChannel[] {
  if (!Array.isArray(raw)) return fallback.map((channel) => ({ ...channel }));
  const seen = new Set<string>();
  const channels: ProactiveChannel[] = [];
  for (const item of raw.slice(0, MAX_CHANNELS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const value = item as Record<string, unknown>;
    const type = value.type;
    if (type === "inbox" || type === "windows") {
      if (seen.has(type)) continue;
      seen.add(type);
      channels.push({ type });
      continue;
    }
    if (type === "connector") {
      const connectorId = typeof value.connectorId === "string" ? value.connectorId.trim() : "";
      const tool = typeof value.tool === "string" ? value.tool.trim() : "";
      if (!connectorId || !tool || !SAFE_ID.test(connectorId) || !SAFE_ID.test(tool)) continue;
      const key = connectorId + "/" + tool;
      if (seen.has(key)) continue;
      seen.add(key);
      const input: Record<string, string> = {};
      if (value.input && typeof value.input === "object" && !Array.isArray(value.input)) {
        for (const [key, entry] of Object.entries(value.input as Record<string, unknown>)) {
          if (typeof entry === "string" && SAFE_ID.test(key)) {
            input[key] = entry.slice(0, 2_000);
          }
        }
      }
      const secrets = Array.isArray(value.secrets)
        ? value.secrets
            .filter(
              (entry): entry is string =>
                typeof entry === "string" && entry.startsWith("vault://"),
            )
            .slice(0, 20)
        : [];
      channels.push({
        type,
        connectorId,
        tool,
        ...(Object.keys(input).length ? { input } : {}),
        ...(secrets.length ? { secrets } : {}),
        ...(typeof value.label === "string" && value.label.trim()
          ? { label: value.label.trim().slice(0, 120) }
          : {}),
      });
    }
  }
  return channels;
}

export function normalizeProactiveConfig(
  value: Partial<ProactiveConfig> | null | undefined,
  fallback: ProactiveConfig = DEFAULT_PROACTIVE_CONFIG,
): ProactiveConfig {
  const enabled =
    typeof value?.enabled === "boolean" ? value.enabled : fallback.enabled;
  const interval =
    typeof value?.intervalMinutes === "number" &&
    Number.isFinite(value.intervalMinutes)
      ? Math.min(1440, Math.max(0, Math.floor(value.intervalMinutes)))
      : fallback.intervalMinutes;
  const max =
    typeof value?.maxPerDay === "number" && Number.isFinite(value.maxPerDay)
      ? value.maxPerDay === -1
        ? -1
        : Math.min(50, Math.max(1, Math.floor(value.maxPerDay)))
      : fallback.maxPerDay;
  const model =
    typeof value?.model === "string" &&
    value.model.trim().length <= 120 &&
    !/[\r\n]/.test(value.model)
      ? value.model.trim()
      : fallback.model;
  return {
    enabled,
    intervalMinutes: interval,
    maxPerDay: max,
    channels: normalizeChannels(value?.channels, fallback.channels),
    model,
  };
}

function normalizeSuggestion(value: unknown): ProactiveSuggestion | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    typeof raw.title !== "string" ||
    typeof raw.detail !== "string" ||
    typeof raw.reason !== "string"
  ) {
    return null;
  }
  const source =
    raw.source === "session" ||
    raw.source === "learning" ||
    raw.source === "knowledge" ||
    raw.source === "skill" ||
    raw.source === "bot" ||
    raw.source === "self"
      ? raw.source
      : "learning";
  const status =
    raw.status === "accepted" || raw.status === "dismissed" ? raw.status : "pending";
  const confidence =
    raw.confidence === "high" || raw.confidence === "low" ? raw.confidence : "medium";
  return {
    id: raw.id,
    botId: typeof raw.botId === "string" ? raw.botId : "",
    title: raw.title.slice(0, 200),
    detail: raw.detail.slice(0, 2_000),
    reason: raw.reason.slice(0, 1_000),
    source,
    status,
    confidence,
    ...(typeof raw.prompt === "string" && raw.prompt.trim()
      ? { prompt: raw.prompt.slice(0, 4_000) }
      : {}),
    createdAt:
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : 0,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0,
  };
}

function suggestionKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, "");
}

/** 主动建议按 Bot 隔离存储；只保存建议与审计，不保存对话原文。 */
export class ProactiveStore {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly root: string;
  private readonly now: () => Date;

  constructor(root: string, now: () => Date = () => new Date()) {
    this.root = root;
    this.now = now;
  }

  dir(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.root, botId, "proactive");
  }

  private configPath(botId: string): string {
    return path.join(this.dir(botId), "config.json");
  }

  private budgetPath(botId: string): string {
    return path.join(this.dir(botId), "budget.json");
  }

  private suggestionsPath(botId: string): string {
    return path.join(this.dir(botId), "suggestions.json");
  }

  private auditPath(botId: string): string {
    return path.join(this.dir(botId), "audit.jsonl");
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  async readConfig(botId: string): Promise<ProactiveConfig> {
    try {
      const raw = JSON.parse(await readFile(this.configPath(botId), "utf8")) as unknown;
      return normalizeProactiveConfig(raw as Partial<ProactiveConfig> | null);
    } catch {
      return { ...DEFAULT_PROACTIVE_CONFIG };
    }
  }

  async writeConfig(
    botId: string,
    patch: Partial<ProactiveConfig>,
  ): Promise<ProactiveConfig> {
    return await this.serial(botId, async () => {
      const next = normalizeProactiveConfig(patch, await this.readConfig(botId));
      await atomicWriteJson(this.configPath(botId), next);
      await this.audit(botId, {
        action: "config",
        reason: JSON.stringify(next),
      });
      return next;
    });
  }

  async readBudget(botId: string): Promise<ProactiveBudget> {
    const fresh = { date: localDay(this.now()), calls: 0, tokens: 0, lastRunAt: 0 };
    try {
      const raw = JSON.parse(await readFile(this.budgetPath(botId), "utf8")) as {
        date?: unknown;
        calls?: unknown;
        tokens?: unknown;
        lastRunAt?: unknown;
      };
      return {
        date: fresh.date,
        calls:
          raw.date === fresh.date &&
          typeof raw.calls === "number" &&
          Number.isFinite(raw.calls)
            ? raw.calls
            : 0,
        tokens:
          raw.date === fresh.date &&
          typeof raw.tokens === "number" &&
          Number.isFinite(raw.tokens)
            ? raw.tokens
            : 0,
        lastRunAt:
          typeof raw.lastRunAt === "number" && Number.isFinite(raw.lastRunAt)
            ? raw.lastRunAt
            : 0,
      };
    } catch {
      return fresh;
    }
  }

  /** 预留一次主动思考；达到每日上限时返回 false。 */
  async reserve(botId: string, maxPerDay: number): Promise<boolean> {
    return await this.serial(botId, async () => {
      const budget = await this.readBudget(botId);
      if (maxPerDay !== -1 && budget.calls >= maxPerDay) return false;
      await atomicWriteJson(this.budgetPath(botId), {
        ...budget,
        calls: budget.calls + 1,
        lastRunAt: this.now().getTime(),
      });
      return true;
    });
  }

  async finish(botId: string, tokens: number): Promise<void> {
    await this.serial(botId, async () => {
      const budget = await this.readBudget(botId);
      await atomicWriteJson(this.budgetPath(botId), {
        ...budget,
        tokens: budget.tokens + (Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : 0),
      });
    });
  }

  async isDue(botId: string, intervalMinutes: number): Promise<boolean> {
    const budget = await this.readBudget(botId);
    if (!budget.lastRunAt) return true;
    const minutes = Math.min(1440, Math.max(0, intervalMinutes));
    return this.now().getTime() - budget.lastRunAt >= minutes * 60_000;
  }

  async list(botId: string, limit = 50): Promise<ProactiveSuggestion[]> {
    try {
      const raw = JSON.parse(await readFile(this.suggestionsPath(botId), "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw
        .map(normalizeSuggestion)
        .filter((item): item is ProactiveSuggestion => Boolean(item))
        .sort((left, right) => right.createdAt - left.createdAt)
        .slice(0, Math.max(1, limit));
    } catch {
      return [];
    }
  }

  /** 写入新建议；按标题去重，避免每轮重复推同一件事。 */
  async add(botId: string, drafts: readonly ProactiveDraft[]): Promise<ProactiveSuggestion[]> {
    return await this.serial(botId, async () => {
      const existing = await this.readSuggestions(botId);
      const recentKeys = new Set(
        existing
          .filter((item) => this.now().getTime() - item.createdAt < 7 * 24 * 60 * 60 * 1000)
          .map((item) => suggestionKey(item.title)),
      );
      const at = this.now().getTime();
      const added: ProactiveSuggestion[] = [];
      for (const draft of drafts) {
        const title = draft.title.trim().slice(0, 200);
        if (!title) continue;
        const key = suggestionKey(title);
        if (recentKeys.has(key)) continue;
        recentKeys.add(key);
        added.push({
          ...draft,
          title,
          detail: draft.detail.trim().slice(0, 2_000),
          reason: draft.reason.trim().slice(0, 1_000),
          ...(draft.prompt?.trim() ? { prompt: draft.prompt.trim().slice(0, 4_000) } : {}),
          id: randomUUID(),
          botId,
          status: "pending",
          createdAt: at,
          updatedAt: at,
        });
      }
      if (added.length === 0) return [];
      const cutoff = at - RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const kept = [...added, ...existing]
        .filter((item) => item.createdAt >= cutoff)
        .slice(0, MAX_SUGGESTIONS);
      await atomicWriteJson(this.suggestionsPath(botId), kept);
      for (const item of added) {
        await this.audit(botId, {
          action: "created",
          id: item.id,
          reason: item.reason,
        });
      }
      return added;
    });
  }

  async setStatus(
    botId: string,
    id: string,
    status: Exclude<ProactiveStatus, "pending">,
  ): Promise<ProactiveSuggestion | null> {
    return await this.serial(botId, async () => {
      const items = await this.readSuggestions(botId);
      const target = items.find((item) => item.id === id);
      if (!target || target.status !== "pending") return null;
      const updated: ProactiveSuggestion = {
        ...target,
        status,
        updatedAt: this.now().getTime(),
      };
      await atomicWriteJson(
        this.suggestionsPath(botId),
        items.map((item) => (item.id === id ? updated : item)),
      );
      await this.audit(botId, { action: status, id });
      return updated;
    });
  }

  async audit(
    botId: string,
    entry: { action: string; id?: string; reason?: string },
  ): Promise<void> {
    const dir = this.dir(botId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ at: this.now().toISOString(), ...entry }) + "\n";
    await appendFile(this.auditPath(botId), line, { mode: 0o600 });
    await this.pruneAudit(botId).catch(() => undefined);
  }

  private async readSuggestions(botId: string): Promise<ProactiveSuggestion[]> {
    try {
      const raw = JSON.parse(await readFile(this.suggestionsPath(botId), "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw
        .map(normalizeSuggestion)
        .filter((item): item is ProactiveSuggestion => Boolean(item));
    } catch {
      return [];
    }
  }

  private async pruneAudit(botId: string): Promise<void> {
    try {
      const lines = (await readFile(this.auditPath(botId), "utf8"))
        .split("\n")
        .filter(Boolean);
      if (lines.length <= MAX_AUDIT) return;
      const file = this.auditPath(botId);
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, lines.slice(-MAX_AUDIT).join("\n") + "\n", { mode: 0o600 });
      await renameWithRetry(temp, file);
    } catch {
      // 审计裁剪失败不影响主流程
    }
  }
}
