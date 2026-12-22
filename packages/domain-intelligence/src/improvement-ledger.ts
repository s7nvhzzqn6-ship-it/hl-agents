import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "@hl/harness";

export type ImprovementKind = "rule" | "preference" | "skill" | "knowledge";
export type ImprovementStatus =
  | "candidate"
  | "trial"
  | "active"
  | "rejected"
  | "rolled_back";

export interface ImprovementEvaluation {
  /** 改前评分（同一回放集/同一口径） */
  before: number;
  after: number;
  delta: number;
  cases: number;
  passed: boolean;
  source: "preflight" | "replay" | "live" | "model";
  reason?: string;
  at: string;
}

export interface ImprovementTrial {
  successes: number;
  failures: number;
  netScore: number;
  startedAt: string;
  lastAt?: string;
}

export interface ImprovementEntry {
  id: string;
  botId: string;
  kind: ImprovementKind;
  targetId: string;
  title: string;
  sourceTurnIds: string[];
  status: ImprovementStatus;
  createdAt: string;
  updatedAt: string;
  evaluation?: ImprovementEvaluation;
  trial?: ImprovementTrial;
  retiredReason?: string;
}

export interface ImprovementsFile {
  version: 1;
  items: ImprovementEntry[];
  updatedAt: string;
}

const MAX_ITEMS = 120;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;
const SAFE_TARGET = /^[A-Za-z0-9._:\/-]+$/;

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}

/** targetId 只落盘不拼路径，允许知识文档的 `type/slug` 形式。 */
function assertSafeTarget(value: string): void {
  if (
    !SAFE_TARGET.test(value) ||
    value.startsWith("/") ||
    value.includes("..")
  ) {
    throw new Error("invalid target id: " + value);
  }
}

function emptyFile(now: Date): ImprovementsFile {
  return { version: 1, items: [], updatedAt: now.toISOString() };
}

function normalizeEvaluation(raw: unknown): ImprovementEvaluation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Partial<ImprovementEvaluation>;
  if (
    typeof item.before !== "number" ||
    typeof item.after !== "number" ||
    typeof item.cases !== "number"
  ) {
    return undefined;
  }
  return {
    before: item.before,
    after: item.after,
    delta: typeof item.delta === "number" ? item.delta : item.after - item.before,
    cases: Math.max(0, Math.floor(item.cases)),
    passed: item.passed !== false,
    source:
      item.source === "preflight" || item.source === "live" || item.source === "model"
        ? item.source
        : "replay",
    ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    at: typeof item.at === "string" ? item.at : new Date().toISOString(),
  };
}

function normalizeEntry(raw: unknown, fallbackAt: string): ImprovementEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<ImprovementEntry>;
  if (
    typeof item.id !== "string" ||
    typeof item.botId !== "string" ||
    typeof item.targetId !== "string" ||
    typeof item.title !== "string"
  ) {
    return null;
  }
  const kind: ImprovementKind =
    item.kind === "preference" || item.kind === "skill" || item.kind === "knowledge"
      ? item.kind
      : "rule";
  const status: ImprovementStatus =
    item.status === "candidate" ||
    item.status === "active" ||
    item.status === "rejected" ||
    item.status === "rolled_back"
      ? item.status
      : "trial";
  const trial =
    item.trial && typeof item.trial === "object"
      ? {
          successes: Math.max(0, Math.floor(item.trial.successes ?? 0)),
          failures: Math.max(0, Math.floor(item.trial.failures ?? 0)),
          netScore: Math.trunc(
            item.trial.netScore ??
              (item.trial.successes ?? 0) - (item.trial.failures ?? 0),
          ),
          startedAt:
            typeof item.trial.startedAt === "string" ? item.trial.startedAt : fallbackAt,
          ...(typeof item.trial.lastAt === "string" ? { lastAt: item.trial.lastAt } : {}),
        }
      : undefined;
  const evaluation = normalizeEvaluation(item.evaluation);
  return {
    id: item.id,
    botId: item.botId,
    kind,
    targetId: item.targetId,
    title: item.title,
    sourceTurnIds: Array.isArray(item.sourceTurnIds)
      ? item.sourceTurnIds.filter((id): id is string => typeof id === "string").slice(-10)
      : [],
    status,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : fallbackAt,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : fallbackAt,
    ...(evaluation ? { evaluation } : {}),
    ...(trial ? { trial } : {}),
    ...(typeof item.retiredReason === "string" ? { retiredReason: item.retiredReason } : {}),
  };
}

export interface ImprovementUpsertInput {
  kind: ImprovementKind;
  targetId: string;
  title: string;
  sourceTurnIds?: readonly string[];
  status?: ImprovementStatus;
  evaluation?: Omit<ImprovementEvaluation, "at" | "delta"> & { delta?: number };
  trial?: Omit<ImprovementTrial, "startedAt" | "netScore"> & {
    startedAt?: string;
    netScore?: number;
  };
  retiredReason?: string;
}

function normalizeTrialInput(
  previous: ImprovementTrial | undefined,
  input: ImprovementUpsertInput["trial"],
  at: string,
): ImprovementTrial | undefined {
  if (!input) return previous;
  const successes = Math.max(0, Math.floor(input.successes));
  const failures = Math.max(0, Math.floor(input.failures));
  return {
    successes,
    failures,
    netScore: failures + successes > 0 ? successes - failures : (input.netScore ?? 0),
    startedAt: previous?.startedAt ?? input.startedAt ?? at,
    lastAt: input.lastAt ?? at,
  };
}

