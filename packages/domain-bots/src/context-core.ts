/**
 * 上下文账本基础层（Penro Loop 风格的单真相核心）。
 *
 * 这一层只负责纯逻辑与持久化原语，不依赖 runtime/UI：
 * - 事件日志：只追加，消息与折叠操作都有稳定 ID；
 * - 对象存储：内容寻址、不可变，保存完整工具输出等大对象；
 * - 投影：从事件日志重放出当前模型窗口与上下文地图，校验范围/工具配对/最新用户请求；
 * - 收益策略：paper-v1 冻结阈值与 hl-v1（计入维护步骤/延迟/找回成本）的统一决策入口；
 * - 工具输出入口卸载：明确归档优先、预览显著更小且收益覆盖找回成本才替换。
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Message, ToolCall } from "@hl/ai";

export type ContextMessageRole = "user" | "assistant" | "tool" | "system";

export interface ContextMessageInput {
  role: ContextMessageRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  /** 大内容引用（对象存储 ref 或工作区相对路径） */
  contentRef?: string;
  turnId?: string;
  at?: number;
  /**
   * 消息内容的稳定来源 ID；不传时由写入时生成。
   * 同一业务消息重复写入（重试/回放）可传同一 ID 做幂等检查。
   */
  messageId?: string;
}

export interface ContextMessageEvent extends ContextMessageInput {
  type: "message";
  id: string;
  seq: number;
  at: number;
  role: ContextMessageRole;
  content: string;
}

export interface ContextFoldEdit {
  startId: string;
  endId: string;
  /** 折叠后的紧凑当前有效状态；不能为空 */
  text: string;
}

export interface ContextFoldEvent {
  type: "fold";
  id: string;
  seq: number;
  at: number;
  edits: ContextFoldEdit[];
  reason?: string;
  policy?: string;
  model?: string;
}

export type ContextEvent = ContextMessageEvent | ContextFoldEvent;

export type ContextEventInput =
  | (ContextMessageInput & { type: "message" })
  | {
      type: "fold";
      edits: ContextFoldEdit[];
      reason?: string;
      policy?: string;
      model?: string;
      at?: number;
    };

export type ContextEditErrorCode =
  | "INVALID_SELECTION"
  | "OVERLAPPING_EDITS"
  | "EMPTY_SUMMARY"
  | "PROTECTED_MESSAGE"
  | "TOOL_PAIR_SPLIT"
  | "UNKNOWN_EVENT";

export class ContextEditError extends Error {
  readonly code: ContextEditErrorCode;

  constructor(code: ContextEditErrorCode, message: string) {
    super(message);
    this.name = "ContextEditError";
    this.code = code;
  }
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

function safeSegment(value: string): string {
  const trimmed = value.trim();
  if (trimmed && SAFE_ID.test(trimmed) && trimmed !== "." && trimmed !== "..") return trimmed;
  return "x-" + createHash("sha256").update(value).digest("hex").slice(0, 24);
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

function normalizeStoredEvent(raw: unknown): ContextEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Partial<ContextEvent> & Record<string, unknown>;
  if (typeof input.id !== "string" || typeof input.seq !== "number" || typeof input.at !== "number") {
    return null;
  }
  if (input.type === "message") {
    if (typeof input.content !== "string") return null;
    if (
      input.role !== "user" &&
      input.role !== "assistant" &&
      input.role !== "tool" &&
      input.role !== "system"
    ) {
      return null;
    }
    return input as ContextMessageEvent;
  }
  if (input.type === "fold") {
    if (!Array.isArray(input.edits)) return null;
    const edits = input.edits.filter(
      (edit): edit is ContextFoldEdit =>
        Boolean(edit) &&
        typeof edit === "object" &&
        typeof (edit as ContextFoldEdit).startId === "string" &&
        typeof (edit as ContextFoldEdit).endId === "string" &&
        typeof (edit as ContextFoldEdit).text === "string",
    );
    if (edits.length === 0) return null;
    return { ...(input as ContextFoldEvent), edits };
  }
  return null;
}

export interface StoredContextObject {
  hash: string;
  ref: string;
  bytes: number;
  preview: string;
}

/**
 * 单会话上下文存储：追加式事件日志 + 内容寻址对象存储。
 * 同一 Bot 的写入通过 Promise 链串行化；文件写入使用临时文件+原子重命名。
 */
export class ContextStore {
  private readonly root: string;
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, ContextEvent[]>();

  constructor(root: string) {
    this.root = root;
  }

