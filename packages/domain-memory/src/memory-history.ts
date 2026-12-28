import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import type {
  MemoryHistoryActor,
  MemoryHistoryChangeView,
  MemoryHistoryRowView,
} from "@hl/contracts";

export type MemoryHistoryEntity = "fact" | "episode" | "category" | "memory";
export type MemoryHistoryAction =
  | "create"
  | "update"
  | "archive"
  | "restore"
  | "delete"
  | "lock";

export interface MemoryHistoryChangeRecord {
  entity: MemoryHistoryEntity;
  id: string;
  action: MemoryHistoryAction;
  /** 变更前快照，供撤销使用；不可撤销或脱敏时为 null */
  before: unknown | null;
  after: unknown | null;
  summary: string;
  beforeText?: string;
  afterText?: string;
}

export interface MemoryHistoryRowRecord {
  id: string;
  at: string;
  actor: MemoryHistoryActor;
  summary: string;
  changes: MemoryHistoryChangeRecord[];
  undoable: boolean;
  undoOf?: string;
  undoneBy?: string;
  runId?: string;
  skipped?: string[];
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const MAX_ROWS = 500;
const MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function assertSafe(value: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid bot id: " + value);
  }
}

/** 变更历史：~/.hl/bots/<id>/memory-history.jsonl，放在记忆 Git 仓库之外，Bot 不能改 */
export class MemoryHistoryStore {
  private readonly botsRoot: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  filePath(botId: string): string {
    assertSafe(botId);
    return path.join(this.botsRoot, botId, "memory-history.jsonl");
  }

  async list(botId: string): Promise<MemoryHistoryRowRecord[]> {
    const rows = await this.readAll(botId);
    return rows.reverse();
  }

  private async readAll(botId: string): Promise<MemoryHistoryRowRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath(botId), "utf8");
    } catch {
      return [];
    }
    const rows: MemoryHistoryRowRecord[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = normalizeRow(JSON.parse(line));
        if (parsed) rows.push(parsed);
      } catch {
        // skip corrupt line
      }
    }
    return rows;
  }

  async append(
    botId: string,
    input: {
      actor: MemoryHistoryActor;
      summary: string;
      changes: MemoryHistoryChangeRecord[];
      undoable?: boolean;
      undoOf?: string;
      runId?: string;
      skipped?: string[];
      now?: Date;
    },
  ): Promise<MemoryHistoryRowRecord> {
    const row: MemoryHistoryRowRecord = {
      id: "mh-" + randomUUID(),
      at: (input.now ?? new Date()).toISOString(),
      actor: input.actor,
      summary: input.summary.slice(0, 200),
      changes: input.changes.map((change) => ({
        ...change,
        summary: change.summary.slice(0, 240),
        ...(change.beforeText !== undefined ? { beforeText: change.beforeText.slice(0, 2_000) } : {}),
        ...(change.afterText !== undefined ? { afterText: change.afterText.slice(0, 2_000) } : {}),
      })),
      undoable: input.undoable !== false,
      ...(input.undoOf ? { undoOf: input.undoOf } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.skipped?.length ? { skipped: input.skipped.slice(0, 20) } : {}),
    };
    await this.serial(botId, async () => {
      const rows = await this.readAll(botId);
      rows.push(row);
      const cutoff = Date.now() - MAX_AGE_MS;
      const kept = rows.filter((entry) => Date.parse(entry.at) >= cutoff).slice(-MAX_ROWS);
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      // 重写确保条数/时间上限；体积很小（每 Bot 最多 500 行）
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, kept.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
      await renameWithRetry(temp, file);
    });
    return row;
  }

  async patch(
    botId: string,
    id: string,
    patch: Partial<Pick<MemoryHistoryRowRecord, "undoneBy">>,
  ): Promise<MemoryHistoryRowRecord | null> {
    let updated: MemoryHistoryRowRecord | null = null;
    await this.serial(botId, async () => {
      const rows = await this.readAll(botId);
      const row = rows.find((entry) => entry.id === id);
      if (!row) return;
      if (patch.undoneBy === undefined) delete row.undoneBy;
      else row.undoneBy = patch.undoneBy;
      updated = row;
      const file = this.filePath(botId);
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, rows.map((entry) => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
      await renameWithRetry(temp, file);
    });
    return updated;
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

export function historyRowView(row: MemoryHistoryRowRecord): MemoryHistoryRowView {
  return {
    id: row.id,
    at: row.at,
    actor: row.actor,
    summary: row.summary,
    undoable: row.undoable,
    changes: row.changes.map(
      (change): MemoryHistoryChangeView => ({
        entity: change.entity,
        id: change.id,
        action: change.action,
        summary: change.summary,
        ...(change.beforeText !== undefined ? { beforeText: change.beforeText } : {}),
        ...(change.afterText !== undefined ? { afterText: change.afterText } : {}),
      }),
    ),
    ...(row.undoOf ? { undoOf: row.undoOf } : {}),
    ...(row.undoneBy ? { undone: true } : {}),
    ...(row.runId ? { runId: row.runId } : {}),
    ...(row.skipped?.length ? { skipped: row.skipped } : {}),
  };
}

function normalizeRow(raw: unknown): MemoryHistoryRowRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" ? value.id : "";
  const at = typeof value.at === "string" ? value.at : "";
  const actor =
    value.actor === "tidy" || value.actor === "undo" || value.actor === "system" || value.actor === "user"
      ? (value.actor as MemoryHistoryActor)
      : null;
  if (!id || !at || !actor) return null;
  const changes = Array.isArray(value.changes)
    ? value.changes.flatMap((entry): MemoryHistoryChangeRecord[] => {
        if (!entry || typeof entry !== "object") return [];
        const change = entry as Record<string, unknown>;
        const entity =
          change.entity === "fact" ||
          change.entity === "episode" ||
          change.entity === "category" ||
          change.entity === "memory"
            ? (change.entity as MemoryHistoryEntity)
            : null;
        const action =
          change.action === "create" ||
          change.action === "update" ||
          change.action === "archive" ||
          change.action === "restore" ||
          change.action === "delete" ||
          change.action === "lock"
            ? (change.action as MemoryHistoryAction)
            : null;
        if (!entity || !action || typeof change.id !== "string") return [];
        return [
          {
            entity,
            id: change.id,
            action,
            before: change.before ?? null,
            after: change.after ?? null,
            summary: typeof change.summary === "string" ? change.summary : "",
            ...(typeof change.beforeText === "string" ? { beforeText: change.beforeText } : {}),
            ...(typeof change.afterText === "string" ? { afterText: change.afterText } : {}),
          },
        ];
      })
    : [];
  return {
    id,
    at,
    actor,
    summary: typeof value.summary === "string" ? value.summary : "",
    changes,
    undoable: value.undoable !== false,
    ...(typeof value.undoOf === "string" ? { undoOf: value.undoOf } : {}),
    ...(typeof value.undoneBy === "string" ? { undoneBy: value.undoneBy } : {}),
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(Array.isArray(value.skipped)
      ? { skipped: value.skipped.filter((entry): entry is string => typeof entry === "string").slice(0, 20) }
      : {}),
  };
}
