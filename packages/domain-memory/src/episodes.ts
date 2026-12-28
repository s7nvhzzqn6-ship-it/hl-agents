import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { assertNoSecret } from "@hl/domain-security";

/** 情景时间线：带时间戳的经历与状态变更，供时间推理与跨会话召回 */
export interface EpisodeRecord {
  id: string;
  topic: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  relatedKeys?: string[];
  createdAt: string;
  kind?: "event" | "journal";
  title?: string;
  summary?: string;
  categoryId?: string;
  status?: "active" | "archived";
  source?: "auto" | "manual" | "tidy" | "journal" | "legacy";
  locked?: boolean;
  tidyState?: "pending" | "done";
  updatedAt?: string;
  revision?: number;
  archivedReason?: string;
}

export interface EpisodeInput {
  topic?: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  relatedKeys?: string[];
  kind?: "event" | "journal";
  title?: string;
  summary?: string;
  categoryId?: string;
  status?: "active" | "archived";
  source?: "auto" | "manual" | "tidy" | "journal" | "legacy";
  locked?: boolean;
  tidyState?: "pending" | "done";
}

const MAX_BODY_CHARS = 2_000;
const MAX_SUMMARY_CHARS = 400;
const MAX_TOPIC_CHARS = 200;
const MAX_TITLE_CHARS = 120;
const MAX_EVIDENCE = 20;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

/**
 * 情景事件存储：~/.hl/bots/<id>/memory/structured/episodes.jsonl。
 * 只追加；同一 id 的更新追加新行，读取时取最后一行（与 FactStore 相同）。
 */
export class EpisodeStore {
  private readonly botsRoot: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  filePath(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "memory", "structured", "episodes.jsonl");
  }

  async list(botId: string): Promise<EpisodeRecord[]> {
    const file = this.filePath(botId);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return [];
    }
    const folded = new Map<string, EpisodeRecord>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = normalizeEpisode(JSON.parse(line));
        if (record) folded.set(record.id, record);
      } catch {
        // skip corrupt line
      }
    }
    return [...folded.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }

  async append(botId: string, input: EpisodeInput): Promise<EpisodeRecord | null> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(() => this.appendUnlocked(botId, input));
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  /** 更新同一条情景（追加新版本行）；只允许改展示与分类字段，正文仍会做密钥检查 */
  async update(
    botId: string,
    id: string,
    patch: Partial<
      Pick<
        EpisodeRecord,
        | "topic"
        | "body"
        | "occurredAt"
        | "title"
        | "summary"
        | "categoryId"
        | "status"
        | "locked"
        | "tidyState"
        | "source"
        | "archivedReason"
      >
    >,
  ): Promise<EpisodeRecord | null> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(async () => {
      const current = (await this.list(botId)).find((entry) => entry.id === id);
      if (!current) return null;
      const next: EpisodeRecord = { ...current };
      if (patch.topic !== undefined) next.topic = clip(patch.topic, MAX_TOPIC_CHARS);
      if (patch.body !== undefined) {
        const body = clip(patch.body, MAX_BODY_CHARS);
        if (!body) throw new Error("episode body is empty");
        assertNoSecret(body, "episode body");
        next.body = body;
      }
      if (patch.title !== undefined) next.title = clip(patch.title, MAX_TITLE_CHARS);
      if (patch.summary !== undefined) next.summary = clip(patch.summary, MAX_SUMMARY_CHARS);
      if (patch.categoryId !== undefined) next.categoryId = patch.categoryId || undefined;
      if (patch.occurredAt !== undefined) next.occurredAt = patch.occurredAt;
      if (patch.status !== undefined) next.status = patch.status;
      if (patch.locked !== undefined) next.locked = patch.locked;
      if (patch.tidyState !== undefined) next.tidyState = patch.tidyState;
      if (patch.source !== undefined) next.source = patch.source;
      if (patch.archivedReason !== undefined) next.archivedReason = patch.archivedReason;
      next.revision = (current.revision ?? 1) + 1;
      next.updatedAt = new Date().toISOString();
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await appendFile(file, JSON.stringify(next) + "\n", { mode: 0o600 });
      return next;
    });
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  /** 合并证据并写回摘要（用于合并重复情景） */
  async mergeEvidence(botId: string, id: string, evidenceIds: readonly string[]): Promise<EpisodeRecord | null> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(async () => {
      const current = (await this.list(botId)).find((entry) => entry.id === id);
      if (!current) return null;
      const next: EpisodeRecord = {
        ...current,
        evidenceIds: normalizeEvidence([...current.evidenceIds, ...evidenceIds]),
        revision: (current.revision ?? 1) + 1,
        updatedAt: new Date().toISOString(),
      };
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await appendFile(file, JSON.stringify(next) + "\n", { mode: 0o600 });
      return next;
    });
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  private async appendUnlocked(botId: string, input: EpisodeInput): Promise<EpisodeRecord | null> {
    const body = clip(input.body, MAX_BODY_CHARS);
    if (!body) return null;
    assertNoSecret(body, "episode body");
    const topic = clip(input.topic ?? "", MAX_TOPIC_CHARS);
    assertNoSecret(topic, "episode topic");
    const evidenceIds = normalizeEvidence(input.evidenceIds);
    if (evidenceIds.length === 0) return null;

    const existing = await this.list(botId);
    if (
      existing.some(
        (episode) =>
          (episode.status ?? "active") === "active" &&
          episode.evidenceIds.some((id) => evidenceIds.includes(id)),
      )
    ) {
      return null;
    }
    const now = new Date().toISOString();
    const kind = input.kind ?? (topic.startsWith(DAILY_TOPIC_PREFIX) ? "journal" : "event");
    const record: EpisodeRecord = {
      id: "ep-" + randomUUID(),
      topic,
      body,
      occurredAt: input.occurredAt,
      evidenceIds,
      createdAt: now,
      kind,
      status: input.status ?? "active",
      source: input.source ?? (kind === "journal" ? "journal" : "auto"),
      locked: input.locked ?? kind === "journal",
      tidyState: input.tidyState ?? (kind === "journal" ? "done" : "pending"),
      updatedAt: now,
      revision: 1,
      ...(input.title ? { title: clip(input.title, MAX_TITLE_CHARS) } : {}),
      ...(input.summary ? { summary: clip(input.summary, MAX_SUMMARY_CHARS) } : {}),
      ...(input.categoryId ? { categoryId: input.categoryId } : {}),
      ...(input.relatedKeys?.length ? { relatedKeys: input.relatedKeys.slice(0, 20) } : {}),
    };
    const file = this.filePath(botId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(file, JSON.stringify(record) + "\n", { mode: 0o600 });
    return record;
  }
}