  private botDir(botId: string): string {
    return path.join(this.root, "context", safeSegment(botId));
  }

  private eventsFile(botId: string): string {
    return path.join(this.botDir(botId), "events.jsonl");
  }

  private objectFile(botId: string, hash: string): string {
    return path.join(this.botDir(botId), "objects", safeSegment(hash));
  }

  private enqueue<T>(botId: string, task: () => Promise<T>): Promise<T> {
    const key = safeSegment(botId);
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    this.chains.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async readEvents(botId: string): Promise<ContextEvent[]> {
    const cached = this.cache.get(safeSegment(botId));
    if (cached) return [...cached];
    let raw = "";
    try {
      raw = await readFile(this.eventsFile(botId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const events: ContextEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = normalizeStoredEvent(JSON.parse(line));
        if (parsed) events.push(parsed);
      } catch {
        // 损坏行忽略，不阻断其他审计记录读取
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    this.cache.set(safeSegment(botId), events);
    return [...events];
  }

  async append(botId: string, input: ContextEventInput): Promise<ContextEvent> {
    return await this.enqueue(botId, async () => {
      const events = await this.readEvents(botId);
      const seq = (events.at(-1)?.seq ?? 0) + 1;
      const at = typeof input.at === "number" && Number.isFinite(input.at) ? Math.floor(input.at) : Date.now();
      let event: ContextEvent;
      if (input.type === "message") {
        const messageId = input.messageId?.trim() || "msg-" + randomUUID();
        // 幂等：同 ID 已存在时直接返回已有事件，避免重试产生重复消息
        const existing = events.find(
          (entry): entry is ContextMessageEvent =>
            entry.type === "message" && entry.id === messageId,
        );
        if (existing) return existing;
        event = {
          ...input,
          type: "message",
          id: messageId,
          seq,
          at,
          content: input.content,
        };
      } else {
        if (!Array.isArray(input.edits) || input.edits.length === 0) {
          throw new ContextEditError("INVALID_SELECTION", "fold requires at least one edit");
        }
        event = {
          type: "fold",
          id: "fold-" + randomUUID(),
          seq,
          at,
          edits: input.edits.map((edit) => ({
            startId: edit.startId,
            endId: edit.endId,
            text: edit.text,
          })),
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.policy ? { policy: input.policy } : {}),
          ...(input.model ? { model: input.model } : {}),
        };
        // 追加前按当前事件日志原子校验（范围/保护/工具配对/空摘要/重叠），
        // 非法 fold 永不写入日志，避免整份投影被永久卡死或预览后被并发改动绕过校验。
        projectContext([...events, event], { protectLatestUser: true, protectTailNodes: 1 });
      }
      const file = this.eventsFile(botId);
      await ensureDir(path.dirname(file));
      let needsNewline = false;
      try {
        const handle = await open(file, "r");
        try {
          const info = await handle.stat();
          if (info.size > 0) {
            const last = Buffer.alloc(1);
            await handle.read(last, 0, 1, info.size - 1);
            needsNewline = last[0] !== 0x0a;
          }
        } finally {
          await handle.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await appendFile(file, (needsNewline ? "\n" : "") + JSON.stringify(event) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      events.push(event);
      this.cache.set(safeSegment(botId), events);
      return event;
    });
  }

  /** 写入不可变大对象；同内容按 sha256 去重。 */
  async putObject(botId: string, content: string): Promise<StoredContextObject> {
    return await this.enqueue(botId, async () => {
      const buffer = Buffer.from(content, "utf8");
      const hash = createHash("sha256").update(buffer).digest("hex");
      const file = this.objectFile(botId, hash);
      await ensureDir(path.dirname(file));
      try {
        await readFile(file);
      } catch {
        await atomicWrite(file, content);
      }
      return {
        hash,
        ref: "obj:" + hash,
        bytes: buffer.length,
        preview: content.slice(0, 400),
      };
    });
  }

  /**
   * 用给定消息替换事件日志（保留对象存储）：用于恢复检查点、重放/重置会话、
   * 内容审核脱敏与中断回滚，确保后续投影不会把已删除/已脱敏的旧事件读回来。
   */
  async replaceMessages(botId: string, inputs: readonly ContextMessageInput[]): Promise<void> {
    await this.enqueue(botId, async () => {
      const events: ContextMessageEvent[] = [];
      let seq = 0;
      for (const input of inputs) {
        seq += 1;
        const messageId = input.messageId?.trim() || "msg-" + randomUUID();
        const at = typeof input.at === "number" && Number.isFinite(input.at) ? Math.floor(input.at) : Date.now();
        events.push({
          ...input,
          type: "message",
          id: messageId,
          seq,
          at,
          content: input.content,
        });
      }
      const file = this.eventsFile(botId);
      await ensureDir(path.dirname(file));
      await atomicWrite(file, events.map((event) => JSON.stringify(event)).join("\n") + (events.length ? "\n" : ""));
      this.cache.set(safeSegment(botId), events);
    });
  }

  /** 删除某 Bot 的全部上下文账本（彻底删除 Bot / 恢复检查点时清理，避免旧事件复活） */
  async removeBot(botId: string): Promise<void> {
    const key = safeSegment(botId);
    await this.enqueue(botId, async () => {
      this.cache.delete(key);
      await rm(this.botDir(botId), { recursive: true, force: true });
    });
  }

  async getObject(botId: string, refOrHash: string): Promise<string | null> {
    const hash = refOrHash.startsWith("obj:") ? refOrHash.slice(4) : refOrHash;
    if (!/^[a-f0-9]{64}$/.test(hash)) return null;
    try {
      return await readFile(this.objectFile(botId, hash), "utf8");
    } catch {
      return null;
    }
  }
}

export interface ProjectionNode {
  id: string;
  kind: "message" | "summary";
  role?: ContextMessageRole;
  text: string;
  tokens: number;
  title: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  contentRef?: string;
  /** 摘要节点覆盖的来源节点 ID（递归摘要时保留子摘要和原始来源范围） */
  sources: string[];
  fromSeq: number;
  toSeq: number;
  protected?: boolean;
}

export interface ContextMapNode {
  id: string;
  kind: "message" | "summary";
  role?: ContextMessageRole;
  tokens: number;
  title: string;
  editable: boolean;
  sourceRange?: [string, string];
  sources?: string[];
}

export interface ContextProjection {
  nodes: ProjectionNode[];
  messages: Message[];
  map: {
    totalTokens: number;
    protectedIds: string[];
    nodes: ContextMapNode[];
  };
}

export interface ProjectContextOptions {
  /** 不折叠最新用户请求（默认 true） */
  protectLatestUser?: boolean;
  /** 保护窗口末尾 N 个节点（当前正在推进的工作尾部；默认 1） */
  protectTailNodes?: number;
  /** 自定义额外保护节点 ID */
  protectIds?: readonly string[];
  /** token 估算器，默认按 4 字符≈1 token */
  estimateTokens?: (text: string) => number;
  /**
   * 单条消息在投影里的展示字符上限；超出时保留首尾并附 ctx:<id> 读回提示。
   * 只截断投影视图，事件日志里的原始消息保持不变。
   */
  maxMessageChars?: number;
}

export function estimateContextTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function messageTokens(node: ProjectionNode, estimator: (text: string) => number): number {
  const calls = node.toolCalls?.reduce(
    (sum, call) => sum + call.name.length + call.arguments.length + 16,
    0,
  );
  return estimator(node.text) + Math.ceil((calls ?? 0) / 4);
}

function messageTitle(node: Pick<ProjectionNode, "kind" | "role" | "text" | "toolCalls">): string {
  if (node.kind === "summary") {
    const firstLine = node.text.trim().split("\n")[0] ?? "";
    return firstLine.replace(/\s+/g, " ").slice(0, 60) || "上下文摘要";
  }
  if (node.role === "assistant" && node.toolCalls?.length) {
    return node.toolCalls.map((call) => call.name).join(", ").slice(0, 60);
  }
  const flat = node.text.replace(/\s+/g, " ").trim();
  return flat.slice(0, 60) || String(node.role ?? "message");
}

function activeProtectedIds(nodes: readonly ProjectionNode[], options: ProjectContextOptions): Set<string> {
  const protectedIds = new Set<string>(options.protectIds ?? []);
  if (options.protectLatestUser !== false) {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      if (node?.kind === "message" && node.role === "user") {
        protectedIds.add(node.id);
        break;
      }
    }
  }
  const tail = Math.max(0, Math.floor(options.protectTailNodes ?? 1));
  for (const node of nodes.slice(Math.max(0, nodes.length - tail))) protectedIds.add(node.id);
  return protectedIds;
}

function assertToolPairsIntact(nodes: readonly ProjectionNode[], removedIds: ReadonlySet<string>): void {
  const callOwners = new Map<string, string>();
  const resultOwners = new Map<string, string>();
  for (const node of nodes) {
    if (node.kind !== "message") continue;
    if (node.role === "assistant" && node.toolCalls?.length) {
      for (const call of node.toolCalls) callOwners.set(call.id, node.id);
    }
    if (node.role === "tool" && node.toolCallId) resultOwners.set(node.toolCallId, node.id);
  }
  for (const [callId, assistantId] of callOwners) {
    const toolId = resultOwners.get(callId);
    if (!toolId) continue;
    if (removedIds.has(assistantId) !== removedIds.has(toolId)) {
      throw new ContextEditError(
        "TOOL_PAIR_SPLIT",
        `折叠范围拆开了工具调用 ${callId} 与其结果；请把 assistant.tool_calls 和对应 tool 结果放在同一范围。`,
      );
    }
  }
}

function truncateProjectedMessageText(text: string, id: string, maxChars: number): string {
  const notice =
    `\n\n…[本条消息超出上下文预算，已截断展示；原文完整保留，` +
    `可按来源 ID 用 read({"path":"ctx:${id}"}) 读回]…\n\n`;
  const room = Math.max(160, maxChars - notice.length);
  const head = Math.ceil(room * 0.6);
  const tail = Math.max(0, room - head);
  return text.slice(0, head) + notice + (tail > 0 ? text.slice(-tail) : "");
}

function renderProjectedMessage(node: ProjectionNode): Message {
  if (node.kind === "summary") {
    const sources = node.sources.slice(0, 40).join(",");
    return {
      role: "assistant",
      content:
        `<context_summary id="${node.id}" sources="${sources}">\n` +
        `${node.text.trim()}\n` +
        `</context_summary>`,
    };
  }
  return {
    role: node.role ?? "user",
    content: node.text,
    ...(node.toolCalls?.length
      ? { toolCalls: node.toolCalls.map((call) => ({ ...call })) }
      : {}),
    ...(node.toolCallId ? { toolCallId: node.toolCallId } : {}),
  };
}

/**
 * 从事件日志重建当前窗口。原始事件永远不被修改；fold 事件只是叠加的投影编辑。
 * 提交时 fail-closed：未知范围、重叠编辑、空摘要、保护消息、拆开工具配对都会抛错。
 */
export function projectContext(
  events: readonly ContextEvent[],
  options: ProjectContextOptions = {},
): ContextProjection {
  const estimator = options.estimateTokens ?? estimateContextTokens;
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let nodes: ProjectionNode[] = [];

  for (const event of ordered) {
    if (event.type === "message") {
      const node: ProjectionNode = {
        id: event.id,
        kind: "message",
        role: event.role,
        text: event.content,
        tokens: 0,
        title: "",
        ...(event.toolCalls?.length ? { toolCalls: event.toolCalls } : {}),
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        ...(event.contentRef ? { contentRef: event.contentRef } : {}),
        sources: [],
        fromSeq: event.seq,
        toSeq: event.seq,
      };
      node.tokens = messageTokens(node, estimator);
      node.title = messageTitle(node);
      nodes.push(node);
      continue;
    }

    // fold：按当前窗口顺序解析范围，校验后再一次性应用
    const protectedIds = activeProtectedIds(nodes, options);
    const resolved: Array<{
      start: number;
      end: number;
      text: string;
      removedIds: string[];
      sources: string[];
      fromSeq: number;
      toSeq: number;
      editIndex: number;
    }> = [];
    const blocks: Array<{ edit: ContextFoldEdit; index: number }> = event.edits.map((edit, index) => ({ edit, index }));
    for (const { edit, index } of blocks) {
      const text = edit.text.trim();
      if (!text) {
        throw new ContextEditError("EMPTY_SUMMARY", "折叠摘要不能为空；请保留当前仍有效的事实、规则、路径或结论。");
      }
      const start = nodes.findIndex((node) => node.id === edit.startId);
      const end = nodes.findIndex((node) => node.id === edit.endId);
      if (start < 0 || end < 0 || start > end) {
        throw new ContextEditError(
          "UNKNOWN_EVENT",
          `折叠范围不存在或顺序颠倒：${edit.startId} → ${edit.endId}`,
        );
      }
      const range = nodes.slice(start, end + 1);
      if (range.some((node) => protectedIds.has(node.id))) {
        throw new ContextEditError(
          "PROTECTED_MESSAGE",
          "折叠范围包含最新用户请求或受保护的当前工作尾部；这些内容不能移出窗口。",
        );
      }
      const removedIds = range.map((node) => node.id);
      const removedSet = new Set(removedIds);
      assertToolPairsIntact(nodes, removedSet);
      resolved.push({
        start,
        end,
        text,
        removedIds,
        sources: range.flatMap((node) => (node.kind === "summary" ? [node.id, ...node.sources] : [node.id])),
        fromSeq: range[0]!.fromSeq,
        toSeq: range[range.length - 1]!.toSeq,
        editIndex: index,
      });
    }
    resolved.sort((a, b) => a.start - b.start);
    for (let index = 1; index < resolved.length; index += 1) {
      if (resolved[index]!.start <= resolved[index - 1]!.end) {
        throw new ContextEditError("OVERLAPPING_EDITS", "一次折叠中的多个范围不能重叠。");
      }
    }
    // 从后往前替换，索引保持有效
    for (let index = resolved.length - 1; index >= 0; index -= 1) {
      const edit = resolved[index]!;
      const summary: ProjectionNode = {
        // 一个 fold 事件包含多个范围时，只有首个摘要复用事件 ID；后续摘要加 #序号，保证窗口内 ID 唯一
        id: edit.editIndex === 0 ? event.id : `${event.id}#${edit.editIndex}`,
        kind: "summary",
        text: edit.text,
        tokens: 0,
        title: "",
        sources: [...new Set(edit.sources)],
        fromSeq: edit.fromSeq,
        toSeq: edit.toSeq,
      };
      summary.tokens = messageTokens(summary, estimator);
      summary.title = messageTitle(summary);
      nodes = [...nodes.slice(0, edit.start), summary, ...nodes.slice(edit.end + 1)];
    }
  }

  const protectedIds = activeProtectedIds(nodes, options);
  for (const node of nodes) node.protected = protectedIds.has(node.id);
  const maxMessageChars =
    typeof options.maxMessageChars === "number" && Number.isFinite(options.maxMessageChars)
      ? Math.floor(options.maxMessageChars)
      : 0;
  if (maxMessageChars > 0) {
    for (const node of nodes) {
      if (node.kind !== "message" || node.text.length <= maxMessageChars) continue;
      node.text = truncateProjectedMessageText(node.text, node.id, maxMessageChars);
      node.tokens = messageTokens(node, estimator);
      node.title = messageTitle(node);
    }
  }
  const totalTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
  return {
    nodes,
    messages: nodes.map(renderProjectedMessage),
    map: {
      totalTokens,
      protectedIds: nodes.filter((node) => node.protected).map((node) => node.id),
      nodes: nodes.map((node) => ({
        id: node.id,
        kind: node.kind,
        ...(node.role ? { role: node.role } : {}),
        tokens: node.tokens,
        title: node.title,
        editable: !node.protected,
        ...(node.kind === "summary" && node.sources.length > 0
          ? { sources: [...node.sources] }
          : {}),
        sourceRange: [String(node.fromSeq), String(node.toSeq)],
      })),
    },
  };
}

/** 任务模型可直接消费的临时上下文地图文本；只给范围/ID/大小/线索，不进入持久历史 */
export function renderContextMap(projection: ContextProjection): string {
  if (projection.nodes.length === 0) return "";
  const lines = [
    "<context_map>",
    `total_tokens=${projection.map.totalTokens}`,
    ...projection.map.nodes.map(
      (node) =>
        `- id=${node.id} kind=${node.kind}${node.role ? ` role=${node.role}` : ""}` +
        ` tokens=${node.tokens} editable=${node.editable ? "yes" : "no"}` +
        (node.sourceRange ? ` seq=${node.sourceRange[0]}..${node.sourceRange[1]}` : "") +
        (node.sources?.length ? ` sources=${node.sources.slice(0, 12).join(",")}` : "") +
        ` title=${JSON.stringify(node.title)}`,
    ),
    "</context_map>",
  ];
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// 成本/收益策略
// ─────────────────────────────────────────────────────────────────────────────

export type ContextPolicyPreset = "paper-v1" | "hl-v1";
export type ContextModelTier = "strong" | "weak" | "unknown";

export interface ContextPriceTier {
  /** 请求 token 数 <= upToTokens 时使用该档（最后一个档位兜底） */
  upToTokens: number;
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
}

export interface ContextPolicyRates {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion?: number;
  /** 供应商最小可缓存前缀长度；低于此长度不按缓存命中原价估算 */
  minCacheableTokens?: number;
  /** 缓存 TTL（秒）；仅用于审计/策略输入，缓存过期时调用方传 cacheExpired=true */
  cacheTtlSeconds?: number;
  /** 可选阶梯价格（按当前请求规模选择档位） */
  tiers?: readonly ContextPriceTier[];
}

export interface ContextPolicyInput {
  preset?: ContextPolicyPreset;
  usableWindowTokens: number;
  currentTokens: number;
  /** 未来仍会发生的模型调用次数估计（含工具步骤） */
  expectedRemainingCalls: number;
  /** 一次折叠预计释放的窗口 token */
  estimatedSavingsTokens: number;
  /** 折叠摘要输出 token 估算 */
  estimatedSummaryTokens: number;
  /** 改写位置之后需要重建缓存的 token 量（没有缓存或新会话可为 0） */
  cachedPrefixTokens?: number;
  /** 缓存前缀是否已过期（过期时按冷输入价重建） */
  cacheExpired?: boolean;
  rates: ContextPolicyRates;
  /** 当前回合内是否已经至少有两个可独立折叠的工作段 */
  hasMultipleSpans: boolean;
  /** 当前模型步骤（1-based）与上次维护编辑所在步骤 */
  currentStep: number;
  lastEditStep?: number;
  /** 工具/归档内容未来被找回的概率与读取成本估算 */
  recallProbability?: number;
  /** 单次维护回合的调用/延迟折算成本（美元）；hl-v1 计入 */
  maintenanceStepCostUsd?: number;
  modelTier?: ContextModelTier;
  /** 硬安全阀比例，默认 0.92 */
  hardSafetyRatio?: number;
}

export interface ContextPolicyDecision {
  action: "none" | "advertise" | "hard_safety_valve";
  reason: string;
  estimatedSavingsUsd: number;
  estimatedCostUsd: number;
  netBenefitUsd: number;
  requiredBenefitUsd: number;
}

export const CONTEXT_POLICY_PRESETS = {
  "paper-v1": {
    minBenefitRatio: 1,
    includeMaintenanceStepCost: false,
    weakModelThresholdMultiplier: 2,
    hardSafetyRatio: 0.92,
    advertiseCooldownSteps: 1,
  },
  "hl-v1": {
    // hl-agents 把用户可感知的维护步骤与延迟算进成本，默认要求净收益覆盖 1.5 倍成本
    minBenefitRatio: 1.5,
    includeMaintenanceStepCost: true,
    weakModelThresholdMultiplier: 2,
    hardSafetyRatio: 0.92,
    advertiseCooldownSteps: 1,
  },
} as const;

function usdFor(tokens: number, ratePerMillion: number): number {
  return (Math.max(0, tokens) * Math.max(0, ratePerMillion)) / 1_000_000;
}

/**
 * 判断是否值得向任务模型附临时上下文地图，或是否进入硬安全阀。
 * - 直接回答/没有多个工作段/冷却期内不发常规提示；
 * - 未知模型或缺少价格时只保留硬安全阀，不猜收益主动重写；
 * - 轻量模型提高收益门槛（论文 Flash 实验：默认阈值过于激进会降质）；
 * - 常态优先让任务模型用缓存前缀完成折叠；硬安全阀不依赖模型。
 */
export function evaluateContextPolicy(input: ContextPolicyInput): ContextPolicyDecision {
  const preset = CONTEXT_POLICY_PRESETS[input.preset ?? "hl-v1"];
  const hardSafetyRatio = input.hardSafetyRatio ?? preset.hardSafetyRatio;
  const window = Math.max(1, input.usableWindowTokens);
  const pressure = input.currentTokens / window;
  if (pressure >= hardSafetyRatio) {
    return {
      action: "hard_safety_valve",
      reason: "hard_window_pressure",
      estimatedSavingsUsd: 0,
      estimatedCostUsd: 0,
      netBenefitUsd: 0,
      requiredBenefitUsd: 0,
    };
  }
  const baseRates = input.rates;
  const tier = baseRates.tiers?.length
    ? [...baseRates.tiers]
        .sort((a, b) => a.upToTokens - b.upToTokens)
        .find((entry) => input.currentTokens <= entry.upToTokens) ??
      [...baseRates.tiers].sort((a, b) => a.upToTokens - b.upToTokens).at(-1)
    : undefined;
  const rates: Required<Pick<ContextPolicyRates, "inputPerMillion" | "outputPerMillion" | "cacheReadPerMillion" | "cacheWritePerMillion">> & {
    minCacheableTokens: number;
  } = {
    inputPerMillion: tier?.inputPerMillion ?? baseRates.inputPerMillion,
    outputPerMillion: tier?.outputPerMillion ?? baseRates.outputPerMillion,
    cacheReadPerMillion:
      tier?.cacheReadPerMillion ?? baseRates.cacheReadPerMillion,
    cacheWritePerMillion:
      baseRates.cacheWritePerMillion ?? tier?.inputPerMillion ?? baseRates.inputPerMillion,
    minCacheableTokens: Math.max(0, baseRates.minCacheableTokens ?? 0),
  };
  const validRates = Object.values(rates).every((value) => Number.isFinite(value) && value >= 0);
  const modelTier = input.modelTier ?? "strong";
  if (!validRates || modelTier === "unknown") {
    return {
      action: "none",
      reason: !validRates ? "unknown_pricing" : "unknown_model_tier",
      estimatedSavingsUsd: 0,
      estimatedCostUsd: 0,
      netBenefitUsd: 0,
      requiredBenefitUsd: 0,
    };
  }
  if (!input.hasMultipleSpans) {
    return {
      action: "none",
      reason: "no_multiple_work_spans",
      estimatedSavingsUsd: 0,
      estimatedCostUsd: 0,
      netBenefitUsd: 0,
      requiredBenefitUsd: 0,
    };
  }
  if (
    input.lastEditStep !== undefined &&
    input.currentStep - input.lastEditStep <= preset.advertiseCooldownSteps
  ) {
    return {
      action: "none",
      reason: "edit_cooldown",
      estimatedSavingsUsd: 0,
      estimatedCostUsd: 0,
      netBenefitUsd: 0,
      requiredBenefitUsd: 0,
    };
  }
  if (input.expectedRemainingCalls <= 0 || input.estimatedSavingsTokens <= 0) {
    return {
      action: "none",
      reason: "no_remaining_work",
      estimatedSavingsUsd: 0,
      estimatedCostUsd: 0,
      netBenefitUsd: 0,
      requiredBenefitUsd: 0,
    };
  }

  const cachedTokens = Math.max(0, input.cachedPrefixTokens ?? 0);
  const cacheEligible =
    cachedTokens > 0 &&
    cachedTokens >= rates.minCacheableTokens &&
    !input.cacheExpired;
  // 携带成本：未来每次请求都要重复支付的部分（缓存命中按读取价；未达最小缓存前缀/过期按输入价）
  const carryingRate =
    cacheEligible && rates.cacheReadPerMillion > 0
      ? rates.cacheReadPerMillion
      : rates.inputPerMillion;
  const savingsUsd =
    usdFor(input.estimatedSavingsTokens, carryingRate) * input.expectedRemainingCalls;

  // 折叠成本：任务模型在已有上下文里输出摘要 + 改写前缀后的缓存重建（缓存写价或输入-读取差）
  const summaryUsd = usdFor(input.estimatedSummaryTokens, rates.outputPerMillion);
  const rebuildRate = cacheEligible
    ? Math.max(0, rates.cacheWritePerMillion - rates.cacheReadPerMillion)
    : 0;
  const cacheRebuildUsd = cacheEligible
    ? usdFor(cachedTokens, rebuildRate > 0 ? rebuildRate : Math.max(0, rates.inputPerMillion - rates.cacheReadPerMillion))
    : 0;
  const maintenanceUsd = preset.includeMaintenanceStepCost
    ? (input.maintenanceStepCostUsd ?? 0)
    : 0;
  const costUsd = summaryUsd + cacheRebuildUsd + maintenanceUsd;

  // 未来找回/重做风险：被折叠内容越多、找回概率越高，收益要求越高
  const recallProbability = Math.max(0, Math.min(1, input.recallProbability ?? 0.1));
  const recallRiskUsd = usdFor(input.estimatedSavingsTokens, rates.inputPerMillion) * recallProbability;

  const netBenefitUsd = savingsUsd - costUsd - recallRiskUsd;
  const multiplier =
    preset.minBenefitRatio *
    (modelTier === "weak" ? preset.weakModelThresholdMultiplier : 1);
  const requiredBenefitUsd = costUsd * multiplier;
  if (netBenefitUsd <= requiredBenefitUsd) {
    return {
      action: "none",
      reason: "insufficient_net_benefit",
      estimatedSavingsUsd: savingsUsd,
      estimatedCostUsd: costUsd,
      netBenefitUsd,
      requiredBenefitUsd,
    };
  }
  return {
    action: "advertise",
    reason: "positive_expected_value",
    estimatedSavingsUsd: savingsUsd,
    estimatedCostUsd: costUsd,
    netBenefitUsd,
    requiredBenefitUsd,
  };
}

/** 请求前缀指纹：system prompt、工具 schema 与消息共同决定供应商缓存是否命中 */
export function contextRequestFingerprint(input: {
  model: string;
  system: string;
  tools?: unknown;
  messages?: unknown;
}): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)]),
      );
    }
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(input)))
    .digest("hex")
    .slice(0, 32);
}

