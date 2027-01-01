import { randomUUID } from "node:crypto";
import type { ImageInput, Message, VideoInput } from "@hl/ai";
import type {
  AttachmentView,
  ConversationMeta,
  HostEvent,
  MessageView,
  ServerEvent,
  StartTurnResult,
  TurnView,
} from "@hl/contracts";
import type { BotDefinition, BotRegistry } from "./bots.ts";
import type { ConversationState } from "@hl/domain-bots";
import { followUpCorrectionOf } from "@hl/domain-intelligence";
import type { LearningStore, LearningRecallHit, TurnTrace } from "@hl/domain-intelligence";
import type { LearningPreferenceStore } from "@hl/domain-intelligence";
import type { ConversationStore } from "./store.ts";
import { prepareAttachmentContent } from "./attachment-content.ts";
import type { DelegationBackfillBook } from "./delegation-backfill.ts";
import { buildDelegationBrief, HttpError, providerSupportsImages, providerSupportsVideo, stripLeadingBotMention, TURN_INPUT_MAX_CHARS } from "@hl/contracts";
import { isCompactCommand } from "./turn-runner.ts";
import { resumeContextFor } from "./resume.ts";
import {
  contextNeedQuery,
  contextPlanSections,
  mergeContextPlans,
} from "@hl/domain-memory";
import {
  buildTaskContract,
  describeMissingCapabilities,
  missingSpecificRequirements,
  planTurnExecution,
  singleStepAllowedTools,
  taskContractNote,
  type ExecutionPlan,
} from "./execution-policy.ts";

const MAX_INPUT = TURN_INPUT_MAX_CHARS;
const MAX_CLIENT_TURN_ID = 120;

function formatBytes(size: number): string {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

/**
 * 经验召回用的查询文本：当前消息常常只是「继续」「按刚才那几步做」，
 * 只拿当前消息检索会完全丢失任务关键词。带上最近一条有内容的用户原话
 * （短指代时再补前一条），并保留尾部（当前消息优先），让 hzbs/gsd/gtpu
 * 这类线索能召回对应 runbook。
 */
export function recallQueryOf(baseMessages: readonly Message[], text: string): string {
  const meaningful = baseMessages
    .filter((message) => message.role === "user")
    .map((message) => message.content.replace(/\s+/g, " ").trim())
    .filter(
      (content) =>
        content.length >= 2 &&
        !/^(?:继续|好的?|嗯+|行|可以|ok|okay|接着|然后呢)[\s，。,.!！?？]*$/i.test(content),
    );
  const prior: string[] = [];
  const latest = meaningful[meaningful.length - 1];
  if (latest) {
    prior.push(latest.slice(0, 400));
    // 最近一句是「同步到吧」「看设备有没有起来」这类短指代时，再带上前一条找任务词；
    // 最近一句本身信息足够（如完整步骤）就只带这一条，避免把更早的无关任务混进来。
    const previous = meaningful[meaningful.length - 2];
    if (latest.length < 40 && previous) prior.unshift(previous.slice(0, 400));
  }
  return [...prior, text.replace(/\s+/g, " ").trim()].join(" ").slice(-900);
}

/** 附件以 manifest 形式进入模型输入；文件本身留在 workspace，由工具按需读取 */
function attachmentManifest(attachments: AttachmentView[]): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map(
    (item, index) =>
      `${index + 1}. ${item.name} (${item.mime}, ${formatBytes(item.size)}) → ${item.path}`,
  );
  return (
    "\n\n[附件]\n" +
    lines.join("\n") +
    "\n请按相对 workspace 路径读取这些文件（必要时交给编码执行手）。"
  );
}

