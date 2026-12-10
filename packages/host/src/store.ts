import { randomUUID } from "node:crypto";
import {
  appendFile,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message, Usage } from "@hl/ai";
import type { ConversationHistoryEntry, ConversationHistoryView, ConversationStatus, TurnView } from "@hl/protocol";

export interface ConversationRecord {
  schemaVersion: 1;
  botId: string;
  createdAt: string;
  updatedAt: string;
  status: ConversationStatus;
  usage: Usage;
  /** 旧轮次的滚动摘要；模型只看摘要 + 最近原文 */
  summary?: string;
  /** 会话状态检查点：已覆盖的消息数（不含 system）与已触发的预算阈值 */
  checkpoint?: { covered: number; fired: number[] };
  messages: Message[];
  /** 最近保留的交流日志（UI 读取）；更早记录只在 log.jsonl */
  turns: TurnView[];
  clientTurns: Record<
    string,
    { turnId: string; status: TurnView["status"]; retryable?: boolean }
  >;
}

export type ConversationLogEntry =
  | {
      type: "turn.start";
      at: number;
      turnId: string;
      clientTurnId: string;
      user: TurnView["user"];
    }
  | { type: "turn.end"; at: number; turn: TurnView };

/** conversation.json 默认保留的完整 Turn 数；更早的只在 log.jsonl */
export const DEFAULT_TURN_RETENTION = 100;

/** 解析保留轮数：空/非法用默认值，夹取 20..500 */
export function turnRetention(value = process.env.HL_TURN_RETENTION): number {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return DEFAULT_TURN_RETENTION;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TURN_RETENTION;
  return Math.min(500, Math.max(20, Math.round(parsed)));
}

/**
 * 只保留最近 retention 个已结束 Turn，所有 running Turn 原样保留。
 * conversation.json 是热数据；更早的记录仍在 append-only 的 log.jsonl。
 */
export function trimConversationTurns(
  record: ConversationRecord,
  retention: number,
): boolean {
  if (!Array.isArray(record.turns)) return false;
  const limit = Math.max(0, Math.trunc(retention));
  const keep = new Set<string>();
  let completed = 0;
  for (let index = record.turns.length - 1; index >= 0; index -= 1) {
    const turn = record.turns[index]!;
    if (turn.status === "running") {
      keep.add(turn.id);
      continue;
    }
    if (completed < limit) {
      keep.add(turn.id);
      completed += 1;
    }
  }
  if (keep.size === record.turns.length) return false;
  record.turns = record.turns.filter((turn) => keep.has(turn.id));
  const clientTurns = record.clientTurns as Record<string, { turnId: string }> | undefined;
  if (clientTurns) {
    for (const [clientTurnId, mapping] of Object.entries(clientTurns)) {
      if (!keep.has(mapping.turnId)) delete clientTurns[clientTurnId];
    }
  }
  return true;
}

/** 用户 Inbox 条目（W2a）：回复/问题/通知/失败送达 */
export interface InboxEntry {
  id: string;
  botId: string;
  type: "reply" | "question" | "failure" | "notice";
  title: string;
  turnId?: string;
  /** 关联的主动建议；收件箱卡片据此显示采纳/忽略 */
  suggestionId?: string;
  createdAt: number;
  read: boolean;
}

/**
 * 旧版本把每个成功回复都写进 Inbox（id 为 `inbox-<turnId>`），内容与对话历史重复。
 * 委派兜底的 `inbox-backfill-*` 是真正需要保留的回复条目。
 */
export function isLegacyInboxReply(entry: InboxEntry): boolean {
  return (
    entry.type === "reply" &&
    entry.id.startsWith("inbox-") &&
    !entry.id.startsWith("inbox-backfill-")
  );
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await ensureDir(path.dirname(file));
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}

/** 规范化产物路径，与写入 TurnFileView 时的规则保持一致 */
export function normalizeArtifactPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 一条产物引用是否指向目标 Bot 工作区里的指定文件 */
export function isArtifactTarget(
  file: { path?: string; url?: string },
  ownerBotId: string,
  targetPath: string,
): boolean {
  if (normalizeArtifactPath(file.path ?? "") !== targetPath) return false;
  if (!file.url) return true;
  const match = /^\/api\/bots\/([^/]+)\/workspace\//.exec(file.url);
  if (!match) return true;
  try {
    return decodeURIComponent(match[1]!) === ownerBotId;
  } catch {
    return match[1] === ownerBotId;
  }
}

