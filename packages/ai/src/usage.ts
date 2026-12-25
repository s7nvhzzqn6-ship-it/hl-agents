import type { Usage } from "./types.ts";

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function providedNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 统一 Token 口径：
 * - inputTokens 是总输入 token（已包含缓存命中部分，不能再和 cacheReadTokens 相加）；
 * - cacheReadTokens 是 inputTokens 的子集，钳制在 [0, inputTokens]；
 * - 供应商只报了命中或未命中一侧时推导另一侧；
 * - promptCacheMissTokens 一律与 inputTokens - cacheReadTokens 对齐，不采信矛盾值。
 */
export function normalizeUsage(input?: Partial<Usage> | null): Usage {
  const raw = input ?? {};
  const inputTokens = nonNegativeInt(raw.inputTokens);
  const outputTokens = nonNegativeInt(raw.outputTokens);
  const hasCacheRead = providedNumber(raw.cacheReadTokens);
  const hasMiss = providedNumber(raw.promptCacheMissTokens);

  let cacheRead: number | undefined;
  if (hasCacheRead) {
    cacheRead = Math.min(nonNegativeInt(raw.cacheReadTokens), inputTokens);
  } else if (hasMiss) {
    const miss = Math.min(nonNegativeInt(raw.promptCacheMissTokens), inputTokens);
    cacheRead = Math.max(0, inputTokens - miss);
  }
  const miss =
    cacheRead !== undefined
      ? Math.max(0, inputTokens - cacheRead)
      : hasMiss
        ? Math.min(nonNegativeInt(raw.promptCacheMissTokens), inputTokens)
        : undefined;

  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(miss !== undefined ? { promptCacheMissTokens: miss } : {}),
  };
}

/** 聚合多次调用的 usage；缓存字段按汇总后的总输入重新对齐。 */
export function mergeUsage(...inputs: Array<Partial<Usage> | null | undefined>): Usage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead: number | undefined;
  let cacheMiss: number | undefined;
  for (const raw of inputs) {
    if (!raw) continue;
    const usage = normalizeUsage(raw);
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    if (usage.cacheReadTokens !== undefined) {
      cacheRead = (cacheRead ?? 0) + usage.cacheReadTokens;
    }
    if (usage.promptCacheMissTokens !== undefined) {
      cacheMiss = (cacheMiss ?? 0) + usage.promptCacheMissTokens;
    }
  }
  return normalizeUsage({
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheMiss !== undefined ? { promptCacheMissTokens: cacheMiss } : {}),
  });
}

/** 取缓存命中 token：兼容只记录未命中数的旧数据，始终不超过总输入。 */
export function cacheReadOf(
  usage: Pick<Usage, "inputTokens" | "cacheReadTokens" | "promptCacheMissTokens"> | undefined,
): number {
  if (!usage) return 0;
  const inputTokens = nonNegativeInt(usage.inputTokens);
  if (providedNumber(usage.cacheReadTokens)) {
    return Math.min(nonNegativeInt(usage.cacheReadTokens), inputTokens);
  }
  if (providedNumber(usage.promptCacheMissTokens)) {
    const miss = Math.min(nonNegativeInt(usage.promptCacheMissTokens), inputTokens);
    return Math.max(0, inputTokens - miss);
  }
  return 0;
}

/** 缓存未命中 token = 总输入 - 缓存命中（即 inputTokens - cacheReadTokens）。 */
export function cacheMissOf(
  usage: Pick<Usage, "inputTokens" | "cacheReadTokens" | "promptCacheMissTokens"> | undefined,
): number {
  if (!usage) return 0;
  return Math.max(0, nonNegativeInt(usage.inputTokens) - cacheReadOf(usage));
}