/** Turn 入口需要的 BotManager 能力；不包含 Turn 执行细节。 */
interface Ctx {
  states: Map<string, ConversationState>;
  registry: BotRegistry;
  store: ConversationStore;
  learning: LearningStore;
  learningPreferences: LearningPreferenceStore;
  applyImplicitVerification(botId: string, turnId: string, note?: string): Promise<void>;
  delegationBackfill: DelegationBackfillBook;
  botContextReloader: {
    readonly hasRecursiveWatch: boolean;
    reloadAll(botId: string): Promise<void>;
  };
  /** 每轮检查工作区 AGENTS.md/CLAUDE.md 是否变化（可选，宿主实现） */
  reloadWorkspaceInstructions?(state: ConversationState): Promise<void>;
  turnAdmission: { foregroundTurns: Set<string> };
  /** 每 Bot 启动互斥，由 BotManager 实现 */
  withTurnStartLock<T>(botId: string, fn: () => Promise<T>): Promise<T>;
  /** Bot 级执行权（私聊与群聊共用）：返回释放函数；未实现时退化为原行为 */
  acquireExecutionSlot?(botId: string, holder: string): Promise<() => void>;
  /** 把本次私聊回合持有的执行权登记到 turnId，由 turn-runner 结束时释放 */
  registerTurnExecutionSlot?(turnId: string, release: () => void): void;
  startTurnUnlocked(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: {
      forwardedBy?: string;
      forwardedTask?: string;
      forwardedContext?: string;
      attachments?: unknown;
      internal?: boolean;
      background?: boolean;
      silent?: boolean;
      forceNew?: boolean;
      steerTurnId?: string;
      resumeQueuedTurnId?: string;
      kind?: "notice" | "scheduled";
      taskName?: string;
      matterId?: string;
      matterTitle?: string;
      matterKind?: "answer" | "wake" | "synthesis";
      displayInput?: string;
      channel?: "voice";
      voiceCallId?: string;
    },
  ): Promise<StartTurnResult>;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
  isClosing(): boolean;
  ensureState(botId: string): Promise<ConversationState>;
  modelEntry(name: string): import("./settings.ts").ModelEntry;
  normalizeAttachments(botId: string, raw: unknown): Promise<AttachmentView[]>;
  readUpload(botId: string, relative: string): Promise<{ data: Buffer; mime: string }>;
  prefetchHistoryFor(
    state: ConversationState,
    query: string,
    force?: boolean,
    needQuery?: string,
  ): Promise<string[]>;
  contextUsageOf(state: ConversationState): { ratio: number };
  prefetchLessonsFor(
    state: ConversationState,
    query: string,
  ): Promise<{ text: string; hits: LearningRecallHit[]; rules: string[]; preferences: string[] }>;
  refreshRuntimeContext(
    state: ConversationState,
    query?: string,
    extraSections?: string[],
  ): void;
  /** 回合开始前投影事件日志（含硬安全阀）并返回临时上下文地图 */
  prepareContextTurn?(state: ConversationState, executionPlan?: ExecutionPlan): Promise<string[]>;
  /** 用当前消息重建上下文事件日志（重置会话/重放 Turn/检查点恢复） */
  resetContextForMessages?(state: ConversationState, messages: readonly Message[]): Promise<void>;
  runTurn(
    state: ConversationState,
    turn: TurnView,
    input: string,
    baseMessages: Message[],
    controller: AbortController,
    images?: ImageInput[],
    executionPlan?: ExecutionPlan,
    videos?: VideoInput[],
  ): Promise<void>;
  saveNow(state: ConversationState): Promise<void>;
  broadcast(state: ConversationState, make: (seq: number) => ServerEvent): void;
  metaOf(state: ConversationState): ConversationMeta;
  activeTurnOf(state: ConversationState): TurnView | null;
  activeTurnsOf(state: ConversationState): TurnView[];
  displayName(definition: BotDefinition): string;
  hasOwnRunningTurn(state: ConversationState): boolean;
  preemptConsolidation(state: ConversationState): void;
  admitTurn(): Promise<void>;
  releaseForegroundSlot(): void;
  releaseTurnSlot(turnId: string): void;
  flushPendingRuntime(state: ConversationState): void;
  appendTurnEnd(state: ConversationState, turn: TurnView): Promise<void>;
  broadcastHost(event: HostEvent): void;
  enqueueReflect?(state: ConversationState, trace: TurnTrace): Promise<void>;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: {
      forwardedBy?: string;
      forwardedTask?: string;
      forwardedContext?: string;
      attachments?: unknown;
      internal?: boolean;
      background?: boolean;
      /** 自动通知 / 定时任务：UI 用紧凑卡片展示，不按普通对话轮次渲染 */
      kind?: "notice" | "scheduled";
      /** 定时任务名称；配合 kind="scheduled" 展示 */
      taskName?: string;
      matterId?: string;
      matterTitle?: string;
      matterKind?: "answer" | "wake" | "synthesis";
      /** 给用户看的输入摘要（内部指令回合用，不改变实际模型输入） */
      displayInput?: string;
      /** 静默任务：结果只进运行记录，不在对话界面显示 */
      silent?: boolean;
      /** 显式新开一个任务：占用独立任务块，排队等前一轮结束后执行 */
      forceNew?: boolean;
      /** 插话到指定 Turn（可以是排队中的任务）；不传则沿用旧的「插到当前执行轮」行为 */
      steerTurnId?: string;
      /** 内部：把已排队的任务取出开始执行 */
      resumeQueuedTurnId?: string;
      channel?: "voice";
      voiceCallId?: string;
    },
  ): Promise<StartTurnResult>;
}

