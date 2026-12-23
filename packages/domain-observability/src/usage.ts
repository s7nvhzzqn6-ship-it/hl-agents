import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Usage } from "@hl/ai";
import type {
  ContextUsageView,
  UsageBreakdownView,
  UsageDayView,
  UsagePricing,
  UsageView,
} from "@hl/contracts";
export type { UsagePricing } from "@hl/contracts";

/** 用量来源：前台回合、复盘、主动思考 */
export type UsageSource = "turn" | "reflect" | "proactive";

export interface UsageRecordInput {
  at: number;
  botId: string;
  model: string;
  source: UsageSource;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  /** 供应商报告的未命中输入 token；优先于 input-cacheRead 推导 */
  promptCacheMissTokens?: number;
}

type StoredUsage = UsageRecordInput;

const MAX_RANGE_DAYS = 366;
const MAX_BOT_ID = 120;
const MAX_MODEL = 120;

function dayKey(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() + "-" + month + "-" + day;
}

function monthKey(ms: number): string {
  const date = new Date(ms);
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function nextDay(ms: number): number {
  const date = new Date(ms);
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * DeepSeek 高峰时段：北京时间周一至周五 9:00-12:00、14:00-18:00（不含法定节假日）。
 * 法定节假日无法在本地可靠判断，这里按工作日时段估算；其余为空闲时段。
 * 用 at（毫秒时间戳）转换到北京时间后判断，避免依赖运行机器的时区。
 */
export function isPeakHour(at: number): boolean {
  const d = new Date(at + 8 * 60 * 60 * 1000);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** 按输入/输出 token 与单价档计算费用（单位：填写的币种）。 */
function tierCost(
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheMissTokens: number,
  tier: UsagePricing,
): number {
  const readPrice = tier.cacheReadPerMillion ?? tier.inputPerMillion;
  return (
    (cacheMissTokens * tier.inputPerMillion +
      cacheReadTokens * readPrice +
      outputTokens * tier.outputPerMillion) /
    1_000_000
  );
}

/**
 * 单轮费用估算：未配置单价返回 null，不把 0 当成免费。
 * 命中部分按命中价计（缺省回落到未命中价）；填了 peak 档时按 at 自动选高峰/空闲价。
 */
export function costOf(input: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  promptCacheMissTokens?: number;
  at?: number;
  pricing?: UsagePricing;
}): number | null {
  const { inputTokens, outputTokens, pricing } = input;
  if (!pricing) return null;
  const cacheRead = Math.min(finite(input.cacheReadTokens), finite(input.inputTokens));
  // 优先使用供应商直接报告的未命中数；否则用总量减去命中数推导。
  const reportedMiss = finite(input.promptCacheMissTokens);
  const cacheMiss = reportedMiss > 0
    ? Math.min(reportedMiss, Math.max(0, inputTokens - cacheRead))
    : Math.max(0, inputTokens - cacheRead);
  const tier = pricing.peak && input.at !== undefined && isPeakHour(input.at)
    ? pricing.peak
    : pricing;
  return tierCost(inputTokens, outputTokens, cacheRead, cacheMiss, tier);
}

function groupDigits(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function compactDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  let minutes = Math.floor(seconds / 60);
  let rest = Math.round(seconds % 60);
  if (rest >= 60) {
    minutes += 1;
    rest = 0;
  }
  return rest === 0 ? `${minutes}min` : `${minutes}min${rest}s`;
}

/**
 * FreeHand 风格的单行资源计量：轮次、上下文占用、累计 token（含缓存命中）、
 * 按当前模型单价估算的费用、上一轮耗时。只给模型参考，不写进历史消息。
 */
export function formatTurnMeter(input: {
  turn: number;
  usage: Usage;
  context: Pick<ContextUsageView, "used" | "limit" | "ceiling" | "ratio">;
  pricing?: UsagePricing;
  lastTurnMs?: number;
  /** 上一轮自身的用量：用于展示按轮增量与缓存命中/未命中 */
  lastTurnUsage?: Pick<
    Usage,
    "inputTokens" | "outputTokens" | "cacheReadTokens" | "promptCacheMissTokens"
  >;
  /** 调用时间；用于按高峰/空闲档估算费用 */
  at?: number;
}): string {
  const { usage, context } = input;
  const contextLimit = context.ceiling ?? context.limit;
  const estimatedTokens = Math.round(context.used / 1.28);
  const parts = [
    `第 ${Math.max(1, input.turn)} 轮`,
    `上下文 ${groupDigits(context.used)}/${groupDigits(contextLimit)} 字符 (${Math.round(context.ratio * 100)}%)`,
    `≈${groupDigits(estimatedTokens)} tokens`,
    `累计 ${groupDigits(usage.inputTokens)} 输入 / ${groupDigits(usage.outputTokens)} 输出`,
  ];
  if (usage.cacheReadTokens !== undefined) {
    parts.push(`缓存命中 ${groupDigits(usage.cacheReadTokens)}`);
  }
  if (input.lastTurnUsage) {
    const lastIn = finite(input.lastTurnUsage.inputTokens);
    const lastOut = finite(input.lastTurnUsage.outputTokens);
    const lastHit = finite(input.lastTurnUsage.cacheReadTokens);
    const lastMiss =
      input.lastTurnUsage.promptCacheMissTokens !== undefined
        ? finite(input.lastTurnUsage.promptCacheMissTokens)
        : Math.max(0, lastIn - lastHit);
    parts.push(`上轮增量 +${groupDigits(lastIn)} 输入 / +${groupDigits(lastOut)} 输出`);
    parts.push(`上轮命中 ${groupDigits(lastHit)} / 未命中 ${groupDigits(lastMiss)}`);
  }
  const cost = costOf({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    promptCacheMissTokens: usage.promptCacheMissTokens,
    ...(input.at !== undefined ? { at: input.at } : {}),
    pricing: input.pricing,
  });
  parts.push(cost === null ? "费用 未配置单价" : `费用约 ${cost.toFixed(4)}`);
  if (input.lastTurnMs !== undefined) {
    parts.push(`上轮耗时 ${compactDuration(input.lastTurnMs)}`);
  }
  return `[meter] ${parts.join(" | ")}`;
}

function parseLine(line: string): StoredUsage | null {
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    const at = typeof raw.at === "number" ? raw.at : 0;
    const botId = typeof raw.botId === "string" ? raw.botId : "";
    const model = typeof raw.model === "string" ? raw.model : "";
    const source =
      raw.source === "turn" || raw.source === "reflect" || raw.source === "proactive"
        ? raw.source
        : "turn";
    if (!at || !botId) return null;
    return {
      at,
      botId,
      model: model || "未标注",
      source,
      inputTokens: finite(raw.inputTokens),
      outputTokens: finite(raw.outputTokens),
      ...(raw.cacheReadTokens === undefined
        ? {}
        : { cacheReadTokens: finite(raw.cacheReadTokens) }),
      ...(raw.promptCacheMissTokens === undefined
        ? {}
        : { promptCacheMissTokens: finite(raw.promptCacheMissTokens) }),
    };
  } catch {
    return null;
  }
}

/** 追加式用量账本：按月落盘，查询时按本地日期聚合。 */
export class UsageStore {
  private readonly root: string;
  private readonly now: () => Date;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root: string, now: () => Date = () => new Date()) {
    this.root = root;
    this.now = now;
  }

  private get dir(): string {
    return path.join(this.root, "usage");
  }

  private fileFor(ms: number): string {
    return path.join(this.dir, monthKey(ms) + ".jsonl");
  }

  /** 追加一条用量；失败不阻塞主流程。 */
  record(input: UsageRecordInput): Promise<void> {
    const at = Number.isFinite(input.at) && input.at > 0 ? input.at : this.now().getTime();
    const botId = String(input.botId ?? "").slice(0, MAX_BOT_ID);
    const model = String(input.model ?? "").slice(0, MAX_MODEL) || "未标注";
    const inputTokens = Math.max(0, Math.floor(input.inputTokens || 0));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens || 0));
    const cacheReadTokens = Math.max(0, Math.floor(input.cacheReadTokens || 0));
    const promptCacheMissTokens = Math.max(0, Math.floor(input.promptCacheMissTokens || 0));
    if (!botId || inputTokens + outputTokens === 0) return Promise.resolve();
    const line = JSON.stringify({
      at,
      botId,
      model,
      source: input.source,
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(promptCacheMissTokens > 0 ? { promptCacheMissTokens } : {}),
    });
    this.chain = this.chain
      .then(async () => {
        await mkdir(this.dir, { recursive: true });
        await appendFile(this.fileFor(at), line + "\n", "utf8");
      })
      .catch(() => undefined);
    return this.chain.then(() => undefined);
  }

  async summary(options: {
    days: number;
    botId?: string;
    botIds?: string[];
    prices?: Record<string, UsagePricing>;
    at?: number;
  }): Promise<UsageView> {
    const days = Math.min(MAX_RANGE_DAYS, Math.max(1, Math.floor(options.days)));
    const until = options.at ?? this.now().getTime();
    const since = startOfDay(until - (days - 1) * 24 * 60 * 60 * 1000);
    const prices = options.prices ?? {};
    const allowed = options.botIds ? new Set(options.botIds) : null;
    const records: StoredUsage[] = [];

    const months = new Set<string>();
    for (let cursor = since; cursor <= until; cursor = nextDay(cursor)) {
      months.add(monthKey(cursor));
    }
    for (const month of months) {
      let text: string;
      try {
        text = await readFile(path.join(this.dir, month + ".jsonl"), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const parsed = parseLine(line);
        if (!parsed || parsed.at < since || parsed.at > until) continue;
        if (options.botId && parsed.botId !== options.botId) continue;
        if (allowed && !allowed.has(parsed.botId)) continue;
        records.push(parsed);
      }
    }

    const daily: UsageDayView[] = [];
    const dayMap = new Map<string, UsageDayView>();
    for (let cursor = since; cursor <= until; cursor = nextDay(cursor)) {
      const day: UsageDayView = {
        date: dayKey(cursor),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        cost: null,
        calls: 0,
      };
      dayMap.set(day.date, day);
      daily.push(day);
    }

    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      cost: null as number | null,
      calls: 0,
    };
    const modelMap = new Map<string, UsageBreakdownView>();
    const botMap = new Map<string, UsageBreakdownView>();
    const unpriced = new Set<string>();

    const addBreakdown = (
      map: Map<string, UsageBreakdownView>,
      key: string,
      label: string,
      record: StoredUsage,
      cost: number | null,
    ): void => {
      let entry = map.get(key);
      if (!entry) {
        entry = {
          key,
          label,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cost: null,
          calls: 0,
        };
        map.set(key, entry);
      }
      const total = record.inputTokens + record.outputTokens;
      entry.inputTokens += record.inputTokens;
      entry.outputTokens += record.outputTokens;
      entry.totalTokens += total;
      entry.calls += 1;
      if (cost !== null) entry.cost = (entry.cost ?? 0) + cost;
    };

    for (const record of records) {
      const total = record.inputTokens + record.outputTokens;
      const day = dayMap.get(dayKey(record.at));
      if (!day) continue;
      const pricing = prices[record.model];
      const cost = costOf({
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        cacheReadTokens: record.cacheReadTokens,
        promptCacheMissTokens: record.promptCacheMissTokens,
        at: record.at,
        pricing,
      });
      if (cost === null && total > 0) unpriced.add(record.model);

      day.inputTokens += record.inputTokens;
      day.outputTokens += record.outputTokens;
      day.cacheReadTokens += record.cacheReadTokens ?? 0;
      day.totalTokens += total;
      day.calls += 1;
      if (cost !== null) day.cost = (day.cost ?? 0) + cost;

      addBreakdown(modelMap, record.model, record.model, record, cost);
      addBreakdown(botMap, record.botId, record.botId, record, cost);

      totals.inputTokens += record.inputTokens;
      totals.outputTokens += record.outputTokens;
      totals.cacheReadTokens += record.cacheReadTokens ?? 0;
      totals.totalTokens += total;
      totals.calls += 1;
      if (cost !== null) totals.cost = (totals.cost ?? 0) + cost;
    }

    const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
    const byBot = [...botMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
    return {
      days,
      since,
      until,
      totals,
      daily,
      byModel,
      byBot,
      unpricedModels: [...unpriced].sort(),
    };
  }
}
