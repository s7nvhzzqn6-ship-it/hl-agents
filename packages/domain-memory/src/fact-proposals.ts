import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  FactProposalStatus,
  FactProposalView,
} from "@hl/contracts";
import { isValidFactKey } from "./facts.ts";
import { assertNoSecret } from "@hl/domain-security";

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const MAX_TEXT = 1_000;
const MAX_KEY = 80;
const MAX_ITEMS = 500;

export interface FactProposalInput {
  taskId: string;
  proposerId: string;
  targetBotId: string;
  key: string;
  value: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
}

export interface FactProposalRecord extends FactProposalView {
  schemaVersion: 1;
}

function fail(code: string, message: string): never {
  throw new Error(code + ": " + message);
}

function safeId(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value) || value === "." || value === "..") {
    fail("FACT_PROPOSAL_INVALID", "invalid " + label);
  }
  return value;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) {
    fail("FACT_PROPOSAL_INVALID", label + " must be a non-empty string");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) fail("FACT_PROPOSAL_INVALID", label + " is too long");
  return trimmed;
}

/**
 * 事实建议审核队列：建议接受后才写入目标 Bot 的事实库。
 * 追加式 JSONL，按 id 折叠出最新状态，保留提出/接受/拒绝审计。
 */
export class FactProposalStore {
  private readonly file: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "fact-proposals.jsonl");
  }

  async list(filter: {
    status?: FactProposalStatus;
    taskId?: string;
    limit?: number;
  } = {}): Promise<FactProposalRecord[]> {
    const records = [...(await this.readLatest()).values()];
    const filtered = records.filter((record) => {
      if (filter.status && record.status !== filter.status) return false;
      if (filter.taskId && record.taskId !== filter.taskId) return false;
      return true;
    });
    filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const limit = Math.max(1, Math.min(filter.limit ?? 100, MAX_ITEMS));
    return filtered.slice(0, limit);
  }

  async get(id: string): Promise<FactProposalRecord | null> {
    const safe = safeId(id, "proposal id");
    return (await this.readLatest()).get(safe) ?? null;
  }

  async pendingCount(): Promise<number> {
    return (await this.list({ status: "pending", limit: MAX_ITEMS })).length;
  }

  /** 同一任务、同一提议者、同一 key/value 只入队一次；重复回报返回原记录 */
  async enqueue(
    input: FactProposalInput,
  ): Promise<{ record: FactProposalRecord; created: boolean }> {
    const normalized: FactProposalInput = {
      taskId: safeId(input.taskId, "taskId"),
      proposerId: safeId(input.proposerId, "proposerId"),
      targetBotId: safeId(input.targetBotId, "targetBotId"),
      key: text(input.key, "key", MAX_KEY),
      value: assertNoSecret(text(input.value, "value", MAX_TEXT), "value"),
      evidence: assertNoSecret(text(input.evidence, "evidence", MAX_TEXT), "evidence"),
      confidence:
        input.confidence === "high" ||
        input.confidence === "medium" ||
        input.confidence === "low"
          ? input.confidence
          : fail("FACT_PROPOSAL_INVALID", "invalid confidence"),
    };
    if (!isValidFactKey(normalized.key)) {
      fail("FACT_PROPOSAL_INVALID", "invalid fact key: " + normalized.key);
    }
    return this.serial(async () => {
      const latest = await this.readLatest();
      for (const record of latest.values()) {
        if (
          record.taskId === normalized.taskId &&
          record.proposerId === normalized.proposerId &&
          record.key === normalized.key &&
          record.value === normalized.value
        ) {
          return { record, created: false };
        }
      }
      const now = new Date().toISOString();
      const record: FactProposalRecord = {
        schemaVersion: 1,
        id: "prop-" + randomUUID(),
        ...normalized,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
      await this.append(record);
      return { record, created: true };
    });
  }

  async accept(
    id: string,
    input: { factId: string; note?: string },
  ): Promise<FactProposalRecord> {
    return this.serial(async () => {
      const current = await this.requirePending(id);
      const now = new Date().toISOString();
      const next: FactProposalRecord = {
        ...current,
        status: "accepted",
        updatedAt: now,
        reviewedAt: now,
        factId: safeId(input.factId, "factId"),
        ...(input.note ? { reviewNote: input.note.slice(0, 500) } : {}),
      };
      await this.append(next);
      return next;
    });
  }

  async reject(id: string, note?: string): Promise<FactProposalRecord> {
    return this.serial(async () => {
      const current = await this.requirePending(id);
      const now = new Date().toISOString();
      const next: FactProposalRecord = {
        ...current,
        status: "rejected",
        updatedAt: now,
        reviewedAt: now,
        ...(note ? { reviewNote: note.slice(0, 500) } : {}),
      };
      await this.append(next);
      return next;
    });
  }

  /** Bot 被彻底删除时，把它名下的待审提案标记为 rejected，保留审计记录 */
  async discardByTargetBotId(botId: string): Promise<number> {
    return this.serial(async () => {
      const all = [...(await this.readLatest()).values()];
      const pending = all.filter(
        (record) => record.targetBotId === botId && record.status === "pending",
      );
      const now = new Date().toISOString();
      for (const record of pending) {
        await this.append({
          ...record,
          status: "rejected",
          updatedAt: now,
          reviewedAt: now,
          reviewNote: "target bot deleted",
        });
      }
      return pending.length;
    });
  }

  private async requirePending(id: string): Promise<FactProposalRecord> {
    const safe = safeId(id, "proposal id");
    const record = (await this.readLatest()).get(safe);
    if (!record) fail("FACT_PROPOSAL_NOT_FOUND", "proposal not found");
    if (record.status !== "pending") {
      fail("FACT_PROPOSAL_NOT_PENDING", "proposal is already " + record.status);
    }
    return record;
  }

  private async readLatest(): Promise<Map<string, FactProposalRecord>> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if (isMissing(error)) return new Map();
      throw error;
    }
    const latest = new Map<string, FactProposalRecord>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = normalizeRecord(JSON.parse(line));
        if (!record) continue;
        const previous = latest.get(record.id);
        if (!previous || record.updatedAt >= previous.updatedAt) {
          latest.set(record.id, record);
        }
      } catch {
        // 跳过损坏行，保留其余审计
      }
    }
    return latest;
  }

  private async append(record: FactProposalRecord): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await appendFile(this.file, JSON.stringify(record) + "\n", { mode: 0o600 });
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const task = this.chain.then(run, run);
    this.chain = task.catch(() => undefined);
    return task;
  }
}

function normalizeRecord(raw: unknown): FactProposalRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const status = value.status;
  if (value.schemaVersion !== 1) return null;
  if (status !== "pending" && status !== "accepted" && status !== "rejected") return null;
  if (typeof value.id !== "string" || typeof value.taskId !== "string") return null;
  if (typeof value.proposerId !== "string" || typeof value.targetBotId !== "string") return null;
  if (typeof value.key !== "string" || typeof value.value !== "string") return null;
  if (typeof value.evidence !== "string" || typeof value.createdAt !== "string") return null;
  if (typeof value.updatedAt !== "string") return null;
  const confidence = value.confidence;
  if (confidence !== "high" && confidence !== "medium" && confidence !== "low") return null;
  return {
    schemaVersion: 1,
    id: value.id,
    taskId: value.taskId,
    proposerId: value.proposerId,
    targetBotId: value.targetBotId,
    key: value.key,
    value: value.value,
    evidence: value.evidence,
    confidence,
    status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(typeof value.reviewedAt === "string" ? { reviewedAt: value.reviewedAt } : {}),
    ...(typeof value.reviewNote === "string" ? { reviewNote: value.reviewNote } : {}),
    ...(typeof value.factId === "string" ? { factId: value.factId } : {}),
  };
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  );
}