function normalizeEpisode(raw: unknown): EpisodeRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" ? value.id : "";
  const body = typeof value.body === "string" ? clip(value.body, MAX_BODY_CHARS) : "";
  const occurredAt = typeof value.occurredAt === "string" ? value.occurredAt : "";
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  if (!id || !body || !occurredAt || !createdAt) return null;
  const kind = value.kind === "journal" ? "journal" : "event";
  const source =
    value.source === "manual" ||
    value.source === "tidy" ||
    value.source === "journal" ||
    value.source === "legacy" ||
    value.source === "auto"
      ? value.source
      : undefined;
  return {
    id,
    topic: typeof value.topic === "string" ? clip(value.topic, MAX_TOPIC_CHARS) : "",
    body,
    occurredAt,
    evidenceIds: normalizeEvidence(value.evidenceIds),
    createdAt,
    kind,
    ...(typeof value.title === "string" ? { title: clip(value.title, MAX_TITLE_CHARS) } : {}),
    ...(typeof value.summary === "string" ? { summary: clip(value.summary, MAX_SUMMARY_CHARS) } : {}),
    ...(typeof value.categoryId === "string" && value.categoryId ? { categoryId: value.categoryId } : {}),
    status: value.status === "archived" ? "archived" : "active",
    ...(source ? { source } : {}),
    ...(typeof value.locked === "boolean" ? { locked: value.locked } : {}),
    tidyState: value.tidyState === "pending" ? "pending" : "done",
    ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
    ...(typeof value.revision === "number" ? { revision: value.revision } : {}),
    ...(typeof value.archivedReason === "string" ? { archivedReason: value.archivedReason } : {}),
    ...(Array.isArray(value.relatedKeys)
      ? { relatedKeys: value.relatedKeys.filter((key): key is string => typeof key === "string").slice(0, 20) }
      : {}),
  };
}