/**
 * 每个 Bot 只有一份 conversation.json，没有 session 目录/多会话。
 * 交流日志另有 append-only 的 log.jsonl，后续统计与回放都以日志为准。
 */
export class ConversationStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private botDir(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.root, "bots", botId);
  }

  private conversationPath(botId: string): string {
    return path.join(this.botDir(botId), "conversation.json");
  }

  private logPath(botId: string): string {
    return path.join(this.botDir(botId), "log.jsonl");
  }

  private toolDir(botId: string): string {
    return path.join(this.botDir(botId), "tool-output");
  }

  /** 彻底删除该 Bot 的对话数据目录。不涉及用户工作区。 */
  async removeBot(botId: string): Promise<boolean> {
    const dir = this.botDir(botId); // 内含 assertSafe
    try {
      await stat(dir);
    } catch {
      return false;
    }
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  async read(botId: string): Promise<ConversationRecord | null> {
    const file = this.conversationPath(botId);
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as ConversationRecord;
      if (parsed.schemaVersion === 1 && parsed.botId === botId) return parsed;
    } catch {
      // fall through to legacy migration
    }
    return await this.migrateLegacy(botId);
  }

  async save(record: ConversationRecord): Promise<void> {
    // 热数据文件：紧凑写，减少流式期间整份重写的序列化开销
    await atomicWrite(this.conversationPath(record.botId), JSON.stringify(record));
  }

  /** 归档当前对话；空对话不生成文件。返回归档路径，未归档时返回 null。 */
  async archive(botId: string): Promise<string | null> {
    const record = await this.read(botId);
    if (!record || (record.messages.length === 0 && record.turns.length === 0)) return null;
    const dir = path.join(this.botDir(botId), "conversations");
    await ensureDir(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(dir, stamp + ".json");
    await atomicWrite(target, JSON.stringify(record, null, 2));
    return target;
  }

  /**
   * 会话记录：把 append-only 日志里的 turn.start / turn.end 配成一条条记录。
   * 一个 Bot 只有一条持续会话，这些条目不会因上下文压缩而丢失。
   */
  async history(
    botId: string,
    limit = 50,
    before?: number,
  ): Promise<ConversationHistoryView> {
    const size = Math.max(1, Math.min(Math.trunc(limit) || 50, 1000));
    const byTurn = new Map<string, ConversationHistoryEntry>();
    for (const entry of await this.readLog(botId)) {
      if (entry.type === "turn.start") {
        byTurn.set(entry.turnId, {
          turnId: entry.turnId,
          startedAt: entry.at,
          user: entry.user,
        });
      } else {
        const previous = byTurn.get(entry.turn.id);
        byTurn.set(entry.turn.id, {
          turnId: entry.turn.id,
          startedAt: previous?.startedAt ?? entry.turn.startedAt,
          user: previous?.user ?? entry.turn.user,
          turn: entry.turn,
        });
      }
    }
    const all = [...byTurn.values()]
      .filter((entry) => before === undefined || entry.startedAt < before)
      .sort((left, right) => right.startedAt - left.startedAt);
    return {
      entries: all.slice(0, size),
      hasMore: all.length > size,
      nextBefore: all.length > size ? all[size - 1]?.startedAt : undefined,
    };
  }

  async appendLog(botId: string, entry: ConversationLogEntry): Promise<void> {
    await ensureDir(this.botDir(botId));
    await appendFile(this.logPath(botId), JSON.stringify(entry) + "\n", { mode: 0o600 });
  }

  /**
   * 上游内容审核拦到命中词后，把已落盘的历史一并清洗。
   * 只改内存不够：重启后日志会通过 history_search 重新把关键词带回提示词。
   */
  async redactLogKeyword(botId: string, keyword: string): Promise<void> {
    const needle = keyword.trim();
    if (!needle) return;
    const file = this.logPath(botId);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return;
    }
    if (!raw.includes(needle)) return;
    const scrub = (value: unknown): unknown => {
      if (typeof value === "string") return value.split(needle).join("[已过滤]");
      if (Array.isArray(value)) return value.map(scrub);
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, scrub(item)]),
        );
      }
      return value;
    };
    const lines: string[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) {
        lines.push(line);
        continue;
      }
      try {
        lines.push(JSON.stringify(scrub(JSON.parse(line))));
      } catch {
        // 损坏行原样保留
        lines.push(line);
      }
    }
    await atomicWrite(file, lines.join("\n"));
  }

  /**
   * 从落盘历史里移除产物引用（不动工作区文件）。
   * 只改 conversation.json 不够：翻更早对话时 log.jsonl 会把文件又带回来。
   */
  async removeArtifactRefs(botId: string, ownerBotId: string, rawPath: string): Promise<number> {
    const target = normalizeArtifactPath(rawPath);
    if (!target) return 0;
    const file = this.logPath(botId);
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      return 0;
    }
    if (!raw.includes(target)) return 0;
    let removed = 0;
    const lines: string[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) {
        lines.push(line);
        continue;
      }
      try {
        const parsed = JSON.parse(line) as ConversationLogEntry;
        if (parsed.type === "turn.end" && Array.isArray(parsed.turn.files)) {
          const kept = parsed.turn.files.filter((entry) => {
            if (isArtifactTarget(entry, ownerBotId, target)) {
              removed += 1;
              return false;
            }
            return true;
          });
          if (kept.length !== parsed.turn.files.length) {
            lines.push(JSON.stringify({ ...parsed, turn: { ...parsed.turn, files: kept } }));
            continue;
          }
        }
        lines.push(line);
      } catch {
        // 损坏行原样保留
        lines.push(line);
      }
    }
    if (removed > 0) await atomicWrite(file, lines.join("\n"));
    return removed;
  }

  /** 读取完整历史日志（只追加）；损坏行跳过，供历史检索与审计使用 */
  async readLog(botId: string): Promise<ConversationLogEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.logPath(botId), "utf8");
    } catch {
      return [];
    }
    const entries: ConversationLogEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object") continue;
        const type = (parsed as { type?: unknown }).type;
        if (type === "turn.start" || type === "turn.end") {
          entries.push(parsed as ConversationLogEntry);
        }
      } catch {
        // skip corrupt line
      }
    }
    return entries;
  }

  async writeToolOutput(botId: string, callId: string, content: string): Promise<void> {
    assertSafe(callId, "call id");
    await atomicWrite(path.join(this.toolDir(botId), callId + ".txt"), content);
  }

  async readToolOutput(botId: string, callId: string): Promise<string | null> {
    assertSafe(callId, "call id");
    try {
      return await readFile(path.join(this.toolDir(botId), callId + ".txt"), "utf8");
    } catch {
      // legacy fallback: tool-output/<botId>/<oldSessionId>/<callId>.txt
    }
    const legacyRoot = path.join(this.root, "tool-output", botId);
    try {
      const dirs = await readdir(legacyRoot);
      for (const dir of dirs) {
        try {
          return await readFile(path.join(legacyRoot, dir, callId + ".txt"), "utf8");
        } catch {
          // try next legacy session
        }
      }
    } catch {
      // no legacy outputs
    }
    return null;
  }

  /** 把 W1 早期 sessions/<bot>/<id>.json 迁移到单一 conversation.json */
  private async migrateLegacy(botId: string): Promise<ConversationRecord | null> {
    const legacyRoot = path.join(this.root, "sessions", botId);
    let files: string[];
    try {
      files = (await readdir(legacyRoot)).filter((file) => file.endsWith(".json"));
    } catch {
      return null;
    }

    const records: Array<Record<string, any>> = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(await readFile(path.join(legacyRoot, file), "utf8")) as Record<
          string,
          any
        >;
        if (parsed?.schemaVersion === 1 && parsed?.meta?.botId === botId) records.push(parsed);
      } catch {
        // skip corrupt legacy session
      }
    }
    if (records.length === 0) return null;
    records.sort((a, b) =>
      String(b.meta?.updatedAt ?? "").localeCompare(String(a.meta?.updatedAt ?? "")),
    );
    const legacy = records[0];
    if (!legacy) return null;

    const meta = legacy.meta as {
      id?: string;
      createdAt?: string;
      updatedAt?: string;
      status?: string;
      usage?: Usage;
    };
    const status: ConversationStatus =
      meta.status === "running" || meta.status === "interrupted" || meta.status === "failed"
        ? meta.status
        : "idle";
    const record: ConversationRecord = {
      schemaVersion: 1,
      botId,
      createdAt: meta.createdAt ?? new Date().toISOString(),
      updatedAt: meta.updatedAt ?? new Date().toISOString(),
      status,
      usage: meta.usage ?? { inputTokens: 0, outputTokens: 0 },
      summary: typeof legacy.summary === "string" ? legacy.summary : undefined,
      messages: Array.isArray(legacy.messages) ? legacy.messages : [],
      turns: Array.isArray(legacy.turns) ? legacy.turns : [],
      clientTurns: legacy.clientTurns ?? {},
    };
    await this.copyLegacyTools(botId, meta.id);
    await this.save(record);
    return record;
  }

  private async copyLegacyTools(botId: string, legacySessionId: string | undefined): Promise<void> {
    if (!legacySessionId) return;
    const source = path.join(this.root, "tool-output", botId, legacySessionId);
    let files: string[];
    try {
      files = await readdir(source);
    } catch {
      return;
    }
    await ensureDir(this.toolDir(botId));
    for (const file of files) {
      try {
        await copyFile(path.join(source, file), path.join(this.toolDir(botId), file));
      } catch {
        // best-effort migration
      }
    }
  }
}