export const turnStart = {
  /** 解析消息里的 @提及：按名字/id/别名匹配其他 Bot；无匹配返回 null */
  async resolveMention(
    this: Ctx,
    botId: string,
    text: string,
  ): Promise<BotDefinition | null> {
    const mention = /(?:^|\s)@([^\s@]+)/.exec(text);
    if (!mention) return null;
    const token = mention[1].toLowerCase();
    const source = await this.registry.get(botId);
    const sourceOwner = source?.ownerUserId;
    // 遍历注册表里的全部 Bot 定义，而不是只遍历已加载的 states：
    // 休眠（未 ensureState）的 Bot 不在 states 里，否则 @提及 会被误判为不存在。
    for (const definition of await this.registry.list()) {
      if (definition.id === botId) continue;
      if (definition.status !== "active") continue;
      // 多租户：双方都有 ownerUserId 时才要求严格同租户；缺省 owner 的旧 Bot 视为公共/历史 Bot。
      if (sourceOwner && definition.ownerUserId && definition.ownerUserId !== sourceOwner) continue;
      const name = this.displayName(definition).toLowerCase();
      const alias = definition.alias?.toLowerCase();
      if (name === token || definition.id.toLowerCase() === token || alias === token) {
        return definition;
      }
    }
    return null;
  },

  /**
   * @ 提及转发：消息在发起方对话里留一条影子 Turn（用户界面可见），
   * 实际由目标 Bot 执行；目标完成后回复回填到影子 Turn。
   */
  async forwardTurn(
    this: Ctx,
    fromBotId: string,
    targetId: string,
    input: string,
    clientTurnId: string,
  ): Promise<StartTurnResult> {
    const from = await this.ensureState(fromBotId);
    const target = await this.ensureState(targetId);
    const sourceDefinition = await this.registry.get(fromBotId).catch(() => null);
    const fromName = sourceDefinition ? this.displayName(sourceDefinition) : fromBotId;
    const targetDefinition = await this.registry.get(targetId).catch(() => null);
    const targetName = targetDefinition ? this.displayName(targetDefinition) : targetId;
    const cleanTask =
      stripLeadingBotMention(input, [targetName, targetId, targetDefinition?.alias]) || input.trim();
    const contract = buildTaskContract({ objective: cleanTask });
    const missingBeforeStart = missingSpecificRequirements(
      target.runtime.toolCatalog(),
      contract.requiredCapabilities,
    );
    if (missingBeforeStart.length > 0) {
      throw new HttpError(
        409,
        "MISSING_CAPABILITY",
        `目标 Bot「${targetName}」缺少完成此任务的能力：${describeMissingCapabilities({
          verified: false,
          matchedRequirements: [],
          missingRequirements: missingBeforeStart,
          matchedTools: [],
        })}`,
      );
    }

    const existing = from.record.clientTurns[clientTurnId];
    if (existing) {
      if (existing.status === "running" || existing.status === "done") {
        return { turnId: existing.turnId, reused: true, deliveredTo: targetId };
      }
      if (existing.status === "failed") {
        throw new HttpError(
          409,
          "TURN_FAILED",
          "previous turn failed; retry with a new clientTurnId",
          existing.retryable ?? false,
        );
      }
      throw new HttpError(
        409,
        "TURN_INTERRUPTED",
        "previous turn was interrupted; retry with a new clientTurnId",
        true,
      );
    }
    if (this.hasOwnRunningTurn(from)) {
      throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
    }
    // 目标 Bot 正忙时不再拒绝：把转发任务排进它的队列，当前任务结束后自动执行并回填影子 Turn。
    const targetBusy =
      target.queuedTurns.length > 0 ||
      target.record.turns.some(
        (turn) => turn.status === "running" && !turn.forwardedTo && !turn.queued,
      );
    if (!targetBusy) {
      this.preemptConsolidation(target);
    }

    const now = Date.now();
    const turnId = "turn-" + randomUUID();
    const shadow: TurnView = {
      id: turnId,
      botId: fromBotId,
      clientTurnId,
      status: "running",
      startedAt: now,
      forwardedTo: targetId,
      user: {
        id: "msg-" + randomUUID(),
        role: "user",
        content: input,
        createdAt: now,
      },
      assistant: {
        id: "msg-" + randomUUID(),
        role: "assistant",
        content: "",
        deliveryStatus: "pending",
        createdAt: now,
      },
      tools: [],
    };
    from.record.turns.push(shadow);
    from.record.clientTurns[clientTurnId] = { turnId, status: "running" };
    // 影子 Turn 只是在来源对话里留一张委托卡片，来源 Bot 本身并没有执行，
    // 所以不能把会话状态设为 running，否则用户会被锁在“等待/只能插话”里。
    from.record.status = "idle";
    from.record.updatedAt = new Date().toISOString();
    await this.store
      .appendLog(fromBotId, {
        type: "turn.start",
        at: now,
        turnId,
        clientTurnId,
        user: shadow.user,
      })
      .catch(() => undefined);
    await this.saveNow(from);
    this.broadcast(from, (seq) => ({
      type: "turn.start",
      turnId,
      clientTurnId,
      userContent: input,
      forwardedTo: targetId,
      ts: now,
      seq,
    }));
    this.broadcastHost({ type: "bot.changed", id: fromBotId, action: "turn.started" });

    try {
      const brief = buildDelegationBrief({ fromName, task: cleanTask });
      const briefContent =
        contract.requiredCapabilities.length > 0
          ? brief.content + "\n\n" + taskContractNote(contract)
          : brief.content;
      const started = await this.startTurn(targetId, briefContent, clientTurnId, {
        forwardedBy: fromBotId,
        forwardedTask: brief.task,
        // 目标忙碌时走队列；空闲时 forceNew 也只是立即创建本轮，不改变行为。
        forceNew: targetBusy,
      });
      this.delegationBackfill.pending.set(started.turnId, {
        kind: "mention",
        fromBotId,
        fromTurnId: turnId,
        clientTurnId,
        targetId,
        targetName,
        task: input,
        contract,
        startedAt: now,
      });
      return { turnId, deliveredTo: targetId };
    } catch (error) {
      shadow.status = "failed";
      shadow.endedAt = Date.now();
      shadow.errorCode = "FORWARD_FAILED";
      if (shadow.assistant) shadow.assistant.deliveryStatus = "failed";
      from.record.clientTurns[clientTurnId] = { turnId, status: "failed", retryable: false };
      from.record.status = "idle";
      from.record.updatedAt = new Date().toISOString();
      await this.saveNow(from);
      await this.appendTurnEnd(from, shadow);
      this.broadcast(from, (seq) => ({
        type: "turn.end",
        turnId,
        status: "failed",
        errorCode: "FORWARD_FAILED",
        seq,
      }));
      throw error;
    }
  },

  /**
   * 编辑/重新生成某一轮：把该轮及其之后的 Turn 从当前上下文移除，
   * 再用新文本重跑。一个 Bot 仍只有一条会话，log.jsonl 的完整记录不删除。
   */
  async replayTurn(
    this: Ctx,
    botId: string,
    turnId: string,
    input: string,
    clientTurnId: string,
    options: { attachments?: unknown } = {},
  ): Promise<StartTurnResult> {
    if (this.isClosing()) {
      throw new HttpError(503, "HOST_CLOSING", "host is shutting down");
    }
    const state = await this.ensureState(botId);
    if (state.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
    }
    const index = state.record.turns.findIndex((turn) => turn.id === turnId);
    if (index < 0) {
      throw new HttpError(404, "TURN_NOT_FOUND", "turn not found");
    }
    const target = state.record.turns[index]!;
    if (target.internal || target.forwardedTo || target.forwardedBy) {
      throw new HttpError(409, "TURN_NOT_REPLAYABLE", "this turn cannot be replayed");
    }
    const text = typeof input === "string" ? input.trim() : "";
    if (!text || text.length > MAX_INPUT) {
      throw new HttpError(422, "INVALID_INPUT", "input must be 1.." + MAX_INPUT + " characters");
    }
    if (!clientTurnId || clientTurnId.length > MAX_CLIENT_TURN_ID) {
      throw new HttpError(422, "INVALID_INPUT", "clientTurnId is required");
    }
    if (state.record.clientTurns[clientTurnId]) {
      throw new HttpError(409, "TURN_CLIENT_ID_CONFLICT", "clientTurnId already used");
    }

    // 用户重跑是“这次没做好”的最强信号；必须在删除该轮之前落盘。
    const replayedTrace = await this.learning
      .feedback(botId, { turnId, type: "replayed", text })
      .catch(() => null);
    if (replayedTrace && this.enqueueReflect) {
      // 重跑常发生在该轮已经复盘过之后：带着新的纠正指令重新入队，避免纠正只落在文件里没人学。
      await this.enqueueReflect(state, replayedTrace).catch(() => undefined);
    }
    // 隐式验证：把该轮诊断判为 rejected 并自动回滚它写入的经验，不依赖人工复核。
    void this.applyImplicitVerification(botId, turnId, text).catch(() => undefined);

    // TurnView 没有 message id 关联；从消息尾部数目标轮之后的 user 消息，
    // 切点只依赖仍在保留窗口内的后续轮次，不受更早 Turn 被裁剪影响。
    const afterTarget = state.record.turns
      .slice(index + 1)
      .reduce((sum, turn) => sum + 1 + (turn.userMessages?.length ?? 0), 0);
    let seenAfter = 0;
    let cut = 0;
    for (let i = state.record.messages.length - 1; i >= 0; i -= 1) {
      if (state.record.messages[i]!.role !== "user") continue;
      if (seenAfter === afterTarget) {
        cut = i;
        break;
      }
      seenAfter += 1;
    }
    // 压缩可能已经把早期 user 消息换成摘要：此时只保留 system 上下文。
    if (cut === 0) cut = Math.min(state.record.messages.length, 1);

    const removed = state.record.turns.slice(index);
    for (const turn of removed) {
      state.recallByTurn.delete(turn.id);
      state.preferencesByTurn.delete(turn.id);
    }
    state.record.turns = state.record.turns.slice(0, index);
    for (const turn of removed) delete state.record.clientTurns[turn.clientTurnId];
    state.record.messages = state.record.messages.slice(0, cut);
    state.record.checkpoint = { covered: 0, fired: [] };
    state.record.status = "idle";
    state.record.updatedAt = new Date().toISOString();
    state.activeTurnId = null;
    state.activeController = null;
    state.pendingSteer = [];
    state.sessionState = null;
    state.runtime.restoreMessages(state.record.messages);
    await this.resetContextForMessages?.(state, state.record.messages).catch(() => undefined);
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({ type: "turn.replaced", turnId, seq }));

    return await this.startTurn(botId, text, clientTurnId, options);
  },

  /** 公共入口：同 Bot 串行化，避免并发请求同时通过运行中检查与幂等检查。 */
  async startTurn(
    this: Ctx,
    botId: string,
    input: string,
    clientTurnId: string,
    options: {
      forwardedBy?: string;
      forwardedTask?: string;
      forwardedContext?: string;
      attachments?: unknown;
      internal?: boolean;
      background?: boolean;
      silent?: boolean;
      forceNew?: boolean;
      /** 仅供宿主在回合收尾/回填过程中调用：立即入队，等当前回合 finally 再启动 */
      queueOnly?: boolean;
      steerTurnId?: string;
      resumeQueuedTurnId?: string;
      kind?: "notice" | "scheduled";
      taskName?: string;
      matterId?: string;
      matterTitle?: string;
      matterKind?: "answer" | "wake" | "synthesis";
      displayInput?: string;
      channel?: "voice";
      voiceCallId?: string;
    } = {},
  ): Promise<StartTurnResult> {
    // 准入（幂等检查/排队/插话）不等待 Bot 执行权：忙碌时只入队并立即返回，
    // 真正要启动执行时才在 startTurnUnlocked 内获取执行权（与群聊回合串行）。
    return await this.withTurnStartLock(botId, () =>
      this.startTurnUnlocked(botId, input, clientTurnId, options),
    );
  },

  async startTurnUnlocked(
    this: Ctx,
    botId: string,
    input: string,
    clientTurnId: string,
    options: {
      forwardedBy?: string;
      forwardedTask?: string;
      forwardedContext?: string;
      attachments?: unknown;
      internal?: boolean;
      /** 后台任务：不占前台配额，也不进入排队 */
      background?: boolean;
      /** 自动通知 / 定时任务：UI 用紧凑卡片展示 */
      kind?: "notice" | "scheduled";
      /** 定时任务名称；配合 kind="scheduled" 展示 */
      taskName?: string;
      matterId?: string;
      matterTitle?: string;
      matterKind?: "answer" | "wake" | "synthesis";
      /** 静默任务：结果只进运行记录，不在对话界面显示 */
      silent?: boolean;
      displayInput?: string;
      forceNew?: boolean;
      /** 仅供宿主在回合收尾/回填过程中调用：立即入队，等当前回合 finally 再启动 */
      queueOnly?: boolean;
      steerTurnId?: string;
      resumeQueuedTurnId?: string;
      channel?: "voice";
      voiceCallId?: string;
    } = {},
  ): Promise<StartTurnResult> {
    if (this.isClosing()) {
      throw new HttpError(503, "HOST_CLOSING", "host is shutting down");
    }
    const state = await this.ensureState(botId);
    let text = typeof input === "string" ? input.trim() : "";
    let attachments = await this.normalizeAttachments(botId, options.attachments);
    const modelEntry = this.modelEntry(state.profile.model);
    const supportsVideo = modelEntry.supportsVideo ?? providerSupportsVideo(modelEntry.provider, modelEntry.model);
    const supportsImages = modelEntry.supportsImages ?? providerSupportsImages(modelEntry.provider, modelEntry.model);
    let attachmentContent = await prepareAttachmentContent(
      attachments,
      (relative) => this.readUpload(botId, relative),
      {
        video: {
          workspace: state.profile.workspace,
          supportsVideo,
          supportsImages,
          ...(modelEntry.videoMaxBytes !== undefined ? { videoMaxBytes: modelEntry.videoMaxBytes } : {}),
        },
      },
    );
    // 排队任务真正开始执行时，复用入队时已经预处理好的输入与附件。
    const resumeIndex = options.resumeQueuedTurnId
      ? state.queuedTurns.findIndex((entry) => entry.turn.id === options.resumeQueuedTurnId)
      : -1;
    const resumeEntry = resumeIndex >= 0 ? state.queuedTurns[resumeIndex] : undefined;
    if (resumeEntry) {
      text = resumeEntry.text;
      attachments = resumeEntry.attachments;
      attachmentContent = resumeEntry.attachmentContent;
      options.silent = resumeEntry.silent;
      options.background = resumeEntry.background;
      options.kind = resumeEntry.kind;
      options.taskName = resumeEntry.taskName;
      options.channel = resumeEntry.channel;
      options.voiceCallId = resumeEntry.voiceCallId;
      options.forwardedBy = resumeEntry.forwardedBy;
      options.forwardedTask = resumeEntry.turn.forwardedTask ?? resumeEntry.forwardedTask;
      options.forwardedContext = resumeEntry.turn.forwardedContext ?? resumeEntry.forwardedContext;
      options.matterId = resumeEntry.turn.matterId ?? resumeEntry.matterId;
      options.matterTitle = resumeEntry.turn.matterTitle ?? resumeEntry.matterTitle;
      options.matterKind = resumeEntry.turn.matterKind ?? resumeEntry.matterKind;
      options.displayInput = resumeEntry.turn.displayInput ?? options.displayInput;
    }
    if ((!text && attachments.length === 0) || text.length > MAX_INPUT) {
      throw new HttpError(422, "INVALID_INPUT", "input must be 1.." + MAX_INPUT + " characters");
    }
    if (!clientTurnId || clientTurnId.length > MAX_CLIENT_TURN_ID) {
      throw new HttpError(422, "INVALID_INPUT", "clientTurnId is required");
    }

    // 排队任务的 clientTurnId 在入队时已登记，恢复执行时不能被去重逻辑当成重复请求。
    const existing = resumeEntry ? undefined : state.record.clientTurns[clientTurnId];
    if (existing) {
      if (existing.status === "running" || existing.status === "done") {
        return { turnId: existing.turnId, reused: true };
      }
      if (existing.status === "failed") {
        throw new HttpError(
          409,
          "TURN_FAILED",
          "previous turn failed; retry with a new clientTurnId",
          existing.retryable ?? false,
        );
      }
      throw new HttpError(
        409,
        "TURN_INTERRUPTED",
        "previous turn was interrupted; retry with a new clientTurnId",
        true,
      );
    }

    // 指定目标的插话：允许插到排队中的任务，让多个任务块各自收到补充内容。
    if (options.steerTurnId && !resumeEntry) {
      const target = state.record.turns.find(
        (turn) => turn.id === options.steerTurnId && turn.status === "running" && !turn.forwardedTo,
      );
      if (!target) throw new HttpError(409, "TURN_BUSY", "目标任务已结束，无法追加内容");
      if (state.steerTurns.get(clientTurnId) === target.id) {
        return { turnId: target.id, steered: true };
      }
      const message: MessageView = {
        id: "msg-" + randomUUID(),
        role: "user",
        content: text,
        createdAt: Date.now(),
      };
      target.userMessages = [...(target.userMessages ?? []), message];
      state.steerTurns.set(clientTurnId, target.id);
      const queued = state.queuedTurns.find((entry) => entry.turn.id === target.id);
      if (queued) {
        // 排队任务还没进入 runtime，插话直接并进入它的输入。
        queued.text = [queued.text, text].filter(Boolean).join("\n\n");
      } else {
        state.pendingSteer.push(message);
      }
      state.record.updatedAt = new Date().toISOString();
      await this.saveNow(state);
      this.broadcast(state, (seq) => ({ type: "steer", turnId: target.id, message, seq }));
      return { turnId: target.id, steered: true };
    }

    // 宿主侧确定性执行路由：稳定问题直接回答；当前外部状态/动作走任务通道并设行动预算。
    const executionPlan = planTurnExecution({
      input: text,
      attachments: attachments.length,
      forwardedBy: options.forwardedBy,
      internal: options.internal,
      background: options.background,
      silent: options.silent,
      kind: options.kind,
      channel: options.channel,
    });
    if (executionPlan.mode === "single_step_external") {
      const catalog = state.runtime.toolCatalog();
      const matched = singleStepAllowedTools(catalog, executionPlan.requirements);
      if (matched.length > 0) {
        executionPlan.allowedTools = matched;
      } else if (catalog.some((tool) => tool.name === "bot_delegate")) {
        // 主 Bot 自己没有该能力时只允许委派，避免多步探索后再转交。
        executionPlan.allowedTools = ["bot_delegate"];
        executionPlan.missingCapabilities = executionPlan.requirements.map((req) => req.label);
      } else {
        executionPlan.missingCapabilities = executionPlan.requirements.map((req) => req.label);
      }
    }

    // 静默/后台 Turn 同样占用 Bot 的运行时；不能再被当作“空闲”而并发启动。
    const runningTurn = state.record.turns.find(
      (turn) => turn.status === "running" && !turn.forwardedTo && !turn.queued,
    );
    if (runningTurn?.silent && !options.forceNew && !resumeEntry && !options.steerTurnId) {
      throw new HttpError(409, "TURN_BUSY", "bot is running a silent background task", true, 5);
    }
    // 委派/提及轮绝不能被当成普通插话（steer）混进目标当前轮：即使目标在检查后瞬间变忙也要排队。
    if (
      !resumeEntry &&
      (options.queueOnly === true ||
        (runningTurn &&
          (options.forceNew || options.forwardedBy || options.background || options.silent)))
    ) {
      // 显式新任务：先建成独立任务块，等当前执行轮结束后再启动，避免同一个 runtime 被两轮同时改写。
      if (state.queuedTurns.length >= 8) {
        throw new HttpError(429, "RATE_LIMITED", "too many queued turns for this bot", true, 5);
      }
      const now = Date.now();
      const turnId = "turn-" + randomUUID();
      const queuedTurn: TurnView = {
        id: turnId,
        botId,
        clientTurnId,
        status: "running",
        queued: true,
        startedAt: now,
        executionMode: executionPlan.mode,
        ...(options.forwardedBy ? { forwardedBy: options.forwardedBy } : {}),
        ...(options.forwardedTask ? { forwardedTask: options.forwardedTask } : {}),
        ...(options.forwardedContext ? { forwardedContext: options.forwardedContext } : {}),
        ...(options.matterId ? { matterId: options.matterId } : {}),
        ...(options.matterTitle ? { matterTitle: options.matterTitle } : {}),
        ...(options.matterKind ? { matterKind: options.matterKind } : {}),
        ...(options.displayInput ? { displayInput: options.displayInput } : {}),
        ...(options.silent ? { silent: true } : {}),
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.taskName ? { taskName: options.taskName } : {}),
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
        user: {
          id: "msg-" + randomUUID(),
          role: "user",
          content: text,
          attachments: attachments.length ? attachments : undefined,
          createdAt: now,
        },
        assistant: {
          id: "msg-" + randomUUID(),
          role: "assistant",
          content: "",
          thinking: "",
          deliveryStatus: "pending",
          createdAt: now,
        },
        tools: [],
      };
      state.record.turns.push(queuedTurn);
      state.record.clientTurns[clientTurnId] = { turnId, status: "running" };
      state.queuedTurns.push({
        turn: queuedTurn,
        clientTurnId, text, attachments, attachmentContent,
        ...(options.forwardedBy ? { forwardedBy: options.forwardedBy } : {}),
        ...(options.forwardedTask ? { forwardedTask: options.forwardedTask } : {}),
        ...(options.forwardedContext ? { forwardedContext: options.forwardedContext } : {}),
        ...(options.matterId ? { matterId: options.matterId } : {}),
        ...(options.matterTitle ? { matterTitle: options.matterTitle } : {}),
        ...(options.matterKind ? { matterKind: options.matterKind } : {}),
        ...(options.silent ? { silent: true } : {}),
        ...(options.background ? { background: true } : {}),
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.taskName ? { taskName: options.taskName } : {}),
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
      });
      state.record.status = "running";
      state.record.updatedAt = new Date().toISOString();
      await this.saveNow(state);
      this.broadcast(state, (seq) => ({
        type: "turn.start",
        turnId,
        clientTurnId,
        userContent: text,
        ...(options.displayInput ? { displayInput: options.displayInput } : {}),
        userAttachments: attachments.length ? attachments : undefined,
        queued: true,
        ...(options.forwardedBy ? { forwardedBy: options.forwardedBy } : {}),
        ...(options.forwardedTask ? { forwardedTask: options.forwardedTask } : {}),
        ...(options.forwardedContext ? { forwardedContext: options.forwardedContext } : {}),
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
        ts: now,
        seq,
      }));
      this.broadcast(state, (seq) => ({
        type: "conversation",
        conversation: this.metaOf(state),
        activeTurn: this.activeTurnOf(state),
        activeTurns: this.activeTurnsOf(state),
        lastSeq: state.seq,
        epoch: this.epoch,
        seq,
      }));
      return { turnId, queued: true };
    }
    if (runningTurn && !options.background && !options.silent) {
      // 压缩命令不能插话：它会改上下文，必须等当前 Turn 真正结束。
      if (attachments.length === 0 && isCompactCommand(text)) {
        throw new HttpError(409, "COMPACT_BUSY", "正在执行回合，等它结束后再执行 /compact");
      }
      // 只有 Bot 自己正在执行的 Turn 可以插话；@ 委托的影子 Turn 不影响来源会话。
      if (state.activeTurnId !== runningTurn.id) {
        throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
      }
      if (attachments.length > 0) {
        throw new HttpError(
          409,
          "STEER_ATTACHMENTS_UNSUPPORTED",
          "执行中暂不支持附件，请等本轮结束或先发文字",
        );
      }
      const prior = state.steerTurns.get(clientTurnId);
      if (prior) return { turnId: prior, steered: true };
      const message: MessageView = {
        id: "msg-" + randomUUID(),
        role: "user",
        content: text,
        createdAt: Date.now(),
      };
      runningTurn.userMessages = [...(runningTurn.userMessages ?? []), message];
      state.pendingSteer.push(message);
      state.steerTurns.set(clientTurnId, runningTurn.id);
      state.record.updatedAt = new Date().toISOString();
      await this.saveNow(state);
      this.broadcast(state, (seq) => ({
        type: "steer",
        turnId: runningTurn.id,
        message,
        seq,
      }));
      return { turnId: runningTurn.id, steered: true };
    }

    // 没有递归 watch 的平台（以及 watch 启动失败时）在每轮开始前兜底读一次磁盘，
    // 保证外部修改的 SOUL/MEMORY/知识库至少在下一次对话生效。
    if (!this.botContextReloader.hasRecursiveWatch) {
      await this.botContextReloader.reloadAll(botId);
    }
    try {
      await this.reloadWorkspaceInstructions?.(state);
    } catch {
      // 工作区指令文件读取失败不阻断当前回合
    }

    // 走到这里说明本回合马上要真正执行（不是排队/插话）：获取 Bot 级执行权，
    // 与群聊回合串行；回合结束时由 turn-runner 的 finally 释放。
    let executionRelease: (() => void) | null = null;
    if (this.acquireExecutionSlot) {
      executionRelease = await this.acquireExecutionSlot(botId, "private");
    }
    // 后台委派/内部任务不占前台名额：否则「主 Bot + 工作 Bot」就会把并发打满。
    const foreground = !options.forwardedBy && !options.internal && !options.background;
    if (foreground) await this.admitTurn();
    let slotHeld = foreground;
    let turn: TurnView | null = null;
    try {
      this.preemptConsolidation(state);
      // 用户没点“重跑”，而是直接在下一句里纠正/提出长期偏好（如“以后不要展示表格”）。
      // 把这条纠正挂到紧邻的上一轮轨迹上并重新复盘，避免纠正只停留在当前对话里。
      if (
        !resumeEntry &&
        !options.steerTurnId &&
        !options.internal &&
        !options.background &&
        !options.silent &&
        !options.forwardedBy &&
        !options.kind
      ) {
        const previousTurn = state.record.turns[state.record.turns.length - 1];
        if (
          previousTurn &&
          previousTurn.status === "done" &&
          !previousTurn.internal &&
          !previousTurn.queued &&
          !previousTurn.forwardedTo &&
          !previousTurn.forwardedBy &&
          !previousTurn.clientTurnId.startsWith("sched-") &&
          followUpCorrectionOf(text)
        ) {
          const correctedTrace = await this.learning
            .recordCorrection(botId, previousTurn.id, text)
            .catch(() => null);
          if (correctedTrace) {
            void this.enqueueReflect?.(state, correctedTrace).catch(() => undefined);
            void this.applyImplicitVerification(botId, previousTurn.id, text).catch(
              () => undefined,
            );
            this.logger?.({
              event: "web.learning.followup_correction",
              botId,
              turnId: previousTurn.id,
            });
          }
        }
      }
      // 消费上一轮模型顺带写下的语义线索（focus/need）；旧的压缩信号不再有改上下文的权力：
      // 上下文窗口由事件日志投影 + 任务模型 context_fold / 宿主硬安全阀统一管理。
      const plan = mergeContextPlans(state.contextPlan, state.outerContextPlan);
      const planSections = executionPlan.mode === "direct" || !plan ? [] : contextPlanSections(plan);
      const needQuery = executionPlan.mode === "direct" || !plan ? "" : contextNeedQuery(plan);
      state.contextPlan = undefined;
      state.outerContextPlan = undefined;
      // turns 会被裁剪封顶，轮次判断改用单调递增的 contextTurnSeq。
      const turnSeq = (state.record.contextTurnSeq ?? state.record.turns.length) + 1;
      if (executionPlan.mode !== "direct") state.compactedThisTurn = false;

      const now = Date.now();
      let turnId: string;
      if (resumeEntry) {
        turn = resumeEntry.turn;
        turnId = turn.id;
        delete turn.queued;
        if (turn.assistant) turn.assistant.deliveryStatus = "streaming";
        state.queuedTurns.splice(resumeIndex, 1);
      } else {
        turnId = "turn-" + randomUUID();
        turn = {
          id: turnId,
          botId,
          clientTurnId,
          status: "running",
          executionMode: executionPlan.mode,
          forwardedBy: options.forwardedBy,
          ...(options.forwardedTask ? { forwardedTask: options.forwardedTask } : {}),
          ...(options.forwardedContext ? { forwardedContext: options.forwardedContext } : {}),
          internal: options.internal,
          silent: options.silent,
          kind: options.kind,
          taskName: options.taskName,
          ...(options.matterId ? { matterId: options.matterId } : {}),
          ...(options.matterTitle ? { matterTitle: options.matterTitle } : {}),
          ...(options.matterKind ? { matterKind: options.matterKind } : {}),
          ...(options.displayInput ? { displayInput: options.displayInput } : {}),
          ...(options.channel ? { channel: options.channel } : {}),
          ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
          startedAt: now,
          user: {
            id: "msg-" + randomUUID(),
            role: "user",
            content: text,
            attachments: attachments.length ? attachments : undefined,
            createdAt: now,
          },
          assistant: {
            id: "msg-" + randomUUID(),
            role: "assistant",
            content: "",
            thinking: "",
            deliveryStatus: "streaming",
            createdAt: now,
          },
          tools: [],
        };
        state.record.turns.push(turn);
        state.record.contextTurnSeq = turnSeq;
        state.record.clientTurns[clientTurnId] = { turnId, status: "running" };
      }
      state.record.status = "running";
      state.record.updatedAt = new Date().toISOString();
      // 静默 Turn 不占 activeTurnId：否则用户消息会被当成对它的插话，
      // 而这个 Turn 不在对话窗口显示，消息会“消失”。
      if (!options.silent) state.activeTurnId = turnId;
      state.contextActiveTurnId = turnId;
      if (foreground) {
        this.turnAdmission.foregroundTurns.add(turnId);
        slotHeld = false;
      }
      const contextSections =
        (await this.prepareContextTurn?.(state, executionPlan).catch((error) => {
          this.logger?.({
            event: "web.context.prepare_failed",
            botId,
            turnId,
            error: error instanceof Error ? error.message : String(error),
          });
          return [] as string[];
        })) ?? [];
      const baseMessages = state.runtime.snapshotMessages();
      const controller = new AbortController();
      state.activeController = controller;
      if (!resumeEntry) {
        await this.store
          .appendLog(botId, {
            type: "turn.start",
            at: now,
            turnId,
            clientTurnId,
            user: turn.user,
            ...(options.silent ? { silent: true } : {}),
          })
          .catch((error) => {
            this.logger?.({
              event: "web.log.error",
              botId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      await this.saveNow(state);
      if (resumeEntry) {
        this.broadcast(state, (seq) => ({
          type: "conversation",
          conversation: this.metaOf(state),
          activeTurn: this.activeTurnOf(state),
          activeTurns: this.activeTurnsOf(state),
          lastSeq: state.seq,
          epoch: this.epoch,
          seq,
        }));
      } else {
        this.broadcast(state, (seq) => ({
          type: "turn.start",
          turnId,
          clientTurnId,
          userContent: text,
          ...(options.displayInput ? { displayInput: options.displayInput } : {}),
          userAttachments: attachments.length ? attachments : undefined,
          queued: false,
          ...(options.forwardedBy ? { forwardedBy: options.forwardedBy } : {}),
          ...(options.forwardedTask ? { forwardedTask: options.forwardedTask } : {}),
          ...(options.forwardedContext ? { forwardedContext: options.forwardedContext } : {}),
          ...(options.silent ? { silent: true } : {}),
          ...(options.channel ? { channel: options.channel } : {}),
          ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
          ts: now,
          seq,
        }));
      }

      if (executionPlan.mode !== "direct") {
        // 模型点名的 need 强制触发历史检索，作为独立线索传入，避免被长 text 截断。
        const recallQuery = recallQueryOf(baseMessages, text);
        const prefetched = await this.prefetchHistoryFor(
          state,
          text,
          needQuery.length > 0,
          needQuery,
        );
        const lessons = await this.prefetchLessonsFor(state, recallQuery).catch(() => ({
          text: "",
          hits: [] as LearningRecallHit[],
          rules: [] as string[],
          preferences: [] as string[],
        }));
        if (lessons.hits.length > 0) state.recallByTurn.set(turnId, lessons.hits);
        if (lessons.rules.length > 0) state.rulesByTurn.set(turnId, lessons.rules);
        if (lessons.preferences.length > 0) state.preferencesByTurn.set(turnId, lessons.preferences);
        // 换模型/内容拦截/异常中止后用户只说“继续”时，从上一轮记录恢复脱敏任务目标与最近步骤，
        // 避免模型靠猜或重新从第一步开始。
        const resumeNote = resumeContextFor(state.record.turns, text);
        if (resumeNote) {
          this.logger?.({
            event: "web.turn.resume_context",
            botId,
            turnId,
            chars: resumeNote.length,
          });
        }
        const missingNote = executionPlan.missingCapabilities?.length
          ? `【能力提示】当前 Bot 没有直接完成以下任务所需的工具：${executionPlan.missingCapabilities.join("、")}。如有其他 Bot 可做，请用 bot_delegate 转交；否则直接说明缺少的能力，不要假装已完成。`
          : "";
        const extra = [
          ...prefetched,
          ...(lessons.text ? [lessons.text] : []),
          ...planSections,
          ...(resumeNote ? [resumeNote] : []),
          ...contextSections,
          ...(missingNote ? [missingNote] : []),
        ];
        this.refreshRuntimeContext(state, recallQuery || text, extra);
      }
      if (executionRelease) {
        this.registerTurnExecutionSlot?.(turnId, executionRelease);
        executionRelease = null;
      }
      state.activeRun = this.runTurn(
        state,
        turn,
        text + attachmentManifest(attachments) + attachmentContent.text,
        baseMessages,
        controller,
        attachmentContent.images,
        executionPlan,
        attachmentContent.videos,
      );
      this.broadcastHost({
        type: "bot.changed",
        id: botId,
        action: "turn.started",
      });
      return { turnId };
    } catch (error) {
      // 名额已拿到但 Turn 没跑起来：必须归还，否则队列会永久卡住。
      executionRelease?.();
      executionRelease = null;
      if (slotHeld) this.releaseForegroundSlot();
      if (turn) {
        turn.status = "failed";
        turn.endedAt = Date.now();
        turn.errorCode = "START_FAILED";
        state.recallByTurn.delete(turn.id);
        state.preferencesByTurn.delete(turn.id);
        if (turn.assistant) turn.assistant.deliveryStatus = "failed";
        state.record.clientTurns[turn.clientTurnId] = {
          turnId: turn.id,
          status: "failed",
          retryable: true,
        };
        if (state.activeTurnId === turn.id) state.activeTurnId = null;
        if (state.record.status === "running") state.record.status = "idle";
        this.releaseTurnSlot(turn.id);
        // runTurn 还没开始才在这里换 runtime；已经跑起来的由 runTurn 结束时用那份实例的消息换。
        if (!state.activeRun) this.flushPendingRuntime(state);
      }
      throw error;
    }
  },
};

export type TurnStart = {
  [K in keyof typeof turnStart]: (
    ...args: Parameters<(typeof turnStart)[K]>
  ) => ReturnType<(typeof turnStart)[K]>;
};
