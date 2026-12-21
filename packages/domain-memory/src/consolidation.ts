import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Windows 上文件可能被杀软/索引短暂占用；rename 失败时重试几次再放弃。 */
async function replaceFile(temp: string, file: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !["EPERM", "EBUSY", "EACCES"].includes(code) || attempt === 5) {
        throw error;
      }
      await delay(20 * (attempt + 1));
    }
  }
}

export type ConsolidationItemType = "turn" | "remember" | "reflect" | "suggest";

/**
 * 待整合队列：在线回合只落队列，空闲时由后台 Worker 提升事实、落情景事件。
 * 队列持久化，进程重启后继续处理；同一证据的写入在各自存储里幂等。
 */
export interface ConsolidationItem {
  id: string;
  type: ConsolidationItemType;
  createdAt: string;
  payload: Record<string, unknown>;
  /** 已尝试处理次数；旧队列条目默认 0 */
  attempts?: number;
  /** 最近一次失败原因，供排查与死信保留 */
  lastError?: string;
  /** 下一次可重试时间（ISO）；未到期不消费 */
  nextAttemptAt?: string;
  /** 超过重试上限后保留但不再消费 */
  status?: "pending" | "dead";
}

export interface ConsolidationItemInput {
  type: ConsolidationItemType;
  payload: Record<string, unknown>;
}

export interface ConsolidationStoreOptions {
  now?: () => Date;
}

const MAX_ITEMS = 2_000;
const MAX_ATTEMPTS = 5;
/** 1~4 次失败的退避：30 秒、2 分钟、10 分钟、1 小时 */
const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 3_600_000];
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

export class ConsolidationStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string, options: ConsolidationStoreOptions = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
  }

  filePath(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "memory", "structured", "pending.jsonl");
  }

  async list(botId: string): Promise<ConsolidationItem[]> {
    const file = this.filePath(botId);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return [];
    }
    const items: ConsolidationItem[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const item = normalizeItem(JSON.parse(line));
        if (item) items.push(item);
      } catch {
        // skip corrupt line
      }
    }
    return items;
  }

  async enqueue(botId: string, input: ConsolidationItemInput): Promise<ConsolidationItem> {
    const run = async (): Promise<ConsolidationItem> => {
      const item: ConsolidationItem = {
        id: "pending-" + randomUUID(),
        type: input.type,
        createdAt: this.now().toISOString(),
        payload: input.payload,
      };
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await appendFile(file, JSON.stringify(item) + "\n", { mode: 0o600 });
      return item;
    };
    return this.serial(botId, run);
  }

  /** 只删除已处理的条目；期间新入队的条目保留 */
  async remove(botId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    const run = async (): Promise<void> => {
      const file = this.filePath(botId);
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        return;
      }
      const kept = raw
        .split("\n")
        .filter((line) => {
          if (!line.trim()) return false;
          try {
            const parsed = JSON.parse(line) as { id?: unknown };
            return typeof parsed.id === "string" ? !drop.has(parsed.id) : false;
          } catch {
            return false;
          }
        })
        .slice(-MAX_ITEMS);
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, kept.length ? kept.join("\n") + "\n" : "", { mode: 0o600 });
      await replaceFile(temp, file);
    };
    await this.serial(botId, run);
  }

  /** 用户显式重试死信条目：清空失败状态，立刻回到待处理队列。 */
  async retryDead(botId: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const retry = new Set(ids);
    let changed = 0;
    await this.serial(botId, async () => {
      const file = this.filePath(botId);
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        return;
      }
      const lines = raw
        .split("\n")
        .map((line) => {
          if (!line.trim()) return "";
          try {
            const parsed = JSON.parse(line) as ConsolidationItem;
            if (parsed.id && retry.has(parsed.id) && parsed.status === "dead") {
              changed += 1;
              return JSON.stringify({
                ...parsed,
                status: "pending",
                attempts: 0,
                lastError: undefined,
                nextAttemptAt: undefined,
              });
            }
            return line;
          } catch {
            return line;
          }
        })
        .filter(Boolean);
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, lines.length ? lines.join("\n") + "\n" : "", { mode: 0o600 });
      await replaceFile(temp, file);
    });
    return changed;
  }

  /**
   * 处理失败：保留条目，记录尝试次数与退避时间；超过上限转死信，不再自动消费。
   * 这里不删除条目，避免一次模型/网络抖动永久丢失学习信号。
   */
  async markFailed(botId: string, item: ConsolidationItem, error: unknown): Promise<ConsolidationItem> {
    const attempts = (item.attempts ?? 0) + 1;
    const exhausted = attempts >= MAX_ATTEMPTS;
    const message = error instanceof Error ? error.message : String(error);
    const failed: ConsolidationItem = {
      ...item,
      attempts,
      lastError: message.slice(0, 500),
      ...(exhausted
        ? { status: "dead" as const, nextAttemptAt: undefined }
        : {
            status: "pending" as const,
            nextAttemptAt: new Date(
              this.now().getTime() + RETRY_DELAYS_MS[attempts - 1]!,
            ).toISOString(),
          }),
    };
    await this.serial(botId, async () => {
      const file = this.filePath(botId);
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        return;
      }
      const lines = raw
        .split("\n")
        .map((line) => {
          if (!line.trim()) return "";
          try {
            const parsed = JSON.parse(line) as { id?: unknown };
            return parsed.id === item.id ? JSON.stringify(failed) : line;
          } catch {
            return "";
          }
        })
        .filter(Boolean)
        .slice(-MAX_ITEMS);
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, lines.length ? lines.join("\n") + "\n" : "", { mode: 0o600 });
      await replaceFile(temp, file);
    });
    return failed;
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

function normalizeItem(raw: unknown): ConsolidationItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" ? value.id : "";
  const type =
    value.type === "turn" ||
    value.type === "remember" ||
    value.type === "reflect" ||
    value.type === "suggest"
      ? value.type
      : null;
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  const payload =
    value.payload && typeof value.payload === "object" && !Array.isArray(value.payload)
      ? (value.payload as Record<string, unknown>)
      : null;
  if (!id || !type || !createdAt || !payload) return null;
  const attempts =
    typeof value.attempts === "number" && Number.isFinite(value.attempts)
      ? Math.max(0, Math.floor(value.attempts))
      : 0;
  return {
    id,
    type,
    createdAt,
    payload,
    attempts,
    ...(typeof value.lastError === "string" ? { lastError: value.lastError.slice(0, 500) } : {}),
    ...(typeof value.nextAttemptAt === "string" ? { nextAttemptAt: value.nextAttemptAt } : {}),
    status: value.status === "dead" ? "dead" : "pending",
  };
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}
