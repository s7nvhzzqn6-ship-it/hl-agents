import { appendFile, mkdir, open, stat } from "node:fs/promises";
import path from "node:path";
import { logDirectory } from "@hl/harness";

/** 单轮用量与上下文指标；只写本地文件，不进对话历史。 */
export interface TurnMetricRecord {
  at: number;
  botId: string;
  turnId: string;
  model: string;
  status: string;
  /** 本轮耗时（毫秒） */
  durationMs: number;
  /** 本轮增量 token：与累计值区分，便于判断缓存是否整段失效 */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  promptCacheMissTokens: number;
  cacheHitRatio: number;
  /** 上下文构成（字符口径） */
  context: {
    system: number;
    tools: number;
    messages: number;
    used: number;
    limit: number;
  };
  /** 发给模型的完整消息条数 */
  messages: number;
  /** 历史消息字符数（不含当前轮用户输入） */
  historyChars: number;
  toolCalls: number;
  toolSequence?: string[];
  steps?: number;
  errorCode?: string;
  /** 上游 HTTP 状态；用于区分 400/401/429 等 */
  httpStatus?: number;
  changes?: { files: number; added: number; removed: number };
  /** 稳定前缀指纹：变化说明 system/tools 缓存前缀失效 */
  systemFingerprint?: string;
  toolsFingerprint?: string;
}

export interface ErrorStatRecord {
  at: number;
  botId: string;
  turnId?: string;
  code: string;
  httpStatus?: number;
  retryable?: boolean;
  message: string;
}

export interface ErrorCodeCount {
  code: string;
  count: number;
  retryable: number;
  lastAt: number;
  lastMessage: string;
}

export interface ErrorSummary {
  since: number;
  until: number;
  total: number;
  byCode: ErrorCodeCount[];
}

export interface TurnMetricQuery {
  limit?: number;
  botId?: string;
  botIds?: string[];
  since?: number;
  status?: string;
}

export interface LogQuery {
  limit?: number;
  botId?: string;
  botIds?: string[];
  since?: number;
  /** 事件名子串匹配；如 web.turn.error */
  event?: string;
}

const MAX_TAIL_BYTES = 512 * 1024;
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 50;

function monthKey(ms: number): string {
  const date = new Date(ms);
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
}

function dayKey(ms: number): string {
  const date = new Date(ms);
  return (
    date.getFullYear() +
    "-" +
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0")
  );
}

function clampLimit(value: unknown): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, parsed));
}

/** 多租户可见 Bot 过滤：botId 为精确查询，botIds 为允许集合。 */
function matchesBot(botId: unknown, options: { botId?: string; botIds?: string[] }): boolean {
  if (typeof botId !== "string") return false;
  if (options.botId && botId !== options.botId) return false;
  if (options.botIds && !options.botIds.includes(botId)) return false;
  return true;
}

/** 读文件尾部若干字节并按行拆开；大日志不整份读入内存。 */
async function readTailLines(file: string, maxBytes = MAX_TAIL_BYTES): Promise<string[]> {
  const info = await stat(file).catch(() => null);
  if (!info || info.size === 0) return [];
  const start = Math.max(0, info.size - maxBytes);
  const handle = await open(file, "r");
  try {
    const length = info.size - start;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    let text = buffer.toString("utf8");
    // 从文件中部截断时丢掉第一行残缺内容
    if (start > 0) {
      const next = text.indexOf("\n");
      text = next >= 0 ? text.slice(next + 1) : "";
    }
    return text.split("\n").filter((line) => line.trim());
  } finally {
    await handle.close();
  }
}

function parseLines<T>(lines: string[]): T[] {
  const out: T[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as T;
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch {
      // 损坏行忽略，不影响其它记录
    }
  }
  return out;
}

/** 日志文件名按天切分；返回最近的 N 天（含今天） */
function recentDayFiles(directory: string, days: number, prefix: string, now: number): string[] {
  const files: string[] = [];
  for (let offset = 0; offset < days; offset += 1) {
    const key = dayKey(now - offset * 24 * 60 * 60 * 1000);
    files.push(path.join(directory, prefix + key + ".jsonl"));
  }
  return files;
}

/** 把上游 HTTP 状态归类成稳定的错误码；已有 code 时优先保留。 */
export function classifyErrorCode(status: number | undefined, code?: string): string {
  if (code) return code;
  if (status === 401 || status === 403) return "AUTH_REQUIRED";
  if (status === 429) return "RATE_LIMITED";
  if (status === 408) return "TIMEOUT";
  return "PROVIDER_ERROR";
}

/**
 * 本地可观测数据：按轮 metrics、结构化错误计数和宿主日志读取。
 * 写入失败一律静默，不能影响对话主流程。
 */
export class DiagnosticsStore {
  private readonly root: string;
  private readonly now: () => number;

  constructor(root: string, now: () => number = Date.now) {
    this.root = root;
    this.now = now;
  }

  private get metricsDir(): string {
    return path.join(this.root, "metrics");
  }

  private turnFile(ms: number): string {
    return path.join(this.metricsDir, "turns-" + monthKey(ms) + ".jsonl");
  }

  private errorFile(ms: number): string {
    return path.join(this.metricsDir, "errors-" + monthKey(ms) + ".jsonl");
  }

