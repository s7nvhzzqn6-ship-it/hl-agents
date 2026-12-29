/**
 * Gateway 可观测性基础：
 * - 结构化日志（event + fields，递归脱敏 secret-like 字段，兼容旧 `(event) => void` logger）
 * - 请求 ID 生成
 * - 内存指标注册表（counter / gauge / histogram + 快照）
 * - 访问日志辅助
 */
import { randomUUID } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type LogFields = Record<string, unknown>;
export type LogSink = (entry: Record<string, unknown>) => void;

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SECRET_KEY_PATTERN =
  /(?:password|passwd|pwd|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|credential|session(?:id)?)/i;

const REDACTED = "[REDACTED]";

function redactValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    // 兜底：形如 Bearer <token> 的字符串不原样输出
    if (/^Bearer\s+\S+/i.test(value)) return "Bearer [REDACTED]";
    return value;
  }
  if (typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (depth > 8) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(item, seen, depth + 1);
    }
  }
  return out;
}

/** 递归脱敏对象中的密码/token/secret/cookie 等字段，不修改输入对象。 */
export function redactSecrets<T>(value: T): T {
  return redactValue(value, new WeakSet<object>(), 0) as T;
}

export interface LoggerOptions {
  sink?: LogSink;
  level?: LogLevel;
  /** 兼容别名 */
  minLevel?: LogLevel;
  fields?: LogFields;
  baseFields?: LogFields;
  now?: () => Date | number;
}

export interface StructuredLogger {
  /** 兼容旧 logger 函数：接受 `{ event, ...fields }` */
  (entry: LogFields): void;
  debug(event: string | LogFields, fields?: LogFields): void;
  info(event: string | LogFields, fields?: LogFields): void;
  warn(event: string | LogFields, fields?: LogFields): void;
  error(event: string | LogFields, fields?: LogFields): void;
  child(fields: LogFields): StructuredLogger;
}

function normalizeEntry(
  eventOrFields: string | LogFields,
  fields?: LogFields,
): { event: string; fields: LogFields } {
  if (typeof eventOrFields === "string") {
    return { event: eventOrFields, fields: fields ?? {} };
  }
  const { event, level: _level, ...rest } = eventOrFields;
  return {
    event: typeof event === "string" ? event : "log",
    fields: rest,
  };
}

function defaultSink(entry: Record<string, unknown>): void {
  try {
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  } catch {
    // 日志输出失败不影响主流程
  }
}

/**
 * 创建结构化 logger。返回函数对象，可直接作为旧版 GatewayLogger 使用。
 */
export function createLogger(options: LoggerOptions = {}): StructuredLogger {
  const sink = options.sink ?? defaultSink;
  const level = options.level ?? options.minLevel ?? "info";
  const minWeight = LEVEL_WEIGHT[level];
  const baseFields = options.fields ?? options.baseFields ?? {};
  const now = options.now ?? (() => new Date());

  const timestamp = (): string => {
    const value = now();
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  };

  const emit = (entryLevel: Exclude<LogLevel, "silent">, event: string, fields: LogFields): void => {
    if (LEVEL_WEIGHT[entryLevel] < minWeight) return;
    const merged = {
      ...redactSecrets(baseFields),
      ...redactSecrets(fields),
      level: entryLevel,
      time: timestamp(),
      event,
    };
    sink(merged);
  };

  const logAt = (
    entryLevel: Exclude<LogLevel, "silent">,
    eventOrFields: string | LogFields,
    fields?: LogFields,
  ): void => {
    const normalized = normalizeEntry(eventOrFields, fields);
    emit(entryLevel, normalized.event, normalized.fields);
  };

  const logger = ((record: LogFields): void => {
    const requested = record.level;
    const requestedLevel: Exclude<LogLevel, "silent"> =
      requested === "debug" || requested === "warn" || requested === "error" ? requested : "info";
    const normalized = normalizeEntry(record);
    emit(requestedLevel, normalized.event, normalized.fields);
  }) as StructuredLogger;

  logger.debug = (eventOrFields, fields) => logAt("debug", eventOrFields, fields);
  logger.info = (eventOrFields, fields) => logAt("info", eventOrFields, fields);
  logger.warn = (eventOrFields, fields) => logAt("warn", eventOrFields, fields);
  logger.error = (eventOrFields, fields) => logAt("error", eventOrFields, fields);
  logger.child = (fields) =>
    createLogger({
      sink,
      level,
      fields: { ...baseFields, ...fields },
      now,
    });

  return logger;
}

/** 生成短请求 ID（与既有 Gateway 访问日志长度一致）。 */
export function createRequestId(): string {
  return randomUUID().slice(0, 12);
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export type MetricLabelValue = string | number | boolean | null | undefined;
export type MetricLabels = Record<string, MetricLabelValue>;

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** 将标签序列化为 Prometheus 风格 `{a="1",b="2"}`（按 key 排序，空标签返回 ""）。 */
export function serializeLabels(labels?: MetricLabels): string {
  if (!labels) return "";
  const keys = Object.keys(labels)
    .filter((key) => labels[key] !== undefined)
    .sort();
  if (keys.length === 0) return "";
  const body = keys
    .map((key) => {
      const raw = labels[key];
      const value = raw === null ? "" : String(raw);
      return `${key}="${escapeLabelValue(value)}"`;
    })
    .join(",");
  return `{${body}}`;
}

export interface HistogramSnapshot {
  count: number;
  sum: number;
  min: number;
  max: number;
  avg: number;
}

export interface MetricsSnapshot {
  counters: Record<string, number>;
  gauges: Record<string, number>;
  histograms: Record<string, HistogramSnapshot>;
}

interface HistogramState {
  count: number;
  sum: number;
  min: number;
  max: number;
}

function assertMetricName(name: string): void {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError("Metric name must be a non-empty string");
  }
}

