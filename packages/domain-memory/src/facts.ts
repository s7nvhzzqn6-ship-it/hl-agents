import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { assertNoSecret } from "@hl/domain-security";

export type MemoryStatus = "active" | "superseded";
export type Volatility = "persistent" | "evolving";
export type FactSource = "user_explicit" | "repeated" | "inferred";

/**
 * 按键事实：同一 key 表达同一条信息，只有同键冲突时才撤销旧条。
 * 旧条保留为 superseded，供审计；检索默认只取 active。
 */
export interface FactRecord {
  id: string;
  key: string;
  body: string;
  status: MemoryStatus;
  supersedesId?: string;
  volatility: Volatility;
  source: FactSource;
  evidenceIds: string[];
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  createdAt: string;
  updatedAt: string;
  categoryId?: string;
  locked?: boolean;
  updatedBy?: "user" | "tidy" | "auto" | "system";
}

export interface FactInput {
  key: string;
  body: string;
  volatility?: Volatility;
  source: FactSource;
  evidenceIds: string[];
  observedAt?: string;
  validFrom?: string;
  categoryId?: string;
  locked?: boolean;
  updatedBy?: "user" | "tidy" | "auto" | "system";
}

/**
 * key 命名规范：2–4 段小写点分，每段 [a-z][a-z0-9_]*，总长 ≤ 80。
 * 第一段限定命名空间：user / contact / project / tool。
 * 中文等自然语言内容放 body，不进 key。
 */
export const FACT_NAMESPACES = ["user", "contact", "project", "tool"] as const;
export const FACT_KEY_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,3}$/;
const MAX_KEY_CHARS = 80;
const MAX_BODY_CHARS = 800;
const MAX_EVIDENCE = 20;
const MAX_PROMPT_CHARS = 6_000;
const MAX_PROJECTION_CHARS = 4_000;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

export const FACT_PROJECTION_BEGIN = "<!-- hl:facts:begin -->";
export const FACT_PROJECTION_END = "<!-- hl:facts:end -->";

export function isValidFactKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_KEY_CHARS) return false;
  if (!FACT_KEY_PATTERN.test(key)) return false;
  const namespace = key.slice(0, key.indexOf("."));
  return (FACT_NAMESPACES as readonly string[]).includes(namespace);
}

function formatFactLines(facts: readonly FactRecord[], maxChars: number): string {
  if (facts.length === 0) return "";
  const lines = ["Known long-term facts about the user (active only):"];
  let size = lines[0]!.length;
  for (const fact of facts) {
    const since = (fact.validFrom ?? fact.observedAt).slice(0, 10);
    const line = "- [" + fact.key + "] " + fact.body + (since ? " (since " + since + ")" : "");
    if (size + line.length + 1 > maxChars) break;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

/** 注入 system prompt 的生效事实；persistent 排在 evolving 前，避免被近因淹没 */
export function formatFactsForPrompt(
  facts: readonly FactRecord[],
  maxChars = MAX_PROMPT_CHARS,
): string {
  const active = facts
    .filter((fact) => fact.status === "active")
    .sort((a, b) => {
      if (a.volatility !== b.volatility) return a.volatility === "persistent" ? -1 : 1;
      return a.key.localeCompare(b.key);
    });
  return formatFactLines(active, maxChars);
}

const QUERY_ALIASES: Record<string, string[]> = {
  代码: ["code", "coding", "function", "refactor"],
  测试: ["test", "testing", "unit"],
  风格: ["style", "code", "communication"],
  决策: ["decision", "decide"],
  沟通: ["communication", "tone"],
  时间: ["time", "due", "schedule"],
  截止: ["due", "deadline"],
  偏好: ["prefs", "preference"],
  名字: ["name", "display"],
  项目: ["project"],
  工作: ["job", "work"],
};

function tokenizeText(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []) tokens.add(word);
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (const character of run) tokens.add(character);
    for (let index = 0; index < run.length - 1; index += 1) {
      tokens.add(run.slice(index, index + 2));
    }
  }
  for (const token of [...tokens]) {
    for (const alias of QUERY_ALIASES[token] ?? []) tokens.add(alias);
  }
  return tokens;
}

export interface FactRankingOptions {
  maxChars?: number;
  maxEvolving?: number;
}

/**
 * 按当前问题挑选事实：persistent 全量保留（中文提问无法与英文 key 做 token 重合），
 * 只对 evolving 做确定性重排，避免把全部事实堆进上下文。
 */