export class ImprovementLedgerStore {
  private readonly botsRoot: string;
  private readonly now: () => Date;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string, options: { now?: () => Date } = {}) {
    this.botsRoot = botsRoot;
    this.now = options.now ?? (() => new Date());
  }

  file(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "learning", "improvements.json");
  }

  async read(botId: string): Promise<ImprovementsFile> {
    try {
      const raw = JSON.parse(await readFile(this.file(botId), "utf8")) as Partial<ImprovementsFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.items)) {
        const at = this.now().toISOString();
        const items = raw.items
          .map((item) => normalizeEntry(item, at))
          .filter((item): item is ImprovementEntry => Boolean(item))
          .slice(0, MAX_ITEMS);
        return {
          version: 1,
          items,
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : at,
        };
      }
    } catch {
      // 首次或损坏时从空账本开始
    }
    return emptyFile(this.now());
  }

  async list(botId: string, limit = 40): Promise<ImprovementEntry[]> {
    const file = await this.read(botId);
    return file.items.slice(0, Math.max(0, Math.floor(limit)));
  }

  /** 记录/更新一个改进候选（同一 kind+targetId 只保留一条，更新其评测与状态）。 */
  async record(botId: string, input: ImprovementUpsertInput): Promise<ImprovementEntry> {
    assertSafe(botId, "bot id");
    assertSafeTarget(input.targetId);
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const at = this.now().toISOString();
      const index = file.items.findIndex(
        (item) => item.kind === input.kind && item.targetId === input.targetId,
      );
      const previous = index >= 0 ? file.items[index]! : undefined;
      const evaluation = input.evaluation
        ? {
            before: input.evaluation.before,
            after: input.evaluation.after,
            delta:
              input.evaluation.delta ??
              input.evaluation.after - input.evaluation.before,
            cases: input.evaluation.cases,
            passed: input.evaluation.passed,
            source: input.evaluation.source,
            ...(input.evaluation.reason ? { reason: input.evaluation.reason } : {}),
            at,
          }
        : previous?.evaluation;
      const trial = normalizeTrialInput(previous?.trial, input.trial, at);
      const entry: ImprovementEntry = {
        id: previous?.id ?? "imp-" + randomUUID().slice(0, 8),
        botId,
        kind: input.kind,
        targetId: input.targetId,
        title: input.title,
        sourceTurnIds: [
          ...new Set([...(previous?.sourceTurnIds ?? []), ...(input.sourceTurnIds ?? [])]),
        ].slice(-10),
        status: input.status ?? previous?.status ?? "trial",
        createdAt: previous?.createdAt ?? at,
        updatedAt: at,
        ...(evaluation ? { evaluation } : {}),
        ...(trial ? { trial } : {}),
        ...(input.retiredReason ?? previous?.retiredReason
          ? { retiredReason: input.retiredReason ?? previous?.retiredReason }
          : {}),
      };
      if (index >= 0) file.items[index] = entry;
      else file.items.unshift(entry);
      file.items = file.items.slice(0, MAX_ITEMS);
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return entry;
    });
  }

  /** 更新已有改进的状态、试用统计或回滚原因；不存在的 target 会被忽略。 */
  async patch(
    botId: string,
    kind: ImprovementKind,
    targetId: string,
    patch: {
      status?: ImprovementStatus;
      trial?: Omit<ImprovementTrial, "startedAt" | "netScore"> & {
        startedAt?: string;
        netScore?: number;
      };
      retiredReason?: string;
    },
  ): Promise<ImprovementEntry | null> {
    assertSafe(botId, "bot id");
    assertSafeTarget(targetId);
    return await this.serial(botId, async () => {
      const file = await this.read(botId);
      const entry = file.items.find((item) => item.kind === kind && item.targetId === targetId);
      if (!entry) return null;
      const at = this.now().toISOString();
      let changed = false;
      if (patch.status && patch.status !== entry.status) {
        entry.status = patch.status;
        changed = true;
      }
      if (patch.retiredReason && patch.retiredReason !== entry.retiredReason) {
        entry.retiredReason = patch.retiredReason;
        changed = true;
      }
      if (patch.trial) {
        const previous = entry.trial;
        const successes = Math.max(0, Math.floor(patch.trial.successes));
        const failures = Math.max(0, Math.floor(patch.trial.failures));
        const trial: ImprovementTrial = {
          successes,
          failures,
          netScore: failures + successes > 0 ? successes - failures : (patch.trial.netScore ?? 0),
          startedAt: previous?.startedAt ?? patch.trial.startedAt ?? at,
          lastAt: patch.trial.lastAt ?? at,
        };
        if (
          !previous ||
          previous.successes !== trial.successes ||
          previous.failures !== trial.failures ||
          previous.netScore !== trial.netScore
        ) {
          entry.trial = trial;
          changed = true;
        }
      }
      if (!changed) return entry;
      entry.updatedAt = at;
      file.updatedAt = at;
      await atomicWriteJson(this.file(botId), file);
      return entry;
    });
  }

  private serial<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}