/**
 * 进程内指标注册表。所有指标按 `name{label="value"}` 序列化为扁平 map。
 */
export class MetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly histograms = new Map<string, HistogramState>();

  increment(
    name: string,
    amountOrLabels: number | MetricLabels = 1,
    maybeLabels?: MetricLabels,
  ): number {
    assertMetricName(name);
    const amount = typeof amountOrLabels === "number" ? amountOrLabels : 1;
    const labels = typeof amountOrLabels === "number" ? maybeLabels : amountOrLabels;
    if (!Number.isFinite(amount)) throw new RangeError(`Invalid counter increment for ${name}: ${amount}`);
    if (amount < 0) throw new RangeError(`Counter increment must be >= 0 for ${name}: ${amount}`);
    const key = name + serializeLabels(labels);
    const next = (this.counters.get(key) ?? 0) + amount;
    this.counters.set(key, next);
    return next;
  }

  /** increment 的别名 */
  inc(name: string, amountOrLabels: number | MetricLabels = 1, maybeLabels?: MetricLabels): number {
    return this.increment(name, amountOrLabels, maybeLabels);
  }

  /** counter 的便捷写法：同时支持 (name, amount, labels) 与 (name, labels, amount) */
  counter(
    name: string,
    amountOrLabels: number | MetricLabels = 1,
    labelsOrAmount?: MetricLabels | number,
  ): number {
    if (typeof amountOrLabels === "number") {
      const labels = typeof labelsOrAmount === "number" ? undefined : labelsOrAmount;
      return this.increment(name, amountOrLabels, labels);
    }
    const amount = typeof labelsOrAmount === "number" ? labelsOrAmount : 1;
    return this.increment(name, amount, amountOrLabels);
  }

  setGauge(name: string, value: number, labels?: MetricLabels): number {
    assertMetricName(name);
    if (!Number.isFinite(value)) throw new RangeError(`Invalid gauge value for ${name}: ${value}`);
    const key = name + serializeLabels(labels);
    this.gauges.set(key, value);
    return value;
  }

  /** gauge 的便捷写法 */
  gauge(name: string, value: number, labels?: MetricLabels): number {
    return this.setGauge(name, value, labels);
  }

  observe(name: string, value: number, labels?: MetricLabels): HistogramSnapshot {
    assertMetricName(name);
    if (!Number.isFinite(value)) throw new RangeError(`Invalid histogram value for ${name}: ${value}`);
    const key = name + serializeLabels(labels);
    const existing = this.histograms.get(key);
    if (!existing) {
      this.histograms.set(key, { count: 1, sum: value, min: value, max: value });
    } else {
      existing.count += 1;
      existing.sum += value;
      if (value < existing.min) existing.min = value;
      if (value > existing.max) existing.max = value;
    }
    return this.histogramSnapshot(key);
  }

  /** histogram 的便捷写法（同 observe） */
  histogram(name: string, value: number, labels?: MetricLabels): HistogramSnapshot {
    return this.observe(name, value, labels);
  }

  getCounter(name: string, labels?: MetricLabels): number {
    return this.counters.get(name + serializeLabels(labels)) ?? 0;
  }

  getGauge(name: string, labels?: MetricLabels): number | undefined {
    return this.gauges.get(name + serializeLabels(labels));
  }

  getHistogram(name: string, labels?: MetricLabels): HistogramSnapshot | undefined {
    const key = name + serializeLabels(labels);
    if (!this.histograms.has(key)) return undefined;
    return this.histogramSnapshot(key);
  }

  private histogramSnapshot(key: string): HistogramSnapshot {
    const state = this.histograms.get(key)!;
    return {
      count: state.count,
      sum: state.sum,
      min: state.min,
      max: state.max,
      avg: state.count > 0 ? state.sum / state.count : 0,
    };
  }

  reset(): void {
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
  }

  snapshot(): MetricsSnapshot {
    const counters: Record<string, number> = {};
    for (const [key, value] of this.counters) counters[key] = value;
    const gauges: Record<string, number> = {};
    for (const [key, value] of this.gauges) gauges[key] = value;
    const histograms: Record<string, HistogramSnapshot> = {};
    for (const key of this.histograms.keys()) histograms[key] = this.histogramSnapshot(key);
    return { counters, gauges, histograms };
  }
}

// ---------------------------------------------------------------------------
// Access log
// ---------------------------------------------------------------------------

export interface AccessLogInput {
  requestId: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  scope?: string;
  userId?: string;
  ip?: string;
  [field: string]: unknown;
}

/** 访问日志脱敏：邀请接受接口的路径段就是邀请 token，不能明文写入日志。 */
export function redactAccessPath(pathname: string): string {
  return pathname.replace(/^(\/api\/(?:friend|host)-invites\/)[^/]+(\/accept)$/, "$1:token$2");
}

export type AccessLogger = (input: AccessLogInput) => void;

/** 写入一条 `gateway.access` 结构化访问日志。 */
export function logAccess(
  logger: StructuredLogger | LogSink | undefined,
  input: AccessLogInput,
): void {
  if (!logger) return;
  const { path, ...rest } = input;
  const fields: LogFields = {
    ...rest,
    path: redactAccessPath(path),
    scope: input.scope ?? "gateway",
  };
  const maybeStructured = logger as Partial<StructuredLogger>;
  if (typeof maybeStructured.info === "function") {
    maybeStructured.info("gateway.access", fields);
  } else {
    logger({ event: "gateway.access", ...fields });
  }
}

export function createAccessLogger(
  logger: StructuredLogger | LogSink | undefined,
): AccessLogger {
  return (input) => logAccess(logger, input);
}