export function rankFactsForQuery(
  facts: readonly FactRecord[],
  query: string,
  options: FactRankingOptions = {},
): string {
  if (!query.trim()) return formatFactsForPrompt(facts);
  const active = facts.filter((fact) => fact.status === "active");
  const persistent = active
    .filter((fact) => fact.volatility === "persistent")
    .sort((a, b) => a.key.localeCompare(b.key));
  const queryTokens = tokenizeText(query);
  const scored = active
    .filter((fact) => fact.volatility === "evolving")
    .map((fact) => {
      const factTokens = tokenizeText(fact.key + " " + fact.body);
      let score = 0;
      for (const token of queryTokens) {
        if (factTokens.has(token)) score += 1;
        if ((FACT_NAMESPACES as readonly string[]).includes(token)) score += 1;
      }
      return { fact, score };
    })
    .sort((a, b) => b.score - a.score || a.fact.key.localeCompare(b.fact.key));
  const selected = [
    ...persistent,
    ...scored.slice(0, options.maxEvolving ?? 8).map((entry) => entry.fact),
  ];
  return formatFactLines(selected, options.maxChars ?? MAX_PROMPT_CHARS);
}

/** MEMORY.md 里由宿主维护的投影块；块外内容视为手写笔记，原样保留 */
export function renderFactProjection(facts: readonly FactRecord[]): string {
  const active = facts
    .filter((fact) => fact.status === "active")
    .sort((a, b) => {
      if (a.volatility !== b.volatility) return a.volatility === "persistent" ? -1 : 1;
      return a.key.localeCompare(b.key);
    });
  if (active.length === 0) return "";

  const lines = [FACT_PROJECTION_BEGIN, "## 长期记忆（自动同步）", ""];
  let size = lines.join("\n").length;
  for (const fact of active) {
    const line = "- `" + fact.key + "` " + fact.body;
    if (size + line.length + 1 > MAX_PROJECTION_CHARS) break;
    lines.push(line);
    size += line.length + 1;
  }
  lines.push(FACT_PROJECTION_END);
  return lines.join("\n");
}

export function stripFactProjection(markdown: string): string {
  const begin = markdown.indexOf(FACT_PROJECTION_BEGIN);
  if (begin < 0) return markdown;
  const end = markdown.indexOf(FACT_PROJECTION_END, begin);
  if (end < 0) return markdown;
  const before = markdown.slice(0, begin).replace(/\s+$/, "");
  const after = markdown.slice(end + FACT_PROJECTION_END.length).replace(/^\s+/, "");
  return [before, after].filter(Boolean).join("\n\n");
}

export function applyFactProjection(existing: string, facts: readonly FactRecord[]): string {
  const block = renderFactProjection(facts);
  const beginIndex = existing.indexOf(FACT_PROJECTION_BEGIN);
  const endIndex =
    beginIndex >= 0 ? existing.indexOf(FACT_PROJECTION_END, beginIndex) : -1;
  let next: string;
  if (beginIndex >= 0 && endIndex > beginIndex) {
    const before = existing.slice(0, beginIndex).replace(/\s+$/, "");
    const after = existing
      .slice(endIndex + FACT_PROJECTION_END.length)
      .replace(/^\s+/, "");
    next = [before, block, after].filter(Boolean).join("\n\n");
  } else {
    next = [existing.trim(), block].filter(Boolean).join("\n\n");
  }
  return next ? next + "\n" : "";
}

/**
 * 按键事实存储：~/.hl/bots/<id>/memory/structured/facts.jsonl。
 * 只追加：撤销不删除旧行，而是追加一条 status=superseded 的新版本；
 * 读取时按 id 取最后一行，天然保留审计轨迹。
 */
