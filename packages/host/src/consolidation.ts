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

export type ConsolidationItemType = "turn" | "remember" | "reflect";

/**
 * 待整合队列：在线回合只落队列，空闲时由后台 Worker 提升事实、落情景事件。
 * 队列持久化，进程重启后继续处理；同一证据的写入在各自存储里幂等。
 */
export interface ConsolidationItem {
  id: string;
  type: ConsolidationItemType;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface ConsolidationItemInput {
  type: ConsolidationItemType;
  payload: Record<string, unknown>;
}

const MAX_ITEMS = 2_000;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

export class ConsolidationStore {
  private readonly botsRoot: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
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
        createdAt: new Date().toISOString(),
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
    value.type === "turn" || value.type === "remember" || value.type === "reflect"
      ? value.type
      : null;
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  const payload =
    value.payload && typeof value.payload === "object" && !Array.isArray(value.payload)
      ? (value.payload as Record<string, unknown>)
      : null;
  if (!id || !type || !createdAt || !payload) return null;
  return { id, type, createdAt, payload };
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}