  async recordTurn(record: TurnMetricRecord): Promise<void> {
    await this.append(this.turnFile(record.at), record);
  }

  async recordError(record: ErrorStatRecord): Promise<void> {
    await this.append(this.errorFile(record.at), record);
  }

  private async append(file: string, record: unknown): Promise<void> {
    try {
      await mkdir(this.metricsDir, { recursive: true, mode: 0o700 });
      await appendFile(file, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch {
      // 可观测数据写入失败不影响对话
    }
  }

  /** 最近若干轮指标，新的在前。 */
  async recentTurns(query: TurnMetricQuery = {}): Promise<TurnMetricRecord[]> {
    const limit = clampLimit(query.limit);
    const since = query.since ?? 0;
    const now = this.now();
    const files = [this.turnFile(now), this.turnFile(now - 31 * 24 * 60 * 60 * 1000)];
    const out: TurnMetricRecord[] = [];
    for (const file of new Set(files)) {
      const records = parseLines<TurnMetricRecord>(await readTailLines(file));
      for (const record of records) {
        if (typeof record?.at !== "number" || record.at < since) continue;
        if (!matchesBot(record.botId, query)) continue;
        if (query.status && record.status !== query.status) continue;
        out.push(record);
      }
    }
    out.sort((a, b) => b.at - a.at);
    return out.slice(0, limit);
  }

  /** 最近若干条错误记录，新的在前。 */
  async recentErrors(options: { limit?: number; botId?: string; botIds?: string[]; code?: string; since?: number } = {}): Promise<ErrorStatRecord[]> {
    const limit = clampLimit(options.limit);
    const since = options.since ?? 0;
    const now = this.now();
    const files = [this.errorFile(now), this.errorFile(now - 31 * 24 * 60 * 60 * 1000)];
    const out: ErrorStatRecord[] = [];
    for (const file of new Set(files)) {
      const records = parseLines<ErrorStatRecord>(await readTailLines(file));
      for (const record of records) {
        if (typeof record?.at !== "number" || record.at < since) continue;
        if (!matchesBot(record.botId, options)) continue;
        if (options.code && record.code !== options.code) continue;
        out.push(record);
      }
    }
    out.sort((a, b) => b.at - a.at);
    return out.slice(0, limit);
  }

  /** 按错误码聚合计数；用于判断 AUTH/CONTENT/PROVIDER 各类错误的占比。 */
  async errorSummary(options: { days?: number; botId?: string; botIds?: string[] } = {}): Promise<ErrorSummary> {
    const days = Math.max(1, Math.min(366, Math.floor(options.days ?? 7)));
    const until = this.now();
    const since = until - (days - 1) * 24 * 60 * 60 * 1000;
    const files = new Set<string>();
    for (let offset = 0; offset < days; offset += 1) {
      files.add(this.errorFile(until - offset * 24 * 60 * 60 * 1000));
    }
    const map = new Map<string, ErrorCodeCount>();
    let total = 0;
    for (const file of files) {
      for (const record of parseLines<ErrorStatRecord>(await readTailLines(file))) {
        if (typeof record?.at !== "number" || record.at < since || record.at > until) continue;
        if (!matchesBot(record.botId, options)) continue;
        total += 1;
        const entry = map.get(record.code) ?? {
          code: record.code,
          count: 0,
          retryable: 0,
          lastAt: 0,
          lastMessage: "",
        };
        entry.count += 1;
        if (record.retryable) entry.retryable += 1;
        if (record.at >= entry.lastAt) {
          entry.lastAt = record.at;
          entry.lastMessage = typeof record.message === "string" ? record.message.slice(0, 300) : "";
        }
        map.set(record.code, entry);
      }
    }
    return {
      since,
      until,
      total,
      byCode: [...map.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
    };
  }

  /** 宿主 JSONL 日志；按事件名 / Bot / 时间过滤，新的在前。 */
  async recentLogs(query: LogQuery = {}): Promise<Array<Record<string, unknown>>> {
    const limit = clampLimit(query.limit);
    const since = query.since ?? 0;
    const now = this.now();
    const directory = logDirectory();
    // 日志按天分文件：按查询范围决定最多读几天，避免 7 天筛选只看到今天。
    const days = since
      ? Math.min(8, Math.max(1, Math.ceil((now - since) / (24 * 60 * 60 * 1000)) + 1))
      : 2;
    const files = recentDayFiles(directory, days, "hl-", now);
    const out: Array<Record<string, unknown>> = [];
    for (const file of files) {
      for (const entry of parseLines<Record<string, unknown>>(await readTailLines(file))) {
        const at = typeof entry.ts === "string" ? Date.parse(entry.ts) : NaN;
        if (Number.isFinite(at) && at < since) continue;
        if (!matchesBot(entry.botId, query)) continue;
        if (query.event && !String(entry.event ?? "").includes(query.event)) continue;
        out.push(entry);
      }
    }
    // 日志文件按天写入，同一天内天然有序；跨天按时间重新排序
    out.sort((a, b) => {
      const atA = typeof a.ts === "string" ? Date.parse(a.ts) : 0;
      const atB = typeof b.ts === "string" ? Date.parse(b.ts) : 0;
      return atB - atA;
    });
    return out.slice(0, limit);
  }
}
