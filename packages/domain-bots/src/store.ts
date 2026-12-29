import { randomUUID } from "node:crypto";
import {
  appendFile,
  copyFile,
  mkdir,
  open,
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
import { renameWithRetry } from "@hl/harness";
import type { Usage } from "@hl/ai";
import type { ConversationHistoryEntry, ConversationHistoryView, ConversationStatus, TurnView } from "@hl/contracts";
import type { ConversationRecord } from "./state-types.ts";
export type { ConversationRecord } from "./state-types.ts";



export type ConversationLogEntry =
  | {
      type: "turn.start";
      at: number;
      turnId: string;
      clientTurnId: string;
      user: TurnView["user"];
      /** 静默 Turn 的起点，历史记录里不展示 */
      silent?: boolean;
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
  detail?: string;
  /** 真实来源名称（例如上报的子 Bot 名或任务名） */
  sourceName?: string;
  /** 来源类型 */
  sourceType?: "notice" | "scheduled" | "delegation" | "proactive" | "failure" | "reply" | "question";
  /** 定时任务名称 */
  taskName?: string;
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
  await renameWithRetry(temp, file);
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
/** 主日志超过该大小就归档，保证单次读取的开销不随使用时长增长 */
const MAX_LOG_BYTES = 8 * 1024 * 1024;
/** 历史分页/检索只读文件尾部这一窗口 */
const LOG_TAIL_BYTES = 2 * 1024 * 1024;
/** readLog 合并后最多返回的条目数；足够覆盖历史检索与审计，避免把全部归档读进内存 */
const MAX_LOG_ENTRIES = 2000;
const LOG_ARCHIVE = /^log-(\d{4}-\d{2})-(\d+)\.jsonl$/;

/** 解析日志行；损坏行跳过，只保留 turn.start / turn.end */
function parseConversationLog(raw: string): ConversationLogEntry[] {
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

/** 历史页不展示思考过程，返回前剥掉；详情通过 readThinking 按需取 */
function withoutThinking(turn: TurnView): TurnView {
  if (!turn.assistant?.thinking) return turn;
  return { ...turn, assistant: { ...turn.assistant, thinking: undefined } };
}

export class ConversationStore {
  readonly root: string;
  private readonly maxLogBytes: number;
  /** 每个日志文件单独缓存解析结果，key 含 size + mtime，写入后立即失效 */
  private readonly logCache = new Map<string, { key: string; entries: ConversationLogEntry[] }>();
  /** 尾部窗口的解析结果与全量分开缓存，避免两种读法互相顶掉 */
  private readonly logTailCache = new Map<
    string,
    { key: string; entries: ConversationLogEntry[] }
  >();

  constructor(root: string, options: { maxLogBytes?: number } = {}) {
    this.root = root;
    this.maxLogBytes = options.maxLogBytes ?? MAX_LOG_BYTES;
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

  /** 清掉某个 Bot 的日志解析缓存（主文件与归档） */
  private clearLogCache(botId: string): void {
    const prefix = this.botDir(botId) + path.sep;
    for (const cache of [this.logCache, this.logTailCache]) {
      for (const file of cache.keys()) {
        if (file.startsWith(prefix)) cache.delete(file);
      }
    }
  }

  /**
   * 日志文件顺序：当前文件最新，归档按文件名倒序（月份 + 序号均为定宽/零填充）。
   * 只有 log.jsonl 存在时才把它放进列表，历史测试与空 Bot 不受影响。
   */
  private async logFiles(botId: string): Promise<string[]> {
    const dir = this.botDir(botId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const archives = names
      .filter((name) => LOG_ARCHIVE.test(name))
      .sort()
      .reverse()
      .map((name) => path.join(dir, name));
    return names.includes("log.jsonl") ? [this.logPath(botId), ...archives] : archives;
  }

  /** 主日志达到上限时改名归档；序号按月份递增，避免覆盖同月的旧归档 */
  private async rotateLog(botId: string, file: string, size: number): Promise<void> {
    if (size === 0) return;
    const dir = this.botDir(botId);
    const month = new Date().toISOString().slice(0, 7);
    let sequence = 1;
    while (true) {
      const target = path.join(dir, `log-${month}-${String(sequence).padStart(4, "0")}.jsonl`);
      try {
        await stat(target);
        sequence += 1;
      } catch {
        await rename(file, target);
        break;
      }
    }
    this.clearLogCache(botId);
  }

  /**
   * 解析单个日志文件。tailBytes 传入时只读文件末尾，跳过被截断的第一行；
   * 历史分页与检索只需要最近的条目，不必把整份日志读进来。
   */
  private async readLogFile(file: string, tailBytes = 0): Promise<ConversationLogEntry[] | null> {
    let info;
    try {
      info = await stat(file);
    } catch {
      this.logCache.delete(file);
      return null;
    }
    const key = `${info.size}:${info.mtimeMs}`;
    const cache = tailBytes > 0 ? this.logTailCache : this.logCache;
    const cached = cache.get(file);
    if (cached?.key === key) return cached.entries;
    let raw: string;
    if (tailBytes > 0 && info.size > tailBytes) {
      const handle = await open(file, "r");
      try {
        const buffer = Buffer.alloc(tailBytes);
        await handle.read(buffer, 0, tailBytes, info.size - tailBytes);
        raw = buffer.toString("utf8");
        const firstNewline = raw.indexOf("\n");
        raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : "";
      } finally {
        await handle.close();
      }
    } else {
      raw = await readFile(file, "utf8");
    }
    const entries = parseConversationLog(raw);
    cache.set(file, { key, entries });
    return entries;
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
    this.clearLogCache(botId);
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
    const collected: ConversationHistoryEntry[] = [];
    const completed = new Set<string>();
    let hasMore = false;
    // 从最新文件往前扫，每个文件只读尾部窗口；倒序遍历时先遇到 turn.end，
    // 因此同一轮的 turn.start 可以直接跳过；只有 start 的轮次仍显示为未完成卡片。
    // 扫到 limit + 1 条即可停，历史翻页的开销与日志总长度无关。
    outer: for (const file of await this.logFiles(botId)) {
      const entries = await this.readLogFile(file, LOG_TAIL_BYTES);
      if (!entries) continue;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;
        const startedAt =
          entry.type === "turn.start" ? entry.at : (entry.turn.startedAt ?? entry.at);
        if (before !== undefined && startedAt >= before) continue;
        if (entry.type === "turn.start") {
          if (entry.silent || completed.has(entry.turnId)) continue;
          collected.push({ turnId: entry.turnId, startedAt, user: entry.user });
        } else {
          if (entry.turn.silent) continue;
          completed.add(entry.turn.id);
          collected.push({
            turnId: entry.turn.id,
            startedAt,
            user: entry.turn.user,
            turn: withoutThinking(entry.turn),
          });
        }
        if (collected.length > size) {
          hasMore = true;
          break outer;
        }
      }
    }
    // turn.end 是回合结束后异步追加的：并发/慢落盘时日志顺序可能晚于下一轮的 turn.start，
    // 按 startedAt 倒序保证历史列表始终是最新在前，翻页游标也与排序一致。
    collected.sort((a, b) => b.startedAt - a.startedAt);
    return {
      entries: collected.slice(0, size),
      hasMore,
      nextBefore: collected[size - 1]?.startedAt,
    };
  }

  async appendLog(botId: string, entry: ConversationLogEntry): Promise<void> {
    const dir = this.botDir(botId);
    await ensureDir(dir);
    const file = this.logPath(botId);
    const line = JSON.stringify(entry) + "\n";
    try {
      const info = await stat(file);
      if (info.size > 0 && info.size + Buffer.byteLength(line) > this.maxLogBytes) {
        await this.rotateLog(botId, file, info.size);
      }
    } catch {
      // 主日志不存在或刚被轮转，直接追加即可
    }
    await appendFile(file, line, { mode: 0o600 });
    this.clearLogCache(botId);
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
    this.clearLogCache(botId);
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
    if (removed > 0) {
      await atomicWrite(file, lines.join("\n"));
      this.clearLogCache(botId);
    }
    return removed;
  }

  /**
   * 供历史检索与审计使用的近期日志：按时间从旧到新，最多 MAX_LOG_ENTRIES 条。
   * 每个文件只读尾部窗口，开销不随归档总量增长。
   */
  async readLog(botId: string): Promise<ConversationLogEntry[]> {
    const files = await this.logFiles(botId);
    const recent: ConversationLogEntry[] = [];
    for (let fileIndex = files.length - 1; fileIndex >= 0; fileIndex -= 1) {
      const entries = await this.readLogFile(files[fileIndex]!, LOG_TAIL_BYTES);
      if (!entries) continue;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        recent.push(entries[index]!);
        if (recent.length >= MAX_LOG_ENTRIES) {
          recent.reverse();
          return recent;
        }
      }
    }
    recent.reverse();
    return recent;
  }

  /**
   * 按 turn id 读取思考过程。先查 append-only 日志（含归档），
   * 查不到再读 conversation.json —— 运行中的 Turn 还没写 turn.end。
   * 返回 null 表示该 Turn 不存在。
   */
  async readThinking(botId: string, turnId: string): Promise<string | null> {
    for (const file of await this.logFiles(botId)) {
      const entries = await this.readLogFile(file, LOG_TAIL_BYTES);
      if (!entries) continue;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index]!;
        if (entry.type === "turn.end" && entry.turn.id === turnId) {
          return entry.turn.assistant?.thinking ?? "";
        }
      }
    }
    const record = await this.read(botId);
    const turn = record?.turns.find((item) => item.id === turnId);
    return turn ? (turn.assistant?.thinking ?? "") : null;
  }

  async writeToolOutput(botId: string, callId: string, content: string): Promise<void> {
    assertSafe(callId, "call id");
    await atomicWrite(path.join(this.toolDir(botId), callId + ".txt"), content);
  }

  /** 原始工具调用参数存档（历史折叠 arguments 后仍可按 callId 审计） */
  async writeToolArgs(botId: string, callId: string, args: string): Promise<void> {
    assertSafe(callId, "call id");
    await atomicWrite(path.join(this.toolDir(botId), callId + ".args.json"), args);
  }

  async readToolArgs(botId: string, callId: string): Promise<string | null> {
    assertSafe(callId, "call id");
    try {
      return await readFile(path.join(this.toolDir(botId), callId + ".args.json"), "utf8");
    } catch {
      return null;
    }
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