/** 用户 Inbox：host 级 inbox.json，串行写队列避免并发覆盖 */
export class InboxStore {
  private readonly file: string;
  private chain: Promise<InboxEntry[]> = Promise.resolve([]);

  constructor(root: string) {
    this.file = path.join(root, "inbox.json");
  }

  private async load(): Promise<InboxEntry[]> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as InboxEntry[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private write(entries: InboxEntry[]): Promise<InboxEntry[]> {
    this.chain = this.chain
      .then(async () => {
        await atomicWrite(this.file, JSON.stringify(entries, null, 2));
        return entries;
      })
      .catch(() => this.load());
    return this.chain;
  }

  async append(entry: InboxEntry): Promise<InboxEntry[]> {
    const entries = await this.chain.then(() => this.load()).catch(() => [] as InboxEntry[]);
    return this.write([entry, ...entries].slice(0, 500));
  }

  async list(): Promise<InboxEntry[]> {
    return this.chain.then(() => this.load()).catch(() => [] as InboxEntry[]);
  }

  /** 删除某个 Bot 的全部收件箱条目 */
  async removeByBotId(botId: string): Promise<InboxEntry[]> {
    const entries = await this.chain.then(() => this.load()).catch(() => [] as InboxEntry[]);
    const kept = entries.filter((entry) => entry.botId !== botId);
    if (kept.length === entries.length) return entries;
    return this.write(kept);
  }

  /** 一次性清理旧版本遗留的重复回复条目；没有可清理项时不重写文件 */
  async pruneLegacyTurnReplies(): Promise<InboxEntry[]> {
    const entries = await this.chain.then(() => this.load()).catch(() => [] as InboxEntry[]);
    const kept = entries.filter((entry) => !isLegacyInboxReply(entry));
    if (kept.length === entries.length) return entries;
    return this.write(kept);
  }

  async markRead(id: string): Promise<InboxEntry[]> {
    const entries = await this.chain.then(() => this.load()).catch(() => [] as InboxEntry[]);
    return this.write(entries.map((entry) => (entry.id === id ? { ...entry, read: true } : entry)));
  }

  async markAllRead(botId?: string): Promise<InboxEntry[]> {
    const entries = await this.chain.then(() => this.load()).catch(() => [] as InboxEntry[]);
    return this.write(
      entries.map((entry) =>
        !botId || entry.botId === botId ? { ...entry, read: true } : entry,
      ),
    );
  }
}

export class HostLock {
  private readonly root: string;
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  private held = false;

  constructor(root: string) {
    this.root = root;
    this.file = path.join(root, "host.lock");
  }

  async acquire(): Promise<void> {
    await ensureDir(this.root);
    try {
      const raw = await readFile(this.file, "utf8");
      const lock = JSON.parse(raw) as { pid?: number; heartbeat?: number };
      if (lock.pid && isAlive(lock.pid) && Date.now() - (lock.heartbeat ?? 0) < 120_000) {
        throw new Error("another hl-web host is running (pid " + lock.pid + ")");
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("another hl-web")) throw error;
    }
    await this.writeLock();
    this.held = true;
    this.timer = setInterval(() => {
      void this.writeLock();
    }, 30_000);
    this.timer.unref?.();
  }

  async release(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.held) return;
    this.held = false;
    await unlink(this.file).catch(() => undefined);
  }

  private async writeLock(): Promise<void> {
    await atomicWrite(
      this.file,
      JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: Date.now(),
        heartbeat: Date.now(),
      }),
    );
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}