function normalizeEvidence(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const id = entry.trim().slice(0, 200);
    if (!id || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= MAX_EVIDENCE) break;
  }
  return ids;
}

const DAILY_TOPIC_PREFIX = "daily:";
const DAILY_EVIDENCE_PREFIX = "daily-record:";

/** 本地日期 YYYY-MM-DD；不用 toISOString 以免跨时区把日期算错 */
export function localDateString(now = new Date()): string {
  const shifted = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 10);
}

export function normalizeJournalDate(raw?: unknown, now = new Date()): string {
  if (raw === undefined || raw === null || raw === "") return localDateString(now);
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    throw new Error("date 必须是 YYYY-MM-DD");
  }
  const date = raw.trim();
  const parsed = new Date(date + "T12:00:00.000Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("date 不是有效日期");
  }
  return date;
}

export function journalDateOf(episode: Pick<EpisodeRecord, "topic" | "occurredAt">): string {
  if (episode.topic.startsWith(DAILY_TOPIC_PREFIX)) {
    const date = episode.topic.slice(DAILY_TOPIC_PREFIX.length);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  }
  return localDateString(new Date(episode.occurredAt));
}

export function isDailyEpisode(episode: Pick<EpisodeRecord, "topic" | "kind">): boolean {
  return episode.kind === "journal" || episode.topic.startsWith(DAILY_TOPIC_PREFIX);
}

/** 从每日记录正文拆出标题与正文，保持对旧格式 `**标题**\n\n正文` 的兼容 */
export function splitJournalBody(record: Pick<EpisodeRecord, "body" | "title">): { title: string; text: string } {
  if (record.title) {
    const trimmed = record.body.trim();
    const legacy = /^\*\*([^\n]+?)\*\*\s*\n+([\s\S]+)$/.exec(trimmed);
    return { title: record.title, text: legacy ? legacy[2]!.trim() : trimmed };
  }
  const trimmed = record.body.trim();
  const match = /^\*\*([^\n]+?)\*\*\s*\n+([\s\S]+)$/.exec(trimmed);
  if (match) return { title: match[1]!.trim(), text: match[2]!.trim() };
  return { title: "", text: trimmed };
}

/**
 * 写入一条每日记录：topic 固定为 daily:YYYY-MM-DD，证据 id 由日期+内容哈希生成，
 * 同一内容重复调用幂等，不同内容允许同一天多条。
 */
export async function recordDailyEpisode(
  episodes: EpisodeStore,
  botId: string,
  input: { text: string; date?: unknown; title?: unknown; now?: Date },
): Promise<{ episode: EpisodeRecord | null; created: boolean; date: string }> {
  const date = normalizeJournalDate(input.date, input.now ?? new Date());
  if (typeof input.text !== "string" || !input.text.trim()) {
    throw new Error("text 不能为空");
  }
  const title = typeof input.title === "string" ? input.title.trim().slice(0, 80) : "";
  const text = input.text.trim();
  if (text.length > 1_000) throw new Error("每日记录最长 1000 字符");
  const body = title ? `**${title}**\n\n${text}` : text;
  const digest = createHash("sha256")
    .update(date + "\0" + title + "\0" + text)
    .digest("hex")
    .slice(0, 12);
  const evidenceId = DAILY_EVIDENCE_PREFIX + date + ":" + digest;
  const existing = (await episodes.list(botId)).find(
    (episode) =>
      (episode.status ?? "active") === "active" && episode.evidenceIds.includes(evidenceId),
  );
  if (existing) return { episode: existing, created: false, date };
  const episode = await episodes.append(botId, {
    topic: DAILY_TOPIC_PREFIX + date,
    body,
    occurredAt: date + "T12:00:00.000Z",
    evidenceIds: [evidenceId],
    relatedKeys: ["daily:" + date],
    kind: "journal",
    source: "journal",
    locked: true,
    tidyState: "done",
    categoryId: "events",
    ...(title ? { title } : {}),
  });
  if (!episode) {
    const fallback = (await episodes.list(botId)).find((entry) =>
      entry.evidenceIds.includes(evidenceId),
    );
    return { episode: fallback ?? null, created: false, date };
  }
  return { episode, created: true, date };
}

function clip(text: string, max: number): string {
  const value = text.trim();
  return value.length > max ? value.slice(0, max) : value;
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}