/** 影子策略对比：同一请求输入同时评估 paper-v1 与 hl-v1，供灰度/回放统计 */
export function compareContextPolicyPresets(
  input: Omit<ContextPolicyInput, "preset">,
  presets: readonly ContextPolicyPreset[] = ["paper-v1", "hl-v1"],
): Record<ContextPolicyPreset, ContextPolicyDecision> {
  const paper = evaluateContextPolicy({ ...input, preset: "paper-v1" });
  const hl = evaluateContextPolicy({ ...input, preset: "hl-v1" });
  const all: Record<ContextPolicyPreset, ContextPolicyDecision> = {
    "paper-v1": paper,
    "hl-v1": hl,
  };
  const out = {} as Record<ContextPolicyPreset, ContextPolicyDecision>;
  for (const preset of presets) out[preset] = all[preset];
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 工具输出入口卸载策略
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolOffloadInput {
  toolName: string;
  content: string;
  ok: boolean;
  /** 单次找回预计额外消耗的 token/字符成本；缺省按内容规模保守估算 */
  recallCostChars?: number;
  /** 默认卸载门槛：内容少于该值不做入口卸载 */
  minContentChars?: number;
}

export interface ToolOffloadPlan {
  offload: boolean;
  reason: string;
  preview: string;
  originalChars: number;
  previewChars: number;
  savedChars: number;
  archiveRequired: boolean;
}

const NO_OFFLOAD_TOOLS = new Set([
  "edit",
  "write",
  "read",
  "workspace_file_link",
  "context_manage",
  "context_fold",
  "update_plan",
  "skill_load",
  "tool_load",
]);

/**
 * 工具输出入口卸载：先归档完整内容，只有预览显著更短且节省覆盖未来找回成本时才替换。
 * 错误输出门槛更高，保留退出码/报错路径/关键堆栈。
 */
export function planToolOffload(input: ToolOffloadInput): ToolOffloadPlan {
  const toolName = input.toolName.trim();
  const content = input.content ?? "";
  const originalChars = content.length;
  const keep = (): ToolOffloadPlan => ({
    offload: false,
    reason: NO_OFFLOAD_TOOLS.has(toolName)
      ? "compact_or_context_tool"
      : originalChars <= 0
        ? "empty"
        : "below_threshold",
    preview: content,
    originalChars,
    previewChars: originalChars,
    savedChars: 0,
    archiveRequired: false,
  });
  if (NO_OFFLOAD_TOOLS.has(toolName) || originalChars === 0) return keep();

  const minChars = Math.max(1_000, input.minContentChars ?? 8_000) * (input.ok ? 1 : 2);
  if (originalChars < minChars) return keep();

  const previewLimit = input.ok ? 0.5 : 0.4;
  const recallCost = Math.max(
    200,
    input.recallCostChars ?? Math.floor(originalChars * (input.ok ? 0.08 : 0.15)),
  );
  // 保留头尾与结构化指引；错误输出保留更多尾部（堆栈/根因通常在末尾）
  const headShare = input.ok ? 0.6 : 0.35;
  const budget = Math.floor(originalChars * previewLimit) - 160;
  if (budget <= 200) return keep();
  const headLen = Math.max(80, Math.floor(budget * headShare));
  const tailLen = Math.max(0, budget - headLen);
  const note =
    `\n\n[完整输出已归档；当前仅保留预览（${originalChars} 字符）。` +
    `需要细节时按引用读取，单次读取请分页。]\n\n`;
  const preview =
    content.slice(0, headLen) +
    note +
    (tailLen > 0 ? content.slice(-tailLen) : "");
  const savedChars = originalChars - preview.length;
  if (preview.length > originalChars * previewLimit || savedChars <= recallCost) {
    return {
      offload: false,
      reason: "savings_below_recall_cost",
      preview: content,
      originalChars,
      previewChars: originalChars,
      savedChars: 0,
      archiveRequired: false,
    };
  }
  return {
    offload: true,
    reason: input.ok ? "preview_shrinks_and_pays_back" : "error_preview_shrinks_and_pays_back",
    preview,
    originalChars,
    previewChars: preview.length,
    savedChars,
    archiveRequired: true,
  };
}