export class FactStore {
  private readonly botsRoot: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  filePath(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "memory", "structured", "facts.jsonl");
  }

  async list(botId: string): Promise<FactRecord[]> {
    const file = this.filePath(botId);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return [];
    }
    const folded = new Map<string, FactRecord>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = normalizeFactRecord(parsed);
      if (record) folded.set(record.id, record);
    }
    return [...folded.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async active(botId: string): Promise<FactRecord[]> {
    return (await this.list(botId)).filter((fact) => fact.status === "active");
  }

  /** 同一 key 已有不同内容时撤销旧条；内容相同则视为重复写入，不产生新版本 */
  async record(
    botId: string,
    input: FactInput,
  ): Promise<{ fact: FactRecord; superseded: FactRecord[]; created: boolean }> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(() => this.recordUnlocked(botId, input));
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  /** 遗忘一条生效事实：只追加 superseded 版本，不删除审计行 */
  async retire(botId: string, id: string): Promise<FactRecord | null> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(async () => {
      const current = await this.list(botId);
      const fact = current.find((entry) => entry.id === id && entry.status === "active");
      if (!fact) return null;
      const now = new Date().toISOString();
      const retired: FactRecord = {
        ...fact,
        status: "superseded",
        validTo: now,
        updatedAt: now,
      };
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await appendFile(file, JSON.stringify(retired) + "\n", { mode: 0o600 });
      return retired;
    });
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  /** 只改分类/锁定等元数据：追加同一 id 的新行，不产生新版本、不重置 validFrom */
  async patchMeta(
    botId: string,
    id: string,
    patch: { categoryId?: string | null; locked?: boolean },
  ): Promise<FactRecord | null> {
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(async () => {
      const current = await this.list(botId);
      const fact = current.find((entry) => entry.id === id && entry.status === "active");
      if (!fact) return null;
      const next: FactRecord = {
        ...fact,
        updatedAt: new Date().toISOString(),
        ...(patch.categoryId !== undefined
          ? patch.categoryId
            ? { categoryId: patch.categoryId }
            : { categoryId: undefined }
          : {}),
        ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
      };
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await appendFile(file, JSON.stringify(next) + "\n", { mode: 0o600 });
      return next;
    });
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }

  private async recordUnlocked(
    botId: string,
    input: FactInput,
  ): Promise<{ fact: FactRecord; superseded: FactRecord[]; created: boolean }> {
    const key = input.key.trim();
    if (!isValidFactKey(key)) throw new Error("invalid fact key: " + key);
    const body = clip(input.body, MAX_BODY_CHARS);
    if (!body) throw new Error("fact body is empty");
    assertNoSecret(body, "fact body");
    const evidenceIds = normalizeEvidence(input.evidenceIds);
    if (evidenceIds.length === 0) throw new Error("fact requires an evidence id");

    const now = new Date().toISOString();
    const current = await this.list(botId);
    const sameKey = current.filter((fact) => fact.status === "active" && fact.key === key);
    const duplicate = sameKey.find((fact) => fact.body === body);
    if (duplicate) return { fact: duplicate, superseded: [], created: false };

    const superseded = sameKey.map((old) => ({
      ...old,
      status: "superseded" as const,
      validTo: now,
      updatedAt: now,
    }));
    const latest = [...sameKey].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const fact: FactRecord = {
      id: "fact-" + randomUUID(),
      key,
      body,
      status: "active",
      volatility: input.volatility ?? "persistent",
      source: input.source,
      evidenceIds,
      observedAt: input.observedAt ?? now,
      createdAt: now,
      updatedAt: now,
      ...(latest ? { supersedesId: latest.id } : {}),
      ...(input.validFrom ? { validFrom: input.validFrom } : {}),
      ...(input.categoryId ? { categoryId: input.categoryId } : {}),
      ...(input.locked !== undefined ? { locked: input.locked } : {}),
      ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
    };

    const file = this.filePath(botId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const lines = [...superseded, fact].map((record) => JSON.stringify(record)).join("\n");
    await appendFile(file, lines + "\n", { mode: 0o600 });
    return { fact, superseded, created: true };
  }
}

function normalizeFactRecord(raw: unknown): FactRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" ? value.id : "";
  const key = typeof value.key === "string" ? value.key : "";
  const body = typeof value.body === "string" ? clip(value.body, MAX_BODY_CHARS) : "";
  const status = value.status === "superseded" ? "superseded" : value.status === "active" ? "active" : null;
  const volatility =
    value.volatility === "evolving" ? "evolving" : value.volatility === "persistent" ? "persistent" : null;
  const source =
    value.source === "user_explicit" || value.source === "repeated" || value.source === "inferred"
      ? value.source
      : null;
  const observedAt = typeof value.observedAt === "string" ? value.observedAt : "";
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  const updatedAt = typeof value.updatedAt === "string" ? value.updatedAt : "";
  if (!id || !isValidFactKey(key) || !body || !status || !volatility || !source) return null;
  if (!observedAt || !createdAt || !updatedAt) return null;

  const record: FactRecord = {
    id,
    key,
    body,
    status,
    volatility,
    source,
    evidenceIds: normalizeEvidence(value.evidenceIds),
    observedAt,
    createdAt,
    updatedAt,
  };
  if (typeof value.supersedesId === "string" && value.supersedesId) {
    record.supersedesId = value.supersedesId;
  }
  if (typeof value.validFrom === "string" && value.validFrom) record.validFrom = value.validFrom;
  if (typeof value.validTo === "string" && value.validTo) record.validTo = value.validTo;
  if (typeof value.categoryId === "string" && value.categoryId) record.categoryId = value.categoryId;
  if (typeof value.locked === "boolean") record.locked = value.locked;
  if (
    value.updatedBy === "user" ||
    value.updatedBy === "tidy" ||
    value.updatedBy === "auto" ||
    value.updatedBy === "system"
  ) {
    record.updatedBy = value.updatedBy;
  }
  return record;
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

function clip(text: string, max: number): string {
  const value = text.trim();
  return value.length > max ? value.slice(0, max) : value;
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}