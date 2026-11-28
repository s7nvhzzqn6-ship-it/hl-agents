import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DeepSeekProvider } from "@hl/ai";
import type { Message, Provider } from "@hl/ai";
import type { AgentRuntime, RunEvent, Tool, ToolResult } from "@hl/agent-core";
import { createHarness, McpManager } from "@hl/harness";
import type { AppConfig, CompatConfig } from "@hl/harness";
import type {
  AttachmentView,
  BotDetail,
  BotSettingsView,
  BotSummary,
  CompatView,
  ConversationMeta,
  ConversationSnapshot,
  FactProposalStatus,
  FactProposalView,
  HostEvent,
  InboxEntryView,
  InboxView,
  Material,
  MemoryScope,
  ServerEvent,
  SettingsView,
  SpecialistCreatePreview,
  SpecialistDetailView,
  SpecialistDraftInput,
  SpecialistProfile,
  SpecialistView,
  StartTurnResult,
  TaskBrief,
  TaskStatus,
  TaskView,
  ToolGrant,
  TurnView,
  VaultItemView,
  WebMeta,
} from "@hl/protocol";
import { messagesChars, planCompaction, summarizeHistory } from "./compact.ts";
import { SessionStateStore, formatSessionState, type SessionState } from "./session-state.ts";
import {
  FactStore,
  applyFactProjection,
  formatFactsForPrompt,
  stripFactProjection,
  type FactRecord,
} from "./facts.ts";
import { extractFactProposals, hasRememberCue } from "./fact-extractor.ts";
import { EpisodeStore } from "./episodes.ts";
import { createHistorySearchTool } from "./history-tool.ts";
import { ConsolidationStore, type ConsolidationItem } from "./consolidation.ts";
import { CHECKPOINT_RATIOS, updateSessionState } from "./session-writer.ts";
import { BotRegistry, DEFAULT_BOT_ID, type BotDefinition } from "./bots.ts";
import { MemoryStore } from "./memory.ts";
import {
  BotSettingsStore,
  normalizeModel,
  normalizeModelEntries,
  normalizeName,
  resolveWorkspace,
  SettingsStore,
  type BotSettings,
  type GlobalSettings,
} from "./settings.ts";
import type { ModelEntry } from "./settings.ts";
import { ConversationStore, InboxStore, type ConversationRecord } from "./store.ts";
import {
  TaskError,
  TaskStore,
  taskView,
  type TaskBriefInput,
  type TaskRecord,
  type TaskResultInput,
} from "./tasks.ts";
import { filterFactsByScope, keyInScope, mergeSharedFacts } from "./memory-scope.ts";
import { FactProposalStore, type FactProposalRecord } from "./fact-proposals.ts";
import { PrivateNotesStore } from "./notes.ts";
import { CredentialVault, hostAllowed } from "./vault.ts";
import { SecretDetectedError } from "./secrets.ts";

const MAX_RING = 2000;
const MAX_INPUT = 32_000;
const MAX_ATTACHMENTS = 8;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** 只接受 host 自己写入的上传路径，避免客户端指向任意 workspace 文件 */
const UPLOAD_PATH = /^\.hl\/uploads\/\d{4}-\d{2}-\d{2}\/att-[A-Za-z0-9-]+(?:\.[A-Za-z0-9]{1,10})?$/;
const MAX_CLIENT_TURN_ID = 120;
/** 全局并发 Turn 上限；超出直接 429，不排队 */
const MAX_RUNNING_TURNS = 2;
const SPECIALIST_DOMAIN = /^[a-z][a-z0-9._-]{0,63}$/;
const SPECIALIST_SCOPE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SPECIALIST_PROPOSAL_TTL_MS = 10 * 60 * 1000;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable?: boolean;
  readonly retryAfter?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable?: boolean,
    retryAfter?: number,
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}

interface ManagerOptions {
  config: AppConfig;
  provider: Provider;
  allowBash: boolean;
  store: ConversationStore;
  settings: SettingsStore;
  registry: BotRegistry;
  memory: MemoryStore;
  inbox: InboxStore;
  sessionState: SessionStateStore;
  facts: FactStore;
  episodes: EpisodeStore;
  consolidation: ConsolidationStore;
  tasks: TaskStore;
  factProposals: FactProposalStore;
  vault: CredentialVault;
  /** 兼容/高级入口开关；缺省读取 config.compat，全部关闭 */
  compat?: CompatConfig;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
}

interface ConversationState {
  record: ConversationRecord;
  kind: "main" | "sub";
  specialist?: SpecialistProfile;
  profile: BotSettings;
  botSettings: BotSettingsStore;
  runtime: AgentRuntime;
  activeController: AbortController | null;
  activeTurnId: string | null;
  activeRun: Promise<void> | null;
  seq: number;
  ring: ServerEvent[];
  subscribers: Set<(event: ServerEvent) => void>;
  saveTimer: NodeJS.Timeout | null;
  saveChain: Promise<void>;
  sessionState: SessionState | null;
  facts: FactRecord[];
  consolidationTimer: NodeJS.Timeout | null;
  consolidation: Promise<void> | null;
  consolidationController: AbortController | null;
  consolidationPending: boolean;
}

export class BotManager {
  private readonly config: AppConfig;
  private readonly provider: Provider;
  private readonly compat: { mentions: boolean; multiMain: boolean };
  private readonly allowBash: boolean;
  private readonly store: ConversationStore;
  private readonly settings: SettingsStore;
  private readonly registry: BotRegistry;
  private readonly memory: MemoryStore;
  private readonly inbox: InboxStore;
  private readonly sessionState: SessionStateStore;
  private readonly facts: FactStore;
  private readonly episodes: EpisodeStore;
  private readonly consolidation: ConsolidationStore;
  private readonly tasks: TaskStore;
  private readonly factProposals: FactProposalStore;
  private readonly vault: CredentialVault;
  private readonly notes: PrivateNotesStore;
  private readonly mcp: McpManager;
  private readonly epoch: string;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly states = new Map<string, ConversationState>();
  private metaHarness: ReturnType<typeof createHarness>;
  private readonly hostSubscribers = new Set<(event: HostEvent) => void>();
  /** 每 Bot 未读 Inbox 计数缓存（botSummaries 同步返回） */
  private readonly inboxUnread = new Map<string, number>();
  /** SOUL/MEMORY 内容缓存（runtime 创建时注入 system prompt） */
  private readonly soulCache = new Map<string, string>();
  private readonly memoryCache = new Map<string, string>();
  /** 进行中的 @ 转发：目标 turnId → 发起方（turn 完成后回填发起方对话） */
  private readonly pendingForwards = new Map<
    string,
    { fromBotId: string; fromTurnId: string }
  >();
  /** 工具发起的 Bot 间委派边（防 A→B→A 死锁） */
  private readonly activeDelegations = new Set<string>();
  /** 专助手建档预览：token → 草稿，确认后才会落盘 */
  private readonly specialistProposals = new Map<
    string,
    {
      name: string;
      specialist: SpecialistProfile;
      rationale: string;
      expiresAt: number;
    }
  >();
  /** 专助手 Bot → 当前任务 id；一个 Bot 同时只跑一个 Turn，task_report 只认这一条 */
  private readonly botTasks = new Map<string, string>();
  /** 正在执行的对话 Turn：botId → turn.id（runtime 的 tool ctx.turnId 是它自己的 id） */
  private readonly currentTurnIds = new Map<string, string>();
  /** 当前任务 Turn 的访问边界：事实注入与历史检索按此过滤 */
  private readonly botTaskAccess = new Map<
    string,
    { taskId: string; memoryScope: MemoryScope }
  >();
  private readonly maxContextChars: number;
  private readonly compactAt: number;
  private readonly keepChars: number;
  /** 全局模型条目（多供应商）；各 Bot 按名字选用 */
  private models: ModelEntry[];
  private model: string;
  /** 通用默认值（新 Bot 继承） */
  private defaults: { maxSteps: number; maxToolCalls: number; workspace: string; hostName: string };
  private readonly providerCache = new Map<string, Provider>();

  constructor(options: ManagerOptions) {
    this.config = options.config;
    const compat = options.compat ?? options.config.compat ?? {};
    this.compat = {
      mentions: compat.mentions === true,
      multiMain: compat.multiMain === true,
    };
    this.provider = options.provider;
    this.allowBash = options.allowBash;
    this.store = options.store;
    this.settings = options.settings;
    this.registry = options.registry;
    this.memory = options.memory;
    this.inbox = options.inbox;
    this.sessionState = options.sessionState;
    this.facts = options.facts;
    this.episodes = options.episodes;
    this.consolidation = options.consolidation;
    this.tasks = options.tasks;
    this.factProposals = options.factProposals;
    this.vault = options.vault;
    this.notes = new PrivateNotesStore(this.registry.root);
    this.mcp = new McpManager(this.config.mcp?.servers ?? [], { logger: this.logger });
    this.epoch = options.epoch;
    this.logger = options.logger;
    this.models = [
      {
        name: options.config.model,
        provider: "deepseek",
        model: options.config.model,
        baseUrl: options.config.baseUrl,
      },
    ];
    this.model = options.config.model;
    this.defaults = {
      maxSteps: options.config.maxSteps,
      maxToolCalls: options.config.maxToolCalls,
      workspace: options.config.workspace,
      hostName: "hl",
    };
    this.maxContextChars = options.config.maxContextChars ?? 200_000;
    this.compactAt = Math.floor(this.maxContextChars * 0.7);
    this.keepChars = Math.floor(this.maxContextChars * 0.35);
    this.metaHarness = this.buildMetaHarness();
  }

  async init(): Promise<void> {
    const saved = await this.settings.load({
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      maxSteps: this.config.maxSteps,
      maxToolCalls: this.config.maxToolCalls,
      workspace: this.config.workspace,
    });
    this.models = saved.models;
    this.model = saved.model;
    this.defaults = {
      maxSteps: saved.defaultMaxSteps,
      maxToolCalls: saved.defaultMaxToolCalls,
      workspace: saved.defaultWorkspace,
      hostName: saved.hostName,
    };
    this.metaHarness = this.buildMetaHarness();
    await this.mcp.init();
    const bots = await this.registry.list();
    for (const bot of bots) {
      await this.ensureState(bot.id);
    }
    await this.reconcileTasks();
    await this.migrateLegacyShadowTurns();
    for (const state of this.states.values()) {
      this.scheduleConsolidation(state);
    }
    await this.recomputeUnread();
  }

  /** 重启后没有活动 Turn 的 running 任务一律中断，避免永久挂起 */
  private async reconcileTasks(): Promise<void> {
    for (const record of await this.tasks.listOpen()) {
      if (record.status !== "running") continue;
      await this.tasks.interrupt(record.brief.taskId, "HOST_RESTART").catch((error) => {
        this.logger?.({
          event: "web.task.reconcile.error",
          taskId: record.brief.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  /** Phase 5：历史影子 Turn → TaskRecord；无法映射的标记只读，原文保留 */
  private async migrateLegacyShadowTurns(): Promise<void> {
    let migrated = 0;
    let blocked = 0;
    for (const state of this.states.values()) {
      let changed = false;
      for (const turn of state.record.turns) {
        if (turn.taskId || (turn.taskIds && turn.taskIds.length > 0) || turn.legacy) continue;
        const targetId = turn.forwardedTo ?? turn.forwardedBy;
        if (!targetId) continue;
        const reason = await this.importShadowTurn(turn, targetId);
        if (reason) {
          turn.legacy = reason;
          blocked += 1;
        } else {
          migrated += 1;
        }
        changed = true;
      }
      if (changed) await this.store.save(state.record);
    }
    if (migrated + blocked > 0) {
      this.logger?.({ event: "web.legacy.migrate", migrated, blocked });
    }
  }

  private async importShadowTurn(turn: TurnView, targetId: string): Promise<string | null> {
    const target = await this.registry.get(targetId).catch(() => null);
    if (!target) return "影子 Turn 的目标 Bot 已不存在，保留只读";
    const goal = turn.user.content.replace(/\s+/g, " ").trim().slice(0, 2_000);
    if (!goal) return "影子 Turn 没有文本内容，保留只读";
    const taskId = "legacy-" + createHash("sha1").update(turn.id).digest("hex").slice(0, 16);
    const existing = await this.tasks.get(taskId).catch(() => null);
    if (existing) {
      turn.taskIds = [taskId];
      return null;
    }
    const startedAt = new Date(turn.startedAt).toISOString();
    const endedAt = new Date(turn.endedAt ?? turn.startedAt).toISOString();
    const succeeded = turn.status === "done";
    const summary = (
      turn.assistant?.content?.trim() ||
      (succeeded ? "（历史记录无回复正文）" : "（历史记录执行未完成）")
    ).slice(0, 4_000);
    try {
      await this.tasks.importLegacy({
        taskId,
        assigneeId: target.id,
        domain: target.specialist?.domain ?? "general",
        goal,
        acceptance: ["历史影子 Turn 已迁移为任务记录，原文保留在会话记录中"],
        memoryScope: target.specialist?.memoryScope ?? {
          readKeys: [],
          writeKeys: [],
          privateNotes: false,
        },
        status: succeeded ? "succeeded" : "failed",
        summary,
        caveats: ["由历史 @/委派影子 Turn 迁移；未经过专助手 TaskResult 校验"],
        turnId: turn.id,
        startedAt,
        endedAt,
        createdAt: startedAt,
      });
      turn.taskIds = [taskId];
      return null;
    } catch (error) {
      if (error instanceof SecretDetectedError) {
        return "影子 Turn 内容疑似包含凭证，保留只读";
      }
      const message = error instanceof Error ? error.message : String(error);
      return ("影子 Turn 无法映射: " + message).slice(0, 300);
    }
  }

  private async recomputeUnread(): Promise<void> {
    const view = await this.inboxView();
    this.inboxUnread.clear();
    for (const [botId, count] of Object.entries(view.unread)) {
      this.inboxUnread.set(botId, count);
    }
  }

  private modelEntry(name: string): ModelEntry {
    return (
      this.models.find((entry) => entry.name === name) ??
      this.models[0] ?? {
        name: this.config.model,
        provider: "deepseek" as const,
        model: this.config.model,
        baseUrl: this.config.baseUrl,
      }
    );
  }

  private providerFor(entry: ModelEntry): Provider {
    // 使用默认接口地址且未单独配置密钥的条目，沿用启动时注入的 provider
    // （保留调用方自定义实现与全局鉴权配置；模型由请求参数决定）
    if (entry.baseUrl === this.config.baseUrl && !entry.apiKey) {
      return this.provider;
    }
    const key = JSON.stringify(entry);
    const cached = this.providerCache.get(key);
    if (cached) return cached;
    const provider = new DeepSeekProvider({
      apiKey: entry.apiKey ?? this.config.apiKey,
      baseUrl: entry.baseUrl,
      model: entry.model,
      temperature: this.config.temperature,
      maxTokens: this.config.maxOutputTokens,
      timeoutMs: this.config.timeoutMs,
    });
    this.providerCache.set(key, provider);
    return provider;
  }

  private buildMetaHarness(): ReturnType<typeof createHarness> {
    const entry = this.modelEntry(this.model);
    return createHarness({
      config: { ...this.config, model: entry.model },
      provider: this.providerFor(entry),
      allowBash: this.allowBash,
      surface: "web",
      logger: this.logger,
    });
  }

  /** 模型条目变更后重建所有 Bot 的 runtime（保留消息与摘要） */
  private rebuildAllRuntimes(): void {
    this.providerCache.clear();
    this.metaHarness = this.buildMetaHarness();
    for (const state of this.states.values()) {
      const messages = state.record.messages;
      const summary = state.record.summary;
      state.runtime = this.createRuntime(
        state.record.botId,
        state.kind,
        state.profile.workspace,
        state.profile.model,
        state.profile.maxSteps,
        state.profile.maxToolCalls,
        state.profile.enabledTools,
      );
      state.runtime.restoreMessages(messages);
      state.runtime.setContextSummary(summary);
      state.runtime.setSessionState(
        state.sessionState ? formatSessionState(state.sessionState) : undefined,
      );
      state.runtime.setPersistentFacts(this.factsPromptFor(state));
    }
  }

  private createRuntime(
    botId: string,
    kind: "main" | "sub",
    workspace: string,
    model: string,
    maxSteps: number,
    maxToolCalls: number,
    enabledTools?: string[],
  ): AgentRuntime {
    const entry = this.modelEntry(model);
    const harness = createHarness({
      config: { ...this.config, model: entry.model, workspace, maxSteps, maxToolCalls },
      provider: this.providerFor(entry),
      allowBash: this.allowBash,
      surface: "web",
      logger: this.logger
        ? (event) => this.logger?.({ ...event, botId })
        : undefined,
      persona: this.soulCache.get(botId),
      memory: this.memoryPrompt(botId),
      rolePrompt: this.rolePromptFor(botId, kind),
      vaultResolver: async (binding, context) =>
        await this.resolveVaultForBot(botId, binding, context),
      extraTools: [
        ...this.collaborationToolsFor(botId, kind),
        ...this.mcp.toolsFor((binding, context) =>
          this.resolveVaultForBot(botId, binding, context),
        ),
      ],
      enabledTools,
      historySearch: true,
    });
    harness.runtime.setModel(entry.model);
    return harness.runtime;
  }

  /** 人格与记忆随 Turn 前的 runtime 创建即时加载；配置 SOUL 后重建 runtime */
  private async loadIdentity(botId: string): Promise<void> {
    const definition = (await this.registry.get(botId)) ?? { name: "hl", id: botId };
    const soul = await this.registry.readSoul(botId, definition);
    this.soulCache.set(botId, soul);
  }

  /** 工具执行边界：校验 Bot/任务权限后解密，明文只交给子进程 */
  private async resolveVaultForBot(
    botId: string,
    binding: { ref: string; env?: string; header?: string },
    context: { purpose: "bash" | "http" | "browser" | "mcp"; target: string },
  ): Promise<{ ok: true; value: string } | { ok: false; code: string; message: string }> {
    const ref = binding.ref;
    const item = await this.vault.get(ref);
    if (!item) {
      return { ok: false, code: "VAULT_NOT_FOUND", message: "credential not found" };
    }
    if (item.ownerBotId && item.ownerBotId !== botId) {
      return {
        ok: false,
        code: "VAULT_FORBIDDEN",
        message: "credential is owned by another bot",
      };
    }
    const access = this.botTaskAccess.get(botId);
    const state = this.states.get(botId);
    if (state?.kind === "sub") {
      if (!access) {
        return {
          ok: false,
          code: "VAULT_FORBIDDEN",
          message: "credential use requires an active task",
        };
      }
      const task = await this.tasks.get(access.taskId);
      const granted =
        task?.brief.materials.some(
          (material) => material.ref === item.ref || material.ref === item.id,
        ) ?? false;
      if (!granted) {
        return {
          ok: false,
          code: "VAULT_NOT_GRANTED",
          message: "credential is not part of the current task materials",
        };
      }
    }
    // 目标域 allowlist：http/browser 按 URL host 校验；bash/mcp 拿不到可信目标，一律拒绝
    let targetHost: string | undefined;
    if (item.allowedHosts?.length) {
      if (context.purpose === "http" || context.purpose === "browser") {
        try {
          targetHost = new URL(context.target).hostname;
        } catch {
          targetHost = undefined;
        }
        if (!targetHost || !hostAllowed(targetHost, item.allowedHosts)) {
          return {
            ok: false,
            code: "VAULT_HOST_FORBIDDEN",
            message:
              "credential is restricted to " +
              item.allowedHosts.join(", ") +
              " and cannot be used against " +
              (targetHost ?? context.target),
          };
        }
      } else {
        return {
          ok: false,
          code: "VAULT_HOST_FORBIDDEN",
          message:
            "credential is restricted to " +
            item.allowedHosts.join(", ") +
            " and cannot be used via " +
            context.purpose +
            " (no verifiable target host)",
        };
      }
    }
    const value = await this.vault.resolve(item.ref);
    if (!value) {
      return { ok: false, code: "VAULT_DECRYPT_FAILED", message: "credential could not be read" };
    }
    this.logger?.({
      event: "web.vault.use",
      botId,
      ref: item.ref,
      purpose: context.purpose,
      ...(targetHost ? { host: targetHost } : {}),
      ...(binding.env ? { env: binding.env } : {}),
      ...(binding.header ? { header: binding.header } : {}),
      ...(access ? { taskId: access.taskId } : {}),
    });
    return { ok: true, value };
  }

  /** 当前 Turn 可见的事实：任务期间按 memoryScope 过滤，主助手看全部 */
  private factsPromptFor(state: ConversationState): string {
    if (state.kind === "sub") {
      const access = this.botTaskAccess.get(state.record.botId);
      if (!access) return "";
      const own = filterFactsByScope(state.facts, access.memoryScope);
      const sharedState = this.states.get(DEFAULT_BOT_ID);
      const shared = sharedState
        ? filterFactsByScope(sharedState.facts, access.memoryScope)
        : [];
      return formatFactsForPrompt(mergeSharedFacts(own, shared));
    }
    return formatFactsForPrompt(state.facts);
  }

  private memoryPrompt(botId: string): { content: string; path: string } {
    // 自动同步块只给人看；助手拿结构化事实注入，避免同一信息出现新旧两份
    return {
      content: stripFactProjection(this.memoryCache.get(botId) ?? ""),
      path: this.registry.memoryDir(botId) + "/MEMORY.md",
    };
  }

  /** Turn 结束：Bot 可能改了记忆文件 → 刷新缓存 + git commit（一次 Turn 一个 commit） */
  private async afterTurnMemory(state: ConversationState, turn: TurnView): Promise<void> {
    const botId = state.record.botId;
    await this.memory
      .commit(
        botId,
        "turn: " +
          (turn.user.content.split("\n")[0].trim() ||
            turn.user.attachments?.[0]?.name ||
            "附件").slice(0, 120),
      )
      .catch(() => undefined);
    this.memoryCache.set(botId, await this.registry.readMemory(botId));
  }

  /** 在线只落队列：回合事件 +（用户明确记住时）事实提取请求 */
  private async enqueueConsolidation(state: ConversationState, turn: TurnView): Promise<void> {
    if (turn.forwardedTo) return;
    // 专助手任务 Turn 的原文不进入用户记忆提取；共享事实只能走 TaskResult.factsToRemember
    if (turn.internal) return;
    const text = turn.user.content?.trim();
    if (!text) return;
    const botId = state.record.botId;
    const occurredAt = new Date(turn.user.createdAt).toISOString();
    try {
      await this.consolidation.enqueue(botId, {
        type: "turn",
        payload: {
          userContent: text,
          userMessageId: turn.user.id,
          occurredAt,
          topic: state.sessionState?.currentTopic ?? "",
        },
      });
      if (hasRememberCue(text)) {
        await this.consolidation.enqueue(botId, {
          type: "remember",
          payload: { userText: text, userMessageId: turn.user.id, observedAt: occurredAt },
        });
      }
    } catch (error) {
      this.logger?.({
        event: "web.consolidation.enqueue_error",
        botId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 空闲时触发整合；有回合在跑时留到下一次 */
  private scheduleConsolidation(state: ConversationState): void {
    if (state.consolidation) {
      state.consolidationPending = true;
      return;
    }
    if (state.consolidationTimer) return;
    state.consolidationTimer = setTimeout(() => {
      state.consolidationTimer = null;
      void this.consolidate(state.record.botId);
    }, 250);
    state.consolidationTimer.unref?.();
  }

  /** 新回合开始：让出资源给主对话，未处理条目留给下次空闲 */
  private preemptConsolidation(state: ConversationState): void {
    state.consolidationController?.abort();
    if (state.consolidationTimer) {
      clearTimeout(state.consolidationTimer);
      state.consolidationTimer = null;
    }
  }

  /**
   * 离线整合：提升事实、落情景事件、按同键撤销。
   * 只处理已完成回合；处理完的条目出队，失败条目丢弃并记录，避免毒条目循环。
   */
  private async consolidate(botId: string): Promise<void> {
    const state = this.states.get(botId);
    if (!state || state.consolidation) return;
    if (state.record.turns.some((turn) => turn.status === "running")) {
      this.scheduleConsolidation(state);
      return;
    }
    const items = await this.consolidation.list(botId);
    if (items.length === 0) return;

    const controller = new AbortController();
    state.consolidationController = controller;
    const task = (async () => {
      const done: string[] = [];
      let factsChanged = false;
      for (const item of items) {
        if (controller.signal.aborted) break;
        try {
          if (item.type === "remember") {
            factsChanged =
              (await this.applyRememberItem(state, item, controller.signal)) || factsChanged;
          } else {
            await this.applyTurnItem(state, item);
          }
          done.push(item.id);
        } catch (error) {
          if (controller.signal.aborted) break;
          this.logger?.({
            event: "web.consolidation.item_error",
            botId,
            itemId: item.id,
            error: error instanceof Error ? error.message : String(error),
          });
          done.push(item.id);
        }
      }
      if (done.length) await this.consolidation.remove(botId, done);
      if (factsChanged) {
        state.facts = await this.facts.active(botId);
        state.runtime.setPersistentFacts(this.factsPromptFor(state));
        await this.syncMemoryProjection(state);
      }
      this.logger?.({ event: "web.consolidation.done", botId, processed: done.length });
    })()
      .catch((error) => {
        this.logger?.({
          event: "web.consolidation.error",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        state.consolidation = null;
        state.consolidationController = null;
        if (state.consolidationPending) {
          state.consolidationPending = false;
          this.scheduleConsolidation(state);
        }
      });
    state.consolidation = task;
    await task;
  }

  private async applyTurnItem(state: ConversationState, item: ConsolidationItem): Promise<void> {
    if (state.kind === "sub") return;
    const payload = item.payload as {
      userContent?: unknown;
      userMessageId?: unknown;
      occurredAt?: unknown;
      topic?: unknown;
    };
    if (typeof payload.userContent !== "string" || !payload.userContent.trim()) return;
    if (typeof payload.userMessageId !== "string" || typeof payload.occurredAt !== "string") {
      return;
    }
    await this.episodes.append(state.record.botId, {
      topic: typeof payload.topic === "string" ? payload.topic : "",
      body: payload.userContent,
      occurredAt: payload.occurredAt,
      evidenceIds: [payload.userMessageId],
    });
  }

  private async applyRememberItem(
    state: ConversationState,
    item: ConsolidationItem,
    signal: AbortSignal,
  ): Promise<boolean> {
    const payload = item.payload as {
      userText?: unknown;
      userMessageId?: unknown;
      observedAt?: unknown;
    };
    if (typeof payload.userText !== "string" || !payload.userText.trim()) return false;
    if (typeof payload.userMessageId !== "string") return false;
    if (typeof payload.observedAt !== "string") return false;

    const entry = this.modelEntry(state.profile.model);
    const active = await this.facts.active(state.record.botId);
    const proposals = await extractFactProposals(
      this.providerFor(entry),
      entry.model,
      { userText: payload.userText, activeFacts: active },
      signal,
    );
    let changed = false;
    const writeKeys =
      state.kind === "sub" ? state.specialist?.memoryScope.writeKeys ?? [] : null;
    for (const proposal of proposals) {
      if (writeKeys && !keyInScope(proposal.key, writeKeys)) {
        this.logger?.({
          event: "web.fact.scope_dropped",
          botId: state.record.botId,
          key: proposal.key,
        });
        continue;
      }
      const result = await this.facts.record(state.record.botId, {
        ...proposal,
        source: "user_explicit",
        evidenceIds: [payload.userMessageId],
        observedAt: payload.observedAt,
      });
      if (!result.created) continue;
      changed = true;
      this.logger?.({
        event: "web.fact.promoted",
        botId: state.record.botId,
        key: result.fact.key,
        superseded: result.superseded.length,
      });
    }
    return changed;
  }

  /** 把生效事实投影到 MEMORY.md 的宿主块；块外的手写笔记原样保留 */
  private async syncMemoryProjection(state: ConversationState): Promise<void> {
    const botId = state.record.botId;
    const current = await this.registry.readMemory(botId);
    const next = applyFactProjection(current, state.facts);
    if (next === current) return;
    await this.registry.writeMemory(botId, next);
    this.memoryCache.set(botId, next);
  }

  private rolePromptFor(botId: string, kind: "main" | "sub"): string | undefined {
    if (kind === "sub") {
      return [
        "## 专助手职责",
        "- 你只执行主助手通过 TaskBrief 派发的一件任务；不直接联系用户，不联络其他专助手。",
        "- 按 goal 与 acceptance 完成；缺材料、越权或需要用户决定时停止猜测，用 task_report 报 needs_user。",
        "- 完成后必须调用 task_report；summary、deliverables、caveats 要完整，保留意见不得省略。",
        "- 不要回复用户，也不要把结果发给其他 Bot；你的输出只作为任务结果回到主助手。",
      ].join("\n");
    }
    if (botId !== DEFAULT_BOT_ID) return undefined;
    return [
      "## 主助手职责",
      "- 用户只面对你。能一句话答清的短问直接回答，不为了用工具而派活。",
      "- 需要领域工作、外部操作或材料时，先调用 task_specialists 查看专助手，再用 task_assign 下发完整简报。",
      "- 一件任务只交给一名专助手；分配前确认 domain 与 assigneeId 来自档案，不按聊天先后选人。",
      "- 同一目标已有开放任务时，task_assign 会返回原任务；不要重复派发或另起一名专助手。",
      "- 收到 needs_user 结果后，把 userDecisionsNeeded 原样问用户；用户答复后用 task_resume 续跑同一 taskId。",
      "- 用户补充材料时：未结案用 task_followup；已结案后的追问用 task_assign 并传 followUpOf；明确换领域用 task_switch。",
      "- 收到 TaskResult 后向用户转告 summary、deliverables、caveats、userDecisionsNeeded；保留意见与待决项不得删改。",
      "- 专助手 failed 或 needs_user 时，说明已完成部分、缺什么、请用户决定什么；不自动换人重跑。",
      "- 没有任何 active 专助手覆盖该领域时，明确告诉用户缺少哪一类能力并说明原因；不要硬塞给别的领域，也不要静默失败。",
      "- 只有现有专助手都不覆盖、且预计会反复出现的新领域才考虑建档：先 specialist_propose 得到预览，把预览与影响告诉用户，用户明确同意后才 specialist_create。",
      "- 一次性琐事、临时查询和短问禁止新建专助手；同一 domain 已存在专助手时直接复用，不重复建档。",
    ].join("\n");
  }

  private collaborationToolsFor(botId: string, kind: "main" | "sub"): Tool[] {
    if (kind === "sub") {
      return [
        createHistorySearchTool(botId, this.store, this.episodes, () => {
          const access = this.botTaskAccess.get(botId);
          return access
            ? { taskId: access.taskId, memoryScope: access.memoryScope }
            : undefined;
        }),
        ...this.buildSpecialistTaskTools(botId),
        ...this.buildNoteTools(botId),
      ];
    }
    const tools = this.buildBotTools(botId);
    if (botId === DEFAULT_BOT_ID) {
      tools.push(...this.buildAdminTools(), ...this.buildCoordinatorTools());
    }
    return tools;
  }

  private async specialistDirectory(): Promise<
    Array<{ id: string; name: string; domain: string; capabilities: string[] }>
  > {
    const bots = await this.registry.list();
    return bots
      .filter((bot) => bot.kind === "sub" && bot.status === "active" && bot.specialist)
      .map((bot) => ({
        id: bot.id,
        name: bot.name,
        domain: bot.specialist!.domain,
        capabilities: bot.specialist!.capabilities,
      }));
  }

  private async findSpecialist(raw: string): Promise<BotDefinition | null> {
    const token = raw.replace(/^@/, "").trim().toLowerCase();
    if (!token) return null;
    for (const bot of await this.registry.list()) {
      if (bot.kind !== "sub" || bot.status !== "active" || !bot.specialist) continue;
      if (
        bot.id.toLowerCase() === token ||
        bot.name.toLowerCase() === token ||
        bot.alias?.toLowerCase() === token
      ) {
        return bot;
      }
    }
    return null;
  }

  private static specialistTextList(
    value: unknown,
    label: string,
    minItems: number,
    maxItems: number,
    maxLength: number,
  ): string[] {
    if (value !== undefined && !Array.isArray(value)) {
      throw new HttpError(422, "INVALID_INPUT", label + " must be an array");
    }
    const out: string[] = [];
    for (const raw of (value as unknown[] | undefined) ?? []) {
      if (typeof raw !== "string" || !raw.trim()) {
        throw new HttpError(422, "INVALID_INPUT", label + " must contain non-empty strings");
      }
      const item = raw.trim().slice(0, maxLength);
      if (!out.includes(item)) out.push(item);
      if (out.length >= maxItems) break;
    }
    if (out.length < minItems) {
      throw new HttpError(
        422,
        "INVALID_INPUT",
        label + " must contain at least " + minItems + " item(s)",
      );
    }
    return out;
  }

  private static specialistScopeKeys(value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      throw new HttpError(422, "INVALID_INPUT", "memoryScope keys must be an array");
    }
    const out: string[] = [];
    for (const raw of value) {
      if (typeof raw !== "string") continue;
      const key = raw.trim();
      if (!SPECIALIST_SCOPE_KEY.test(key) || key.length > 128 || out.includes(key)) continue;
      out.push(key);
      if (out.length >= 100) break;
    }
    return out;
  }

  /** 校验建档草稿：domain、capabilities、memoryScope 必填，通信边界恒为禁止 */
  private normalizeSpecialistDraft(raw: unknown): SpecialistProfile & { name: string } {
    const input = (raw && typeof raw === "object" ? raw : {}) as Partial<SpecialistDraftInput>;
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 40) {
      throw new HttpError(422, "INVALID_INPUT", "specialist name must be 1..40 characters");
    }
    const domain = typeof input.domain === "string" ? input.domain.trim().toLowerCase() : "";
    if (!SPECIALIST_DOMAIN.test(domain)) {
      throw new HttpError(
        422,
        "INVALID_INPUT",
        "domain must be 1..64 lowercase letters, digits, dot, dash or underscore",
      );
    }
    const capabilities = BotManager.specialistTextList(
      input.capabilities,
      "capabilities",
      1,
      50,
      100,
    );
    const tools: ToolGrant[] = [];
    if (input.tools !== undefined && !Array.isArray(input.tools)) {
      throw new HttpError(422, "INVALID_INPUT", "tools must be an array");
    }
    for (const rawGrant of input.tools ?? []) {
      const grant = (rawGrant && typeof rawGrant === "object" ? rawGrant : {}) as Partial<ToolGrant>;
      const toolName = typeof grant.name === "string" ? grant.name.trim() : "";
      if (!toolName) {
        throw new HttpError(422, "INVALID_INPUT", "tools[].name is required");
      }
      if (tools.some((item) => item.name === toolName)) continue;
      const sideEffects =
        grant.sideEffects === "none" ||
        grant.sideEffects === "read" ||
        grant.sideEffects === "write" ||
        grant.sideEffects === "external"
          ? grant.sideEffects
          : "read";
      tools.push({
        name: toolName.slice(0, 64),
        purpose:
          typeof grant.purpose === "string" ? grant.purpose.trim().slice(0, 300) : "",
        sideEffects,
      });
      if (tools.length >= 50) break;
    }
    const readKeys = BotManager.specialistScopeKeys(input.memoryScope?.readKeys);
    if (readKeys.length === 0) {
      throw new HttpError(
        422,
        "INVALID_INPUT",
        "memoryScope.readKeys must contain at least one key",
      );
    }
    const writeKeys = BotManager.specialistScopeKeys(input.memoryScope?.writeKeys).filter((key) =>
      readKeys.includes(key),
    );
    return {
      name,
      domain,
      capabilities,
      tools,
      memoryScope: {
        readKeys,
        writeKeys,
        privateNotes: input.memoryScope?.privateNotes !== false,
      },
      mayWriteSharedFacts: input.mayWriteSharedFacts === true,
      mayContactUser: false,
      mayContactSpecialists: false,
    };
  }

  private pruneSpecialistProposals(): void {
    const now = Date.now();
    for (const [token, proposal] of this.specialistProposals) {
      if (proposal.expiresAt <= now) this.specialistProposals.delete(token);
    }
  }

  /** 建档预览：只发 token，不落盘；同 domain 已被覆盖时直接拒绝 */
  async previewSpecialist(
    raw: unknown,
    options: { rationale?: string; requireRationale?: boolean } = {},
  ): Promise<SpecialistCreatePreview> {
    const normalized = this.normalizeSpecialistDraft(raw);
    const rationale = typeof options.rationale === "string" ? options.rationale.trim() : "";
    if (options.requireRationale && rationale.length < 10) {
      throw new HttpError(
        422,
        "SPECIALIST_RATIONALE_REQUIRED",
        "explain why no existing specialist covers this domain and why it will recur",
      );
    }
    const existing = await this.specialistDirectory();
    const sameDomain = existing.filter((item) => item.domain === normalized.domain);
    if (sameDomain.length > 0) {
      throw new HttpError(
        409,
        "SPECIALIST_DOMAIN_EXISTS",
        'domain "' +
          normalized.domain +
          '" is already covered by ' +
          sameDomain.map((item) => item.name + " (" + item.id + ")").join(", ") +
          "; assign work to the existing specialist instead",
      );
    }
    const capabilities = new Set(normalized.capabilities.map((item) => item.toLowerCase()));
    const related = existing.filter(
      (item) =>
        item.domain === normalized.domain ||
        item.capabilities.some((capability) => capabilities.has(capability.toLowerCase())),
    );
    const warnings = [
      "只为预计会反复出现、且现有专助手都不覆盖的新领域建档；一次性琐事由主助手直接回答。",
      "专助手不会直接联系用户，也不会互相发消息；结果只回到主助手。",
    ];
    if (related.length > 0) {
      warnings.push(
        "以下专助手能力相近，请先确认确实无法复用：" +
          related.map((item) => item.name + " (" + item.domain + ")").join("、"),
      );
    }
    this.pruneSpecialistProposals();
    const token = randomUUID();
    const expiresAt = Date.now() + SPECIALIST_PROPOSAL_TTL_MS;
    this.specialistProposals.set(token, {
      name: normalized.name,
      specialist: {
        domain: normalized.domain,
        capabilities: normalized.capabilities,
        tools: normalized.tools,
        memoryScope: normalized.memoryScope,
        mayWriteSharedFacts: normalized.mayWriteSharedFacts,
        mayContactUser: false,
        mayContactSpecialists: false,
      },
      rationale,
      expiresAt,
    });
    return {
      requiresConfirmation: true,
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      specialist: {
        name: normalized.name,
        domain: normalized.domain,
        capabilities: normalized.capabilities,
        tools: normalized.tools,
        memoryScope: normalized.memoryScope,
      },
      warnings,
      related,
    };
  }

  /** 二次确认后落盘；token 一次有效，过期或重复使用都拒绝 */
  async confirmSpecialist(token: string, confirmed: boolean): Promise<SpecialistDetailView> {
    if (!confirmed) {
      throw new HttpError(
        409,
        "SPECIALIST_CONFIRM_REQUIRED",
        "specialist creation requires an explicit second confirmation",
      );
    }
    this.pruneSpecialistProposals();
    const proposal = this.specialistProposals.get(token);
    if (!proposal) {
      throw new HttpError(
        409,
        "SPECIALIST_PROPOSAL_INVALID",
        "creation preview is missing or expired; preview again before creating",
      );
    }
    const sameDomain = (await this.specialistDirectory()).filter(
      (item) => item.domain === proposal.specialist.domain,
    );
    if (sameDomain.length > 0) {
      throw new HttpError(
        409,
        "SPECIALIST_DOMAIN_EXISTS",
        'domain "' + proposal.specialist.domain + '" is already covered',
      );
    }
    let base = proposal.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    if (!base || !/^[a-z0-9]/.test(base)) base = proposal.specialist.domain;
    let id = base;
    let n = 2;
    while (await this.registry.get(id)) {
      id = base + "-" + n;
      n += 1;
      if (n > 100) throw new HttpError(409, "INVALID_INPUT", "cannot derive unique bot id");
    }
    const bot = await this.registry.upsert({
      id,
      name: proposal.name,
      purpose: proposal.rationale || proposal.specialist.domain,
      kind: "sub",
      parentId: DEFAULT_BOT_ID,
      specialist: proposal.specialist,
    });
    this.specialistProposals.delete(token);
    await this.ensureState(bot.id);
    this.broadcastHost({ type: "bot.changed", id: bot.id, action: "created" });
    this.logger?.({
      event: "web.specialist.created",
      botId: bot.id,
      domain: proposal.specialist.domain,
      rationale: proposal.rationale,
    });
    return await this.specialistDetail(bot.id);
  }

  async specialistViews(): Promise<SpecialistView[]> {
    const definitions = (await this.registry.list()).filter(
      (bot) => bot.kind === "sub" && bot.specialist,
    );
    const allTasks = await this.tasks.list({ limit: 1000 });
    return definitions
      .map((bot) => this.specialistViewOf(bot, allTasks))
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
  }

  async specialistDetail(botId: string): Promise<SpecialistDetailView> {
    const definition = await this.registry.get(botId);
    if (!definition || definition.kind !== "sub" || !definition.specialist) {
      throw new HttpError(404, "SPECIALIST_NOT_FOUND", "specialist not found");
    }
    const allTasks = await this.tasks.list({ assigneeId: botId, limit: 200 });
    return {
      ...this.specialistViewOf(definition, allTasks),
      tasks: allTasks.map(taskView),
    };
  }

  private specialistViewOf(bot: BotDefinition, allTasks: TaskRecord[]): SpecialistView {
    const state = this.states.get(bot.id);
    const active = state?.record.turns.find((turn) => turn.status === "running");
    const assigned = allTasks.filter((task) => task.brief.assigneeId === bot.id);
    const open = assigned.filter(
      (task) =>
        task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled",
    );
    return {
      id: bot.id,
      name: state?.profile.name ?? bot.name,
      alias: bot.alias,
      purpose: bot.purpose,
      domain: bot.specialist?.domain ?? "general",
      capabilities: bot.specialist?.capabilities ?? [],
      tools: bot.specialist?.tools ?? [],
      memoryScope:
        bot.specialist?.memoryScope ?? { readKeys: [], writeKeys: [], privateNotes: true },
      mayWriteSharedFacts: bot.specialist?.mayWriteSharedFacts ?? false,
      mayContactUser: false,
      mayContactSpecialists: false,
      status: bot.status,
      runtime: active ? "running" : "sleeping",
      openTasks: open.length,
      totalTasks: assigned.length,
      lastActiveAt: state?.record.updatedAt ?? new Date(0).toISOString(),
    };
  }

  /** 主助手对话记录任务卡归属：只记 taskId，不复制任务正文 */
  private noteTurnTask(taskId: string): void {
    const state = this.states.get(DEFAULT_BOT_ID);
    const turnId = this.currentTurnIds.get(DEFAULT_BOT_ID);
    if (!state || !turnId) return;
    const turn = state.record.turns.find((entry) => entry.id === turnId);
    if (!turn) return;
    if (turn.taskIds?.includes(taskId)) return;
    turn.taskIds = [...(turn.taskIds ?? []), taskId];
    this.scheduleSave(state);
  }

  private taskMemoryScope(
    profile: MemoryScope,
    requested: Partial<MemoryScope> | undefined,
  ): MemoryScope {    if (!requested) return profile;
    const readKeys = requested.readKeys
      ? profile.readKeys.filter((key) => requested.readKeys!.includes(key))
      : profile.readKeys;
    const writeKeys = requested.writeKeys
      ? readKeys.filter((key) => requested.writeKeys!.includes(key))
      : readKeys.filter((key) => profile.writeKeys.includes(key));
    return {
      readKeys,
      writeKeys,
      privateNotes: requested.privateNotes ?? profile.privateNotes,
    };
  }

  private async findOpenTask(assigneeId: string, goal: string): Promise<TaskRecord | null> {
    const normalize = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
    const target = normalize(goal);
    for (const record of await this.tasks.listOpen()) {
      if (
        record.brief.assigneeId === assigneeId &&
        normalize(record.brief.goal) === target
      ) {
        return record;
      }
    }
    return null;
  }

  private renderTaskPrompt(brief: TaskBrief, resumed = false): string {
    return [
      "## 主助手派发的任务",
      resumed
        ? "这是同一任务的续跑。用户的新决定与补充材料已追加到 TaskBrief，按最新内容继续执行。"
        : "你正在执行一项由主助手分派的任务。只按下面的 TaskBrief 执行，不要等待用户补充。",
      "",
      "TaskBrief JSON:",
      JSON.stringify(brief, null, 2),
      "",
      "## 完成与回报",
      "- 任务 ID：" + brief.taskId,
      "- 完成后必须调用 task_report 提交结构化结果；status 只能是 succeeded / failed / needs_user。",
      "- needs_user 必须在 userDecisionsNeeded 中逐条列出需要用户决定的事。",
      "- 所有风险、限制与保留意见写进 caveats，不要省略。",
      "- 不要直接联系用户，不要联络其他专助手；跨领域需求写进 caveats 或 nextSuggested，由主助手处理。",
    ].join("\n");
  }

  /** 主助手工具：查看专助手目录 + 下发一件任务并等待 TaskResult */
  private buildCoordinatorTools(): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string, content?: string): ToolResult => ({
      ok: false,
      content: content ?? message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "specialist_propose",
        description:
          "Preview a new specialist profile without creating it. Use only when no active specialist covers the domain " +
          "and the need is expected to recur; short one-off questions must be answered directly. " +
          "Show the preview to the user, then call specialist_create with the token only after the user explicitly agrees.",
        risk: "read",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "1..40 chars" },
            domain: { type: "string", description: "lowercase domain, e.g. health" },
            purpose: { type: "string" },
            capabilities: { type: "array", items: { type: "string" }, minItems: 1 },
            tools: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  purpose: { type: "string" },
                  sideEffects: { type: "string", enum: ["none", "read", "write", "external"] },
                },
                required: ["name"],
              },
            },
            memoryScope: {
              type: "object",
              properties: {
                readKeys: { type: "array", items: { type: "string" }, minItems: 1 },
                writeKeys: { type: "array", items: { type: "string" } },
                privateNotes: { type: "boolean" },
              },
              required: ["readKeys"],
            },
            rationale: {
              type: "string",
              description: "why no existing specialist covers this domain and why it will recur",
            },
          },
          required: ["name", "domain", "capabilities", "memoryScope", "rationale"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { rationale?: unknown };
            const preview = await this.previewSpecialist(raw, {
              rationale: typeof input.rationale === "string" ? input.rationale : undefined,
              requireRationale: true,
            });
            return ok(
              JSON.stringify(
                {
                  ...preview,
                  hint: "把 preview、warnings 与 related 告诉用户；用户明确同意后才调用 specialist_create。",
                },
                null,
                2,
              ),
            );
          } catch (error) {
            return toolError(
              error instanceof HttpError ? error.code : "SPECIALIST_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "specialist_create",
        description:
          "Create the specialist from a previous specialist_propose token. Requires the user's explicit confirmation; " +
          "never call this for a one-off chore or without showing the preview first.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string" },
            confirmedByUser: {
              type: "boolean",
              description: "true only after the user explicitly agreed to create this specialist",
            },
          },
          required: ["token", "confirmedByUser"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { token?: unknown; confirmedByUser?: unknown };
          const token = typeof input.token === "string" ? input.token.trim() : "";
          if (!token) return toolError("SPECIALIST_CONFIRM_REQUIRED", "token is required");
          if (input.confirmedByUser !== true) {
            return toolError(
              "SPECIALIST_CONFIRM_REQUIRED",
              "ask the user to confirm the preview before creating a specialist",
            );
          }
          try {
            const created = await this.confirmSpecialist(token, true);
            return ok(JSON.stringify(created, null, 2));
          } catch (error) {
            return toolError(
              error instanceof HttpError ? error.code : "SPECIALIST_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "task_specialists",
        description:
          "List specialist bots that can receive tasks. Each entry has id, name, domain and capabilities. " +
          "Call this before task_assign when you do not know the right specialist.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            return ok(JSON.stringify(await this.specialistDirectory(), null, 2));
          } catch (error) {
            return toolError(
              "TASK_DIRECTORY_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "task_assign",
        description:
          "Assign exactly one task to one specialist and wait for its TaskResult. " +
          "Use task_specialists first. Requires a complete brief: goal, acceptance, materials, constraints and doNot. " +
          "If an open task with the same goal already exists, it is returned instead of creating a duplicate.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            assigneeId: { type: "string", description: "specialist id, name or alias" },
            domain: { type: "string", description: "must match the specialist profile domain" },
            goal: { type: "string", description: "one sentence, verifiable" },
            acceptance: { type: "array", items: { type: "string" }, minItems: 1 },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
            doNot: { type: "array", items: { type: "string" } },
            deadline: { type: "string" },
            priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
            memoryScope: { type: "object" },
            followUpOf: { type: "string", description: "previous task id for a closed-task follow-up" },
          },
          required: ["assigneeId", "domain", "goal", "acceptance"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as Partial<TaskBriefInput> & { assigneeId?: unknown; goal?: unknown };
          if (typeof input.assigneeId !== "string" || !input.assigneeId.trim()) {
            return toolError("TASK_INVALID", "assigneeId is required");
          }
          if (typeof input.goal !== "string" || !input.goal.trim()) {
            return toolError("TASK_INVALID", "goal is required");
          }
          if (typeof input.followUpOf === "string" && input.followUpOf.trim()) {
            const parent = await this.tasks.get(input.followUpOf.trim());
            if (!parent) {
              return toolError("TASK_NOT_FOUND", "followUpOf task not found: " + input.followUpOf);
            }
          }
          const domain =
            typeof input.domain === "string" ? input.domain.trim().toLowerCase() : "";
          if (!domain) return toolError("TASK_INVALID", "domain is required");
          const allSpecialists = await this.specialistDirectory();
          const covered = allSpecialists.filter((item) => item.domain === domain);
          if (covered.length === 0) {
            return toolError(
              "DOMAIN_UNCOVERED",
              'no active specialist covers domain "' +
                domain +
                '"; answer short questions directly, or propose a specialist only if the domain will recur',
              JSON.stringify(
                {
                  error: "DOMAIN_UNCOVERED",
                  domain,
                  candidates: allSpecialists,
                  hint: "没有对口的专助手时，先向用户说明缺少哪一类能力；不要硬塞给别的领域。",
                },
                null,
                2,
              ),
            );
          }
          const target = await this.findSpecialist(input.assigneeId);
          if (!target || !target.specialist) {
            return toolError(
              "ASSIGNEE_INVALID",
              "unknown or inactive specialist: " + input.assigneeId,
              JSON.stringify(
                {
                  error: "ASSIGNEE_INVALID",
                  assigneeId: input.assigneeId,
                  candidates: covered,
                },
                null,
                2,
              ),
            );
          }
          if (domain !== target.specialist.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "specialist " +
                target.name +
                " covers " +
                target.specialist.domain +
                ", not " +
                domain,
              JSON.stringify(
                {
                  error: "DOMAIN_MISMATCH",
                  requested: domain,
                  expected: target.specialist.domain,
                  candidates: covered,
                },
                null,
                2,
              ),
            );
          }
          const existing = await this.findOpenTask(target.id, input.goal);
          if (existing && existing.status !== "assigned") {
            this.noteTurnTask(existing.brief.taskId);
            return ok(
              JSON.stringify(
                {
                  reused: true,
                  task: taskView(existing),
                  hint:
                    existing.status === "needs_user"
                      ? "waiting for the user; after the user decides, call task_resume with this taskId"
                      : "this task is already in progress",
                },
                null,
                2,
              ),
            );
          }

          let record: TaskRecord;
          if (existing) {
            // 上次分派失败留下的 assigned 任务：复用原任务重试，不另建一条
            record = existing;
          } else {
            try {
              record = await this.tasks.create({
                ...(input as TaskBriefInput),
                taskId: undefined,
                assigneeId: target.id,
                domain,
                memoryScope: this.taskMemoryScope(target.specialist.memoryScope, input.memoryScope),
              });
            } catch (error) {
              return toolError(
                error instanceof TaskError ? error.code : "TASK_INVALID",
                error instanceof Error ? error.message : String(error),
              );
            }
            this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });
          }

          this.noteTurnTask(record.brief.taskId);
          return await this.dispatchTask(target, record, ctx.signal);
        },
      },
      {
        name: "task_resume",
        description:
          "Resume a needs_user task with the user's decision and any new materials. " +
          "Reuses the same taskId and starts a new attempt; do not create a new task for a follow-up.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            userDecision: { type: "string", description: "the user's choice or correction" },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
          },
          required: ["taskId"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as {
            taskId?: unknown;
            userDecision?: unknown;
            materials?: unknown;
            constraints?: unknown;
          };
          const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
          if (!taskId) return toolError("TASK_INVALID", "taskId is required");
          const record = await this.tasks.get(taskId);
          if (!record) return toolError("TASK_NOT_FOUND", "task not found: " + taskId);
          if (record.status !== "needs_user") {
            return toolError(
              "TASK_NOT_WAITING",
              "only needs_user tasks can be resumed: " + record.status,
            );
          }
          const target = await this.findSpecialist(record.brief.assigneeId);
          if (!target || !target.specialist) {
            return toolError(
              "ASSIGNEE_INVALID",
              "assigned specialist is missing or inactive: " + record.brief.assigneeId,
            );
          }
          if (target.specialist.domain !== record.brief.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "specialist domain no longer matches the task: " + record.brief.domain,
            );
          }
          const userDecision =
            typeof input.userDecision === "string" ? input.userDecision.trim() : undefined;
          const materials = Array.isArray(input.materials)
            ? (input.materials as Material[])
            : undefined;
          const constraints = Array.isArray(input.constraints)
            ? input.constraints.filter((item): item is string => typeof item === "string")
            : undefined;
          if (
            !userDecision &&
            (!materials || materials.length === 0) &&
            (!constraints || constraints.length === 0)
          ) {
            return toolError(
              "TASK_INVALID",
              "resume requires userDecision, materials or constraints",
            );
          }
          let updated: TaskRecord;
          try {
            updated = await this.tasks.appendBrief(taskId, {
              note: userDecision,
              materials,
              constraints,
            });
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
          this.broadcastHost({ type: "task.changed", id: taskId, action: "status" });
          this.noteTurnTask(taskId);
          return await this.dispatchTask(target, updated, ctx.signal);
        },
      },
      {
        name: "task_followup",
        description:
          "Append new materials, constraints or a user note to an open task. " +
          "If the task is running, the update is queued for the next attempt; " +
          "if it is assigned or needs_user, the task is dispatched immediately.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            userNote: { type: "string" },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
          },
          required: ["taskId"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as {
            taskId?: unknown;
            userNote?: unknown;
            materials?: unknown;
            constraints?: unknown;
          };
          const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
          if (!taskId) return toolError("TASK_INVALID", "taskId is required");
          const record = await this.tasks.get(taskId);
          if (!record) return toolError("TASK_NOT_FOUND", "task not found: " + taskId);
          if (
            record.status === "succeeded" ||
            record.status === "failed" ||
            record.status === "cancelled"
          ) {
            return toolError(
              "TASK_TERMINAL",
              "task is already finished; use task_assign with followUpOf or task_switch",
            );
          }
          const target = await this.findSpecialist(record.brief.assigneeId);
          if (!target || !target.specialist) {
            return toolError(
              "ASSIGNEE_INVALID",
              "assigned specialist is missing or inactive: " + record.brief.assigneeId,
            );
          }
          const note = typeof input.userNote === "string" ? input.userNote.trim() : undefined;
          const materials = Array.isArray(input.materials)
            ? (input.materials as Material[])
            : undefined;
          const constraints = Array.isArray(input.constraints)
            ? input.constraints.filter((item): item is string => typeof item === "string")
            : undefined;
          if (
            !note &&
            (!materials || materials.length === 0) &&
            (!constraints || constraints.length === 0)
          ) {
            return toolError(
              "TASK_INVALID",
              "follow-up requires userNote, materials or constraints",
            );
          }
          let updated: TaskRecord;
          try {
            updated = await this.tasks.queueFollowUp(taskId, {
              note,
              materials,
              constraints,
            });
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
          this.broadcastHost({ type: "task.changed", id: taskId, action: "status" });
          this.noteTurnTask(taskId);
          if (updated.status === "running") {
            return ok(
              JSON.stringify(
                {
                  queued: true,
                  task: taskView(updated),
                  message: "task is running; materials appended and queued for the next attempt",
                },
                null,
                2,
              ),
            );
          }
          return await this.dispatchTask(target, updated, ctx.signal);
        },
      },
      {
        name: "task_switch",
        description:
          "Move an open task to another specialist or domain. Cancels the old task if still open, " +
          "creates a new task with followUpOf set, and dispatches it.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            fromTaskId: { type: "string" },
            assigneeId: { type: "string" },
            domain: { type: "string" },
            goal: { type: "string" },
            acceptance: { type: "array", items: { type: "string" }, minItems: 1 },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
            doNot: { type: "array", items: { type: "string" } },
            deadline: { type: "string" },
            priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
          },
          required: ["fromTaskId", "assigneeId", "domain", "goal", "acceptance"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as Partial<TaskBriefInput> & {
            fromTaskId?: unknown;
            assigneeId?: unknown;
            goal?: unknown;
          };
          const fromTaskId =
            typeof input.fromTaskId === "string" ? input.fromTaskId.trim() : "";
          if (!fromTaskId) return toolError("TASK_INVALID", "fromTaskId is required");
          const parent = await this.tasks.get(fromTaskId);
          if (!parent) {
            return toolError("TASK_NOT_FOUND", "task not found: " + fromTaskId);
          }
          if (typeof input.assigneeId !== "string" || !input.assigneeId.trim()) {
            return toolError("TASK_INVALID", "assigneeId is required");
          }
          if (typeof input.goal !== "string" || !input.goal.trim()) {
            return toolError("TASK_INVALID", "goal is required");
          }
          const domain =
            typeof input.domain === "string" ? input.domain.trim().toLowerCase() : "";
          if (!domain) return toolError("TASK_INVALID", "domain is required");
          const allSpecialists = await this.specialistDirectory();
          const covered = allSpecialists.filter((item) => item.domain === domain);
          if (covered.length === 0) {
            return toolError(
              "DOMAIN_UNCOVERED",
              'no active specialist covers domain "' +
                domain +
                '"; tell the user which capability is missing instead of forcing another specialist',
              JSON.stringify(
                { error: "DOMAIN_UNCOVERED", domain, candidates: allSpecialists },
                null,
                2,
              ),
            );
          }
          const target = await this.findSpecialist(input.assigneeId);
          if (!target || !target.specialist) {
            return toolError(
              "ASSIGNEE_INVALID",
              "unknown or inactive specialist: " + input.assigneeId,
            );
          }
          if (domain !== target.specialist.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "specialist " +
                target.name +
                " covers " +
                target.specialist.domain +
                ", not " +
                domain,
              JSON.stringify(
                {
                  error: "DOMAIN_MISMATCH",
                  requested: domain,
                  expected: target.specialist.domain,
                  candidates: covered,
                },
                null,
                2,
              ),
            );
          }
          let record: TaskRecord;
          try {
            record = await this.tasks.create({
              ...(input as TaskBriefInput),
              taskId: undefined,
              assigneeId: target.id,
              domain,
              followUpOf: fromTaskId,
              memoryScope: this.taskMemoryScope(target.specialist.memoryScope, input.memoryScope),
            });
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
          this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });

          const parentOpen =
            parent.status !== "succeeded" &&
            parent.status !== "failed" &&
            parent.status !== "cancelled";
          if (parentOpen) {
            try {
              await this.tasks.cancel(fromTaskId, "switched to " + record.brief.taskId);
              if (parent.status === "running") {
                await this.cancel(parent.brief.assigneeId).catch(() => undefined);
              }
              this.broadcastHost({
                type: "task.changed",
                id: fromTaskId,
                action: "status",
              });
            } catch (error) {
              this.logger?.({
                event: "web.task.switch.cancel-error",
                taskId: fromTaskId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          this.noteTurnTask(record.brief.taskId);
          return await this.dispatchTask(target, record, ctx.signal);
        },
      },
    ];
  }

  /** 启动专助手 Turn 并等待任务落定；task_assign 与 task_resume 共用 */
  private async dispatchTask(
    target: BotDefinition,
    record: TaskRecord,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    try {
      const started = await this.startTurn(
        target.id,
        this.renderTaskPrompt(record.brief, record.attempts.length > 0),
        "task-" + record.brief.taskId + "-" + randomUUID(),
        { taskId: record.brief.taskId, internal: true },
      );
      this.broadcastHost({
        type: "task.changed",
        id: record.brief.taskId,
        action: "status",
      });
      const turn = await this.waitForTurn(target.id, started.turnId, signal);
      const settled = await this.tasks.get(record.brief.taskId);
      if (!settled) {
        return toolError("TASK_NOT_FOUND", "task disappeared after dispatch");
      }
      const payload = JSON.stringify(
        { task: taskView(settled), turnStatus: turn.status },
        null,
        2,
      );
      if (settled.status === "failed" || !settled.result) {
        return {
          ok: false,
          content: payload,
          error: {
            code: "TASK_FAILED",
            message: "specialist reported failure",
            retryable: false,
          },
        };
      }
      return ok(payload);
    } catch (error) {
      const settled = await this.tasks.get(record.brief.taskId).catch(() => null);
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        content: settled
          ? JSON.stringify({ task: taskView(settled), error: message }, null, 2)
          : message,
        error: {
          code: error instanceof HttpError ? error.code : "TASK_DISPATCH_FAILED",
          message,
          retryable: false,
        },
      };
    }
  }

  /** 专助手私有笔记工具：只能读写自己的 notes 目录，拒绝明文凭证 */
  private buildNoteTools(botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "note_write",
        description:
          "Write a private note for this specialist only. Notes are isolated from the user and other bots; " +
          "never store passwords, OTP codes, card numbers or other credentials.",
        risk: "write",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "file name, letters/digits/._-" },
            content: { type: "string" },
          },
          required: ["name", "content"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { name?: unknown; content?: unknown };
          if (typeof input.name !== "string" || typeof input.content !== "string") {
            return toolError("INVALID_ARGS", "name and content are required");
          }
          try {
            const note = await this.notes.write(botId, input.name, input.content);
            return ok(JSON.stringify(note));
          } catch (error) {
            return toolError(
              error instanceof SecretDetectedError ? "SECRET_DETECTED" : "NOTE_WRITE_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "note_read",
        description: "Read one of this specialist's private notes by file name.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { name?: unknown };
          if (typeof input.name !== "string") {
            return toolError("INVALID_ARGS", "name is required");
          }
          const content = await this.notes.read(botId, input.name);
          if (content === null) return toolError("NOTE_NOT_FOUND", "note not found");
          return ok(content);
        },
      },
      {
        name: "note_list",
        description: "List this specialist's private notes.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => ok(JSON.stringify(await this.notes.list(botId), null, 2)),
      },
    ];
  }

  /** 专助手工具：只允许给当前 Turn 绑定的任务写入 TaskResult */
  private buildSpecialistTaskTools(botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "task_report",
        description:
          "Report the final TaskResult for the task bound to this turn. Call once when done. " +
          "Use status succeeded, failed or needs_user; needs_user requires userDecisionsNeeded.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            status: { type: "string", enum: ["succeeded", "failed", "needs_user"] },
            summary: { type: "string" },
            deliverables: { type: "array", items: { type: "object" } },
            caveats: { type: "array", items: { type: "string" } },
            factsToRemember: { type: "array", items: { type: "object" } },
            userDecisionsNeeded: { type: "array", items: { type: "string" } },
            nextSuggested: { type: "string" },
          },
          required: ["taskId", "status", "summary"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const activeTaskId = this.botTasks.get(botId);
          if (!activeTaskId) {
            return toolError("TASK_NOT_ACTIVE", "no task is bound to this turn");
          }
          const input = raw as { taskId?: unknown } & Record<string, unknown>;
          if (input.taskId !== activeTaskId) {
            return toolError("TASK_MISMATCH", "taskId does not match the task bound to this turn");
          }
          try {
            const resultInput = { ...input } as unknown as TaskResultInput;
            resultInput.taskId = activeTaskId;
            const updated = await this.tasks.finish(activeTaskId, resultInput);
            this.broadcastHost({
              type: "task.changed",
              id: activeTaskId,
              action: "result",
            });
            await this.enqueueTaskFactProposals(updated);
            return ok(JSON.stringify(taskView(updated), null, 2));
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_REPORT_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
    ];
  }

  /** Bot 间协作工具：把任务委派给另一个 Bot 并等待回复 */
  private buildBotTools(botId: string): Tool[] {
    return [
      {
        name: "bot_delegate",
        description:
          "Delegate a task to another bot and wait for its reply. The exchange is recorded on both sides " +
          "and visible to the user in the Bot panel. Use when another bot is better suited for the task.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            to: { type: "string", description: "target bot name or id" },
            task: { type: "string", description: "the task / message to send" },
          },
          required: ["to", "task"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          if (!this.compat.mentions) {
            return {
              ok: false,
              content:
                "自由委派已关闭；默认由主助手用 task_assign 把任务交给专助手。需要旧入口时在配置 compat.mentions 中开启。",
              error: {
                code: "COMPAT_DISABLED",
                message: "free delegation is disabled",
                retryable: false,
              },
            };
          }
          try {
            const input = raw as { to?: unknown; task?: unknown };
            if (typeof input.to !== "string" || !input.to.trim()) {
              throw new Error("to is required");
            }
            if (typeof input.task !== "string" || !input.task.trim()) {
              throw new Error("task is required");
            }
            const result = await this.delegateToBot(
              botId,
              input.to.trim(),
              input.task.trim(),
              ctx.signal,
            );
            return { ok: true, content: result };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              ok: false,
              content: message,
              error: { code: "DELEGATE_FAILED", message, retryable: false },
            };
          }
        },
      },
      createHistorySearchTool(botId, this.store, this.episodes),
    ];
  }

  /** 找到可委派的目标 Bot（按名字/id/别名，排除自己） */
  private async findDelegateTarget(fromBotId: string, raw: string): Promise<BotDefinition | null> {
    const token = raw.replace(/^@/, "").trim().toLowerCase();
    if (!token) return null;
    for (const state of this.states.values()) {
      if (state.record.botId === fromBotId) continue;
      const definition = await this.registry.get(state.record.botId);
      if (!definition || definition.status !== "active" || definition.kind === "sub") continue;
      if (
        definition.name.toLowerCase() === token ||
        definition.id.toLowerCase() === token ||
        definition.alias?.toLowerCase() === token
      ) {
        return definition;
      }
    }
    return null;
  }

  /** Bot→Bot 委派：启动目标 Turn、等待结束，并在来源侧留下一条委托记录 */
  private async delegateToBot(
    fromBotId: string,
    toRaw: string,
    task: string,
    signal: AbortSignal,
  ): Promise<string> {
    const target = await this.findDelegateTarget(fromBotId, toRaw);
    if (!target) throw new Error("target bot not found: " + toRaw);
    const targetState = await this.ensureState(target.id);
    if (targetState.record.turns.some((turn) => turn.status === "running")) {
      throw new Error("target bot is busy: " + target.name);
    }
    const edge = fromBotId + "->" + target.id;
    const reverse = target.id + "->" + fromBotId;
    if (this.activeDelegations.has(reverse) || this.activeDelegations.has(edge)) {
      throw new Error("delegation cycle detected between " + fromBotId + " and " + target.id);
    }
    this.activeDelegations.add(edge);

    try {
      const started = await this.startTurn(target.id, task, "tool-" + randomUUID(), {
        forwardedBy: fromBotId,
      });
      const replyTurn = await this.waitForTurn(target.id, started.turnId, signal);
      const reply = (replyTurn.assistant?.content ?? "").trim();

      // 来源侧留一条已完成记录（面板/对话可见）
      const from = this.states.get(fromBotId);
      if (from) {
        const now = Date.now();
        const shadow: TurnView = {
          id: "turn-" + randomUUID(),
          botId: fromBotId,
          clientTurnId: "delegate-" + randomUUID(),
          status: replyTurn.status,
          startedAt: now,
          endedAt: Date.now(),
          forwardedTo: target.id,
          user: {
            id: "msg-" + randomUUID(),
            role: "user",
            content: task,
            createdAt: now,
          },
          assistant: {
            id: "msg-" + randomUUID(),
            role: "assistant",
            content: reply || replyTurn.assistant?.content || "",
            deliveryStatus: replyTurn.status === "done" ? "delivered" : "failed",
            createdAt: Date.now(),
          },
          tools: [],
        };
        from.record.turns.push(shadow);
        from.record.updatedAt = new Date().toISOString();
        await this.saveNow(from);
        this.broadcast(from, (seq) => ({
          type: "conversation",
          conversation: this.metaOf(from),
          activeTurn: from.record.turns.find((turn) => turn.status === "running") ?? null,
          lastSeq: from.seq,
          epoch: this.epoch,
          seq,
        }));
      }
      return reply || "(target returned no text)";
    } finally {
      this.activeDelegations.delete(edge);
    }
  }

  /** 等待目标 Turn 结束（轮询；超时或中止时尝试取消目标 Turn） */
  private async waitForTurn(
    botId: string,
    turnId: string,
    signal: AbortSignal,
  ): Promise<TurnView> {
    const timeoutAt = Date.now() + 180_000;
    for (;;) {
      if (signal.aborted) {
        await this.cancel(botId).catch(() => undefined);
        throw new Error("delegation aborted");
      }
      const state = await this.ensureState(botId);
      const turn = state.record.turns.find((entry) => entry.id === turnId);
      if (!turn) throw new Error("delegated turn disappeared");
      if (turn.status !== "running") return turn;
      if (Date.now() > timeoutAt) {
        await this.cancel(botId).catch(() => undefined);
        throw new Error("delegation timed out");
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /** 仅默认主 Bot 注入：对话式管理其他 Bot（W4 Approvals 落地后可挂审批） */
  private buildAdminTools(): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (error: unknown): ToolResult => ({
      ok: false,
      content: error instanceof Error ? error.message : String(error),
      error: {
        code: "ADMIN_ERROR",
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      },
    });
    return [
      {
        name: "bot_list",
        description: "List all bots with id, name, runtime status and current activity.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            const bots = this.botSummaries(true)
              .filter((bot) => this.compat.multiMain || bot.id === DEFAULT_BOT_ID)
              .map((bot) => ({
              id: bot.id,
              name: bot.name,
              kind: bot.kind,
              status: bot.status,
              runtime: bot.runtime,
              currentActivity: bot.currentActivity?.title,
            }));
            return ok(JSON.stringify(bots, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "bot_create",
        description:
          "Create a new main bot. Returns the created bot summary (id is derived from the name).",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "1..40 chars" },
            purpose: { type: "string" },
          },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          if (!this.compat.multiMain) {
            return {
              ok: false,
              content:
                "多 main Bot 联邦已关闭；默认只保留一个主助手。需要时在配置 compat.multiMain 中开启。",
              error: {
                code: "COMPAT_DISABLED",
                message: "multi-main federation is disabled",
                retryable: false,
              },
            };
          }
          try {
            const input = raw as { name?: unknown; purpose?: unknown };
            const bot = await this.createBot({ name: input.name, purpose: input.purpose });
            return ok(JSON.stringify(bot, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
      {
        name: "bot_configure",
        description:
          "Update another bot's name, workspace directory (must already exist) or model (must be in the configured model pool).",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "target bot id" },
            name: { type: "string" },
            workspace: { type: "string" },
            model: { type: "string" },
            maxSteps: { type: "number", description: "1..50" },
            maxToolCalls: { type: "number", description: "0..200" },
          },
          required: ["id"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as {
              id?: unknown;
              name?: unknown;
              workspace?: unknown;
              model?: unknown;
              maxSteps?: unknown;
              maxToolCalls?: unknown;
            };
            if (typeof input.id !== "string" || !input.id.trim()) {
              throw new Error("id is required");
            }
            if (!this.compat.multiMain && input.id !== DEFAULT_BOT_ID) {
              return {
                ok: false,
                content:
                  "多 main Bot 联邦已关闭；不能修改其他 main Bot。需要时在配置 compat.multiMain 中开启。",
                error: {
                  code: "COMPAT_DISABLED",
                  message: "multi-main federation is disabled",
                  retryable: false,
                },
              };
            }
            const updated = await this.updateBotSettings(input.id, {
              name: input.name,
              workspace: input.workspace,
              model: input.model,
              maxSteps: input.maxSteps,
              maxToolCalls: input.maxToolCalls,
            });
            return ok(JSON.stringify(updated, null, 2));
          } catch (error) {
            return toolError(error);
          }
        },
      },
    ];
  }

  /** 每个 Bot 只有一条持续线程；没有 session id，也没有多会话 */
  private async ensureState(botId: string): Promise<ConversationState> {
    const definition = await this.registry.get(botId);
    if (!definition || definition.status === "retired") {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    const existing = this.states.get(botId);
    if (existing) return existing;

    let record = await this.store.read(botId);
    if (!record) {
      record = this.createRecord(botId);
      await this.store.save(record);
    }
    let changed = false;
    for (const turn of record.turns) {
      if (turn.status !== "running") continue;
      turn.status = "interrupted";
      turn.endedAt = Date.now();
      turn.retryable = true;
      if (turn.assistant) turn.assistant.deliveryStatus = "failed";
      const mapping = record.clientTurns[turn.clientTurnId];
      if (mapping) mapping.status = "interrupted";
      changed = true;
      void this.store
        .appendLog(botId, { type: "turn.end", at: Date.now(), turn })
        .catch(() => undefined);
    }
    if (record.status === "running") {
      record.status = "idle";
      changed = true;
    }
    if (changed) await this.store.save(record);

    const botSettings = new BotSettingsStore(this.store.root, botId);
    const profile = await botSettings.load({
      schemaVersion: 1,
      name: definition.name,
      workspace: this.defaults.workspace,
      model: this.model,
      maxSteps: this.defaults.maxSteps,
      maxToolCalls: this.defaults.maxToolCalls,
    });
    await this.loadIdentity(botId);
    await this.memory.ensure(botId).catch(() => undefined);
    this.memoryCache.set(botId, await this.registry.readMemory(botId));
    const sessionState = await this.sessionState.read(botId).catch(() => null);
    const facts = await this.facts.active(botId).catch(() => [] as FactRecord[]);
    const runtime = this.createRuntime(
      botId,
      definition.kind,
      profile.workspace,
      profile.model,
      profile.maxSteps,
      profile.maxToolCalls,
      profile.enabledTools,
    );
    runtime.restoreMessages(record.messages);
    runtime.setContextSummary(record.summary);
    runtime.setSessionState(sessionState ? formatSessionState(sessionState) : undefined);
    runtime.setPersistentFacts(formatFactsForPrompt(facts));
    const state: ConversationState = {
      record,
      kind: definition.kind,
      specialist: definition.specialist,
      profile,
      botSettings,
      runtime,
      activeController: null,
      activeTurnId: null,
      activeRun: null,
      seq: 0,
      ring: [],
      subscribers: new Set(),
      saveTimer: null,
      saveChain: Promise.resolve(),
      sessionState,
      facts,
      consolidationTimer: null,
      consolidation: null,
      consolidationController: null,
      consolidationPending: false,
    };
    this.states.set(botId, state);
    return state;
  }

  private createRecord(botId: string): ConversationRecord {
    const now = new Date().toISOString();
    return {
      schemaVersion: 1,
      botId,
      createdAt: now,
      updatedAt: now,
      status: "idle",
      usage: { inputTokens: 0, outputTokens: 0 },
      messages: [],
      turns: [],
      clientTurns: {},
    };
  }

  private metaOf(state: ConversationState): ConversationMeta {
    return {
      botId: state.record.botId,
      status: state.record.status,
      createdAt: state.record.createdAt,
      updatedAt: state.record.updatedAt,
      usage: state.record.usage,
    };
  }

  /** W2a：创建 main Bot（sub 与角色编辑在 W4）；id 由名字生成并保证唯一 */
  async createBot(input: {
    name?: unknown;
    alias?: unknown;
    purpose?: unknown;
  }): Promise<BotSummary> {
    if (!this.compat.multiMain) {
      throw new HttpError(
        403,
        "COMPAT_DISABLED",
        "多 main Bot 联邦已关闭；默认只保留一个主助手。需要时在配置 compat.multiMain 中开启。",
      );
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 40) {
      throw new HttpError(422, "INVALID_INPUT", "name must be 1..40 characters");
    }
    let base = name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    if (!base || !/^[a-z0-9]/.test(base)) base = "bot";
    let id = base;
    let n = 2;
    while (await this.registry.get(id)) {
      id = base + "-" + n;
      n += 1;
      if (n > 100) throw new HttpError(409, "INVALID_INPUT", "cannot derive unique bot id");
    }
    const bot = await this.registry.upsert({
      id,
      name,
      alias: typeof input.alias === "string" && input.alias.trim() ? input.alias.trim() : undefined,
      purpose:
        typeof input.purpose === "string" && input.purpose.trim()
          ? input.purpose.trim()
          : undefined,
    });
    await this.ensureState(bot.id);
    this.broadcastHost({ type: "bot.changed", id: bot.id, action: "created" });
    return this.botSummaries().find((entry) => entry.id === bot.id)!;
  }

  botSummaries(includeSpecialists = false): BotSummary[] {
    const summaries: BotSummary[] = [];
    for (const state of this.states.values()) {
      if (!includeSpecialists && state.kind === "sub") continue;
      // 默认只保留单一主助手；其他 main 仅在 compat.multiMain 开启时出现
      if (
        !this.compat.multiMain &&
        !includeSpecialists &&
        state.record.botId !== DEFAULT_BOT_ID
      ) {
        continue;
      }
      const active = state.record.turns.find((turn) => turn.status === "running");
      const unread = this.inboxUnread.get(state.record.botId) ?? 0;
      summaries.push({
        id: state.record.botId,
        name: state.profile.name,
        alias: state.kind === "sub" ? undefined : "main",
        kind: state.kind,
        roleId: state.kind === "sub" ? "specialist" : "principal",
        purpose: "Personal assistant",
        status: "active",
        runtime: active ? "running" : "sleeping",
        unread,
        currentActivity: active
          ? {
              kind: "turn",
              id: active.id,
              title: active.user.content.slice(0, 80) || active.user.attachments?.[0]?.name,
            }
          : undefined,
        lastActiveAt: state.record.updatedAt,
      });
    }
    summaries.sort((a, b) =>
      a.id === DEFAULT_BOT_ID ? -1 : b.id === DEFAULT_BOT_ID ? 1 : a.id.localeCompare(b.id),
    );
    return summaries;
  }

  /** 默认模式只允许默认主助手；其他 main 仅在 compat.multiMain 开启时可用 */
  private assertCompatBot(botId: string, kind?: "main" | "sub"): void {
    if (kind === "sub" || this.compat.multiMain || botId === DEFAULT_BOT_ID) return;
    throw new HttpError(
      403,
      "COMPAT_DISABLED",
      "多 main Bot 联邦已关闭；默认只保留一个主助手。需要时在配置 compat.multiMain 中开启。",
    );
  }

  botDetail(botId: string): BotDetail {
    const state = this.states.get(botId);
    if (!state || state.kind === "sub") {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    this.assertCompatBot(botId, state.kind);
    const active = state.record.turns.find((turn) => turn.status === "running");
    return {
      id: botId,
      name: state.profile.name,
      alias: "main",
      kind: "main",
      roleId: "principal",
      purpose: "Personal assistant",
      status: "active",
      runtime: active ? "running" : "sleeping",
      unread: this.inboxUnread.get(botId) ?? 0,
      currentActivity: active
        ? {
            kind: "turn",
            id: active.id,
            title: active.user.content.slice(0, 80) || active.user.attachments?.[0]?.name,
          }
        : undefined,
      lastActiveAt: state.record.updatedAt,
      model: state.profile.model,
      workspace: state.profile.workspace,
      configPath: this.config.configPath,
      trust: "owner",
      tools: this.metaHarness.registry.list().map((tool) => ({
        name: tool.name,
        risk: tool.risk,
        description: tool.description,
      })),
    };
  }

  meta(): WebMeta {
    return {
      apiVersion: 1,
      model: this.model,
      host: {
        id: "local",
        name: this.defaults.hostName,
        version: "0.0.0",
        os: process.platform,
      },
      tools: this.metaHarness.registry.list().map((tool) => ({
        name: tool.name,
        risk: tool.risk,
        description: tool.description,
      })),
      compat: this.compatView(),
    };
  }

  compatView(): CompatView {
    return { ...this.compat };
  }

  /** 全局设置视图（左下角入口）：模型条目 + 通用默认值 */
  settingsView(): SettingsView {
    const entry = this.modelEntry(this.model);
    return {
      models: this.models.map((model) => ({
        name: model.name,
        provider: model.provider,
        model: model.model,
        baseUrl: model.baseUrl,
        hasApiKey: Boolean(
          model.apiKey ?? (model.provider === "deepseek" ? this.config.apiKey : ""),
        ),
      })),
      model: this.model,
      provider: entry.provider,
      maxSteps: this.defaults.maxSteps,
      maxToolCalls: this.defaults.maxToolCalls,
      defaultWorkspace: this.defaults.workspace,
      hostName: this.defaults.hostName,
      context: "auto-summary",
    };
  }

  /** 该 Bot 可选的全部工具（含协作/管理工具） */
  private availableToolsFor(botId: string): Array<{ name: string; risk: string; description: string }> {
    const core = [
      { name: "read", risk: "read", description: "读取文件" },
      { name: "write", risk: "write", description: "写入文件" },
      { name: "edit", risk: "write", description: "编辑文件（唯一 old_string）" },
      { name: "http_request", risk: "write", description: "受控 HTTP 请求，支持 vaultRefs" },
      { name: "browser", risk: "read", description: "读取网页标题与正文，支持 vaultRefs" },
      ...(this.allowBash
        ? [{ name: "bash", risk: "destructive", description: "在 workspace 内执行命令" }]
        : []),
    ];
    const kind = this.states.get(botId)?.kind ?? "main";
    const collaboration =
      kind === "sub"
        ? [
            createHistorySearchTool(botId, this.store, this.episodes),
            ...this.buildSpecialistTaskTools(botId),
            ...this.buildNoteTools(botId),
          ]
        : [
            ...(botId === DEFAULT_BOT_ID
              ? [...this.buildAdminTools(), ...this.buildCoordinatorTools()]
              : []),
            ...this.buildBotTools(botId),
          ];
    const extra = collaboration.map((tool) => ({
      name: tool.name,
      risk: tool.risk,
      description: tool.description,
    }));
    return [
      ...core,
      ...extra,
      ...this.mcp.toolSummaries().map((tool) => ({
        name: tool.name,
        risk: tool.risk,
        description: tool.description,
      })),
    ];
  }

  /** 每 Bot 设置视图（右键 Bot 卡片） */
  botSettingsView(botId: string): BotSettingsView {
    const state = this.states.get(botId);
    if (!state) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    this.assertCompatBot(botId, state.kind);
    return {
      botId,
      name: state.profile.name,
      workspace: state.profile.workspace,
      model: state.profile.model,
      models: this.models.map((entry) => entry.name),
      maxSteps: state.profile.maxSteps,
      maxToolCalls: state.profile.maxToolCalls,
      context: "auto-summary",
      soul: this.soulCache.get(botId) ?? "",
      availableTools: this.availableToolsFor(botId),
      enabledTools: state.profile.enabledTools ?? this.availableToolsFor(botId).map((t) => t.name),
    };
  }

  /** 全局设置：模型条目（多供应商）+ 默认模型 + 通用默认值 */
  async updateSettings(input: {
    models?: unknown;
    model?: unknown;
    defaultMaxSteps?: unknown;
    defaultMaxToolCalls?: unknown;
    defaultWorkspace?: unknown;
    hostName?: unknown;
  }): Promise<SettingsView> {
    let nextModels = this.models;
    if (input.models !== undefined) {
      if (!Array.isArray(input.models)) {
        throw new HttpError(422, "INVALID_INPUT", "models must be an array");
      }
      // 编辑时未重新填写 apiKey 的条目，保留原 key
      const merged = input.models.map((item) => {
        if (!item || typeof item !== "object") return item;
        const raw = item as Record<string, unknown>;
        const name = typeof raw.name === "string" ? raw.name.trim() : "";
        const existing = this.models.find((entry) => entry.name === name);
        const apiKey =
          typeof raw.apiKey === "string" && raw.apiKey.trim()
            ? raw.apiKey.trim()
            : existing?.apiKey;
        return { ...raw, apiKey };
      });
      const normalized = normalizeModelEntries(merged, this.models, {
        baseUrl: this.config.baseUrl,
        model: this.config.model,
      });
      if (normalized.length === 0) {
        throw new HttpError(422, "INVALID_INPUT", "at least one model is required");
      }
      nextModels = normalized;
    }

    let nextModel = this.model;
    if (input.model !== undefined) {
      if (
        typeof input.model !== "string" ||
        !nextModels.some((entry) => entry.name === input.model)
      ) {
        throw new HttpError(422, "INVALID_INPUT", "unknown model");
      }
      nextModel = input.model;
    } else if (!nextModels.some((entry) => entry.name === nextModel)) {
      nextModel = nextModels[0]?.name ?? nextModel;
    }

    const nextDefaults = { ...this.defaults };
    if (input.defaultMaxSteps !== undefined) {
      if (
        typeof input.defaultMaxSteps !== "number" ||
        !Number.isInteger(input.defaultMaxSteps) ||
        input.defaultMaxSteps < 1 ||
        input.defaultMaxSteps > 50
      ) {
        throw new HttpError(422, "INVALID_INPUT", "defaultMaxSteps must be 1..50");
      }
      nextDefaults.maxSteps = input.defaultMaxSteps;
    }
    if (input.defaultMaxToolCalls !== undefined) {
      if (
        typeof input.defaultMaxToolCalls !== "number" ||
        !Number.isInteger(input.defaultMaxToolCalls) ||
        input.defaultMaxToolCalls < 0 ||
        input.defaultMaxToolCalls > 200
      ) {
        throw new HttpError(422, "INVALID_INPUT", "defaultMaxToolCalls must be 0..200");
      }
      nextDefaults.maxToolCalls = input.defaultMaxToolCalls;
    }
    if (input.defaultWorkspace !== undefined) {
      try {
        nextDefaults.workspace = await resolveWorkspace(input.defaultWorkspace);
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_WORKSPACE",
          error instanceof Error ? error.message : "invalid workspace",
        );
      }
    }
    if (input.hostName !== undefined) {
      if (typeof input.hostName !== "string" || !input.hostName.trim() || input.hostName.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "hostName must be 1..40 chars");
      }
      nextDefaults.hostName = input.hostName.trim();
    }

    const modelsChanged = JSON.stringify(nextModels) !== JSON.stringify(this.models);
    const previousModel = this.model;
    this.models = nextModels;
    this.model = nextModel;
    this.defaults = nextDefaults;

    if (modelsChanged) {
      this.rebuildAllRuntimes();
    } else {
      this.metaHarness.runtime.setModel(this.modelEntry(this.model).model);
    }

    if (nextModel !== previousModel) {
      for (const state of this.states.values()) {
        if (state.profile.model !== previousModel) continue;
        state.profile.model = nextModel;
        await state.botSettings.save(state.profile).catch(() => undefined);
      }
      this.rebuildAllRuntimes();
    }

    await this.settings.save({
      schemaVersion: 2,
      models: this.models,
      model: this.model,
      defaultMaxSteps: this.defaults.maxSteps,
      defaultMaxToolCalls: this.defaults.maxToolCalls,
      defaultWorkspace: this.defaults.workspace,
      hostName: this.defaults.hostName,
    });
    return this.settingsView();
  }

  /** 每 Bot 设置：名字、工作目录、选用模型、人格 */
  async updateBotSettings(
    botId: string,
    input: {
      name?: unknown;
      workspace?: unknown;
      model?: unknown;
      soul?: unknown;
      maxSteps?: unknown;
      maxToolCalls?: unknown;
      enabledTools?: unknown;
    },
  ): Promise<BotSettingsView> {
    const state = await this.ensureState(botId);
    this.assertCompatBot(botId, state.kind);
    const profile = { ...state.profile };
    let soulChanged = false;

    if (input.soul !== undefined) {
      if (typeof input.soul !== "string") {
        throw new HttpError(422, "INVALID_INPUT", "soul must be a string");
      }
      const definition = (await this.registry.get(botId)) ?? { name: profile.name, id: botId };
      try {
        await this.registry.writeSoul(botId, input.soul);
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          error instanceof Error ? error.message : "invalid soul",
        );
      }
      await this.loadIdentity(botId);
      // definition 可能已被 readSoul 生成
      void definition;
      soulChanged = true;
    }

    if (input.name !== undefined) {
      if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "name must be a non-empty string");
      }
      profile.name = normalizeName(input.name, profile.name);
    }

    if (input.model !== undefined) {
      if (typeof input.model !== "string" || !input.model.trim() || input.model.trim().length > 120) {
        throw new HttpError(422, "INVALID_INPUT", "model must be a non-empty string");
      }
      const model = input.model.trim();
      if (!this.models.some((entry) => entry.name === model)) {
        throw new HttpError(422, "INVALID_INPUT", "model is not in the configured models");
      }
      profile.model = model;
    }

    let limitsChanged = false;
    if (input.maxSteps !== undefined) {
      if (
        typeof input.maxSteps !== "number" ||
        !Number.isInteger(input.maxSteps) ||
        input.maxSteps < 1 ||
        input.maxSteps > 50
      ) {
        throw new HttpError(422, "INVALID_INPUT", "maxSteps must be an integer between 1 and 50");
      }
      limitsChanged = limitsChanged || input.maxSteps !== profile.maxSteps;
      profile.maxSteps = input.maxSteps;
    }
    if (input.maxToolCalls !== undefined) {
      if (
        typeof input.maxToolCalls !== "number" ||
        !Number.isInteger(input.maxToolCalls) ||
        input.maxToolCalls < 0 ||
        input.maxToolCalls > 200
      ) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          "maxToolCalls must be an integer between 0 and 200",
        );
      }
      limitsChanged = limitsChanged || input.maxToolCalls !== profile.maxToolCalls;
      profile.maxToolCalls = input.maxToolCalls;
    }

    let toolsChanged = false;
    if (input.enabledTools !== undefined) {
      if (!Array.isArray(input.enabledTools) || input.enabledTools.some((n) => typeof n !== "string")) {
        throw new HttpError(422, "INVALID_INPUT", "enabledTools must be a string array");
      }
      const available = new Set(this.availableToolsFor(botId).map((tool) => tool.name));
      const next = input.enabledTools.filter((name): name is string => available.has(name));
      const current =
        profile.enabledTools ?? this.availableToolsFor(botId).map((tool) => tool.name);
      toolsChanged =
        next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledTools = next;
    }

    let workspaceChanged = false;
    if (input.workspace !== undefined) {
      let nextWorkspace: string;
      try {
        nextWorkspace = await resolveWorkspace(input.workspace);
      } catch (error) {
        throw new HttpError(
          422,
          "INVALID_WORKSPACE",
          error instanceof Error ? error.message : "invalid workspace",
        );
      }
      workspaceChanged = nextWorkspace !== profile.workspace;
      if (workspaceChanged && state.record.turns.some((turn) => turn.status === "running")) {
        throw new HttpError(409, "TURN_BUSY", "cannot change workspace while a turn is running");
      }
      profile.workspace = nextWorkspace;
    }

    const nameChanged = profile.name !== state.profile.name;
    const modelChanged = profile.model !== state.profile.model;
    state.profile = profile;
    if (workspaceChanged || soulChanged || limitsChanged || toolsChanged || modelChanged) {
      const messages = state.record.messages;
      const summary = state.record.summary;
      state.runtime = this.createRuntime(
        botId,
        state.kind,
        profile.workspace,
        profile.model,
        profile.maxSteps,
        profile.maxToolCalls,
        profile.enabledTools,
      );
      state.runtime.restoreMessages(messages);
      state.runtime.setContextSummary(summary);
      state.runtime.setSessionState(
        state.sessionState ? formatSessionState(state.sessionState) : undefined,
      );
      state.runtime.setPersistentFacts(this.factsPromptFor(state));
    }
    await state.botSettings.save(profile);

    if (nameChanged) {
      this.broadcast(state, (seq) => ({
        type: "conversation",
        conversation: this.metaOf(state),
        activeTurn: state.record.turns.find((turn) => turn.status === "running") ?? null,
        lastSeq: state.seq,
        epoch: this.epoch,
        seq,
      }));
    }
    return this.botSettingsView(botId);
  }

  async vaultPut(input: {
    label?: unknown;
    secret?: unknown;
    ownerBotId?: unknown;
    allowedHosts?: unknown;
  }): Promise<VaultItemView> {
    try {
      return await this.vault.put({
        label: typeof input.label === "string" ? input.label : "",
        secret: typeof input.secret === "string" ? input.secret : "",
        ownerBotId:
          typeof input.ownerBotId === "string" && input.ownerBotId.trim()
            ? input.ownerBotId.trim()
            : undefined,
        allowedHosts: Array.isArray(input.allowedHosts)
          ? input.allowedHosts.filter((host): host is string => typeof host === "string")
          : undefined,
      });
    } catch (error) {
      throw new HttpError(
        422,
        "VAULT_INVALID",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async vaultList(): Promise<{ items: VaultItemView[] }> {
    return { items: await this.vault.list() };
  }

  async vaultRemove(id: string): Promise<{ removed: true }> {
    const removed = await this.vault.remove(id);
    if (!removed) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    return { removed: true };
  }

  private proposalView(record: FactProposalRecord): FactProposalView {
    const view: FactProposalView = { ...record };
    delete (view as { schemaVersion?: number }).schemaVersion;
    return view;
  }

  async factProposalList(
    filter: { status?: string; taskId?: string; limit?: number } = {},
  ): Promise<{ proposals: FactProposalView[]; pendingCount: number }> {
    const status =
      filter.status === "pending" ||
      filter.status === "accepted" ||
      filter.status === "rejected"
        ? (filter.status as FactProposalStatus)
        : undefined;
    if (filter.status && !status) {
      throw new HttpError(422, "INVALID_INPUT", "invalid proposal status: " + filter.status);
    }
    const records = await this.factProposals.list({
      status,
      taskId: filter.taskId,
      limit: filter.limit,
    });
    return {
      proposals: records.map((record) => this.proposalView(record)),
      pendingCount: await this.factProposals.pendingCount(),
    };
  }

  /** 接受事实建议：冲突默认拒绝，显式 replace 才覆盖并保留旧版审计 */
  async acceptFactProposal(
    id: string,
    input: { replace?: boolean; note?: string } = {},
  ): Promise<FactProposalView> {
    const proposal = await this.factProposals.get(id);
    if (!proposal) throw new HttpError(404, "FACT_PROPOSAL_NOT_FOUND", "proposal not found");
    if (proposal.status !== "pending") {
      throw new HttpError(
        409,
        "FACT_PROPOSAL_NOT_PENDING",
        "proposal is already " + proposal.status,
      );
    }
    const state = await this.ensureState(proposal.targetBotId);
    const active = await this.facts.active(proposal.targetBotId);
    const conflict = active.find(
      (fact) => fact.key === proposal.key && fact.body !== proposal.value,
    );
    if (conflict && input.replace !== true) {
      throw new HttpError(
        409,
        "FACT_CONFLICT",
        "existing fact " + conflict.id + " has a different value; retry with replace=true",
      );
    }
    let recorded: Awaited<ReturnType<FactStore["record"]>>;
    try {
      recorded = await this.facts.record(proposal.targetBotId, {
        key: proposal.key,
        body: proposal.value,
        volatility: "persistent",
        source: "inferred",
        evidenceIds: [proposal.taskId, proposal.id],
        observedAt: proposal.createdAt,
      });
    } catch (error) {
      if (error instanceof SecretDetectedError) {
        throw new HttpError(422, "SECRET_DETECTED", error.message);
      }
      throw error;
    }
    const updated = await this.factProposals.accept(id, {
      factId: recorded.fact.id,
      note:
        conflict && input.replace === true
          ? "replaced existing fact " + conflict.id
          : input.note,
    });
    await this.refreshFactInjection(state).catch((error) => {
      this.logger?.({
        event: "web.fact_proposal.refresh_error",
        proposalId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    this.broadcastHost({
      type: "proposal.changed",
      id,
      action: "accepted",
    });
    this.logger?.({
      event: "web.fact_proposal.accepted",
      proposalId: id,
      key: proposal.key,
      targetBotId: proposal.targetBotId,
      replaced: Boolean(conflict && input.replace === true),
    });
    return this.proposalView(updated);
  }

  async rejectFactProposal(id: string, note?: string): Promise<FactProposalView> {
    try {
      const updated = await this.factProposals.reject(id, note);
      this.broadcastHost({
        type: "proposal.changed",
        id,
        action: "rejected",
      });
      return this.proposalView(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("FACT_PROPOSAL_NOT_FOUND")) {
        throw new HttpError(404, "FACT_PROPOSAL_NOT_FOUND", "proposal not found");
      }
      if (message.startsWith("FACT_PROPOSAL_NOT_PENDING")) {
        throw new HttpError(409, "FACT_PROPOSAL_NOT_PENDING", message);
      }
      throw error;
    }
  }

  async taskViews(
    filter: { status?: string; assigneeId?: string; limit?: number } = {},
  ): Promise<TaskView[]> {
    const allowed: TaskStatus[] = [
      "draft",
      "assigned",
      "running",
      "needs_user",
      "succeeded",
      "failed",
      "cancelled",
    ];
    let status: TaskStatus | undefined;
    if (filter.status) {
      if (!allowed.includes(filter.status as TaskStatus)) {
        throw new HttpError(422, "INVALID_INPUT", "invalid task status: " + filter.status);
      }
      status = filter.status as TaskStatus;
    }
    const records = await this.tasks.list({
      status,
      assigneeId: filter.assigneeId,
      limit: filter.limit,
    });
    return records.map(taskView);
  }

  async taskView(taskId: string): Promise<TaskView> {
    const record = await this.tasks.get(taskId);
    if (!record) throw new HttpError(404, "TASK_NOT_FOUND", "task not found");
    return taskView(record);
  }

  async snapshot(botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> {
    const state = await this.ensureState(botId);
    this.assertCompatBot(botId, state.kind);
    const completed = state.record.turns.filter((turn) => turn.status !== "running");
    let end = completed.length;
    if (before) {
      const index = completed.findIndex((turn) => turn.id === before);
      if (index >= 0) end = index;
    }
    const size = Math.max(1, Math.min(limit, 200));
    const start = Math.max(0, end - size);
    const turns = completed.slice(start, end);
    const activeTurn = state.record.turns.find((turn) => turn.status === "running") ?? null;
    return {
      conversation: this.metaOf(state),
      turns,
      activeTurn,
      lastSeq: state.seq,
      epoch: this.epoch,
      hasMore: start > 0,
      nextBefore: start > 0 ? turns[0]?.id : undefined,
    };
  }

  /** 解析消息里的 @提及：按名字/id/别名匹配其他 Bot；无匹配返回 null */
  async resolveMention(botId: string, text: string): Promise<BotDefinition | null> {
    const mention = /(?:^|\s)@([^\s@]+)/.exec(text);
    if (!mention) return null;
    const token = mention[1].toLowerCase();
    for (const state of this.states.values()) {
      if (state.record.botId === botId) continue;
      const definition = await this.registry.get(state.record.botId);
      if (!definition || definition.status !== "active" || definition.kind === "sub") continue;
      const name = definition.name.toLowerCase();
      const alias = definition.alias?.toLowerCase();
      if (name === token || definition.id.toLowerCase() === token || alias === token) {
        return definition;
      }
    }
    return null;
  }

  /**
   * @ 提及转发：消息在发起方对话里留一条影子 Turn（用户界面可见），
   * 实际由目标 Bot 执行；目标完成后回复回填到影子 Turn。
   */
  async forwardTurn(
    fromBotId: string,
    targetId: string,
    input: string,
    clientTurnId: string,
  ): Promise<StartTurnResult> {
    if (!this.compat.mentions || !this.compat.multiMain) {
      throw new HttpError(
        403,
        "COMPAT_DISABLED",
        "旧 @ 提及转发已关闭；默认由主助手用 task_assign 分派。需要时在配置 compat.mentions 与 compat.multiMain 中开启。",
      );
    }
    const from = await this.ensureState(fromBotId);
    const target = await this.ensureState(targetId);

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
    if (from.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
    }
    if (target.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_BUSY", "target bot is already running a turn");
    }
    if (this.countRunningTurns() >= MAX_RUNNING_TURNS) {
      throw new HttpError(429, "RATE_LIMITED", "global turn concurrency limit reached", false, 5);
    }
    this.preemptConsolidation(target);
    await this.maybeCheckpoint(target);
    await this.maybeCompact(target);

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
    from.record.status = "running";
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
      ts: now,
      seq,
    }));
    this.broadcastHost({ type: "bot.changed", id: fromBotId, action: "turn.started" });

    try {
      const started = await this.startTurn(targetId, input, clientTurnId, {
        forwardedBy: fromBotId,
      });
      this.pendingForwards.set(started.turnId, { fromBotId, fromTurnId: turnId });
      return { turnId, deliveredTo: targetId };
    } catch (error) {
      shadow.status = "failed";
      shadow.endedAt = Date.now();
      shadow.errorCode = "FORWARD_FAILED";
      if (shadow.assistant) shadow.assistant.deliveryStatus = "failed";
      from.record.clientTurns[clientTurnId] = { turnId, status: "failed", retryable: false };
      from.record.status = "failed";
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
  }

  /** 目标 Bot 的 Turn 终态后，把回复回填到发起方的影子 Turn */
  private async completeForward(targetTurn: TurnView): Promise<void> {
    const pending = this.pendingForwards.get(targetTurn.id);
    if (!pending) return;
    this.pendingForwards.delete(targetTurn.id);
    const from = this.states.get(pending.fromBotId);
    if (!from) return;
    const shadow = from.record.turns.find((turn) => turn.id === pending.fromTurnId);
    if (!shadow || shadow.status !== "running") return;
    shadow.status = targetTurn.status;
    shadow.endedAt = targetTurn.endedAt ?? Date.now();
    if (shadow.assistant) {
      shadow.assistant.content =
        targetTurn.status === "done"
          ? await this.summarizeDelegation(from, shadow, targetTurn)
          : (targetTurn.assistant?.content ?? "");
      shadow.assistant.deliveryStatus =
        targetTurn.status === "done" ? "delivered" : "failed";
    }
    if (targetTurn.errorCode) shadow.errorCode = targetTurn.errorCode;
    if (targetTurn.retryable !== undefined) shadow.retryable = targetTurn.retryable;
    from.record.clientTurns[shadow.clientTurnId] = {
      turnId: shadow.id,
      status: shadow.status,
      retryable: shadow.retryable,
    };
    from.record.status =
      shadow.status === "done" ? "idle" : shadow.status === "aborted" ? "interrupted" : "failed";
    from.record.updatedAt = new Date().toISOString();
    await this.saveNow(from);
    await this.appendTurnEnd(from, shadow);
    this.broadcastHost({ type: "bot.changed", id: from.record.botId, action: "turn.ended" });
    this.broadcast(from, (seq) => ({
      type: "turn.end",
      turnId: shadow.id,
      status: shadow.status,
      errorCode: shadow.errorCode,
      seq,
    }));
  }

  /**
   * 委托结果浓缩：用来源 Bot 的模型做一次隔离调用，只返回结论（2–3 句）。
   * 不写入任何对话历史；失败或空结果时退回原文前几行。
   */
  private async summarizeDelegation(
    from: ConversationState,
    shadow: TurnView,
    targetTurn: TurnView,
  ): Promise<string> {
    const result = (targetTurn.assistant?.content ?? "").trim();
    const fallback =
      result
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join("\n")
        .slice(0, 240) || "已完成";
    if (!result) return fallback;
    try {
      let text = "";
      const entry = this.modelEntry(from.profile.model);
      for await (const event of this.providerFor(entry).complete({
        model: entry.model,
        messages: [
          {
            role: "system",
            content:
              "你负责把一次跨 Bot 委托的结果浓缩成 2–3 句话，供用户在主对话中快速浏览。" +
              "只给结论和关键数字，不要客套、不要列表、不要重复委托内容，最长 120 字，使用用户的语言。" +
              "如果结果失败或无法判断，就直说没有拿到有效结果。",
          },
          {
            role: "user",
            content:
              "委托内容：\n" +
              shadow.user.content.slice(0, 2_000) +
              "\n\n对方回复：\n" +
              result.slice(0, 8_000),
          },
        ],
        tools: [],
        maxTokens: 300,
      })) {
        if (event.type === "text") text += event.delta;
      }
      const summary = text.trim();
      return summary ? summary.slice(0, 600) : fallback;
    } catch {
      return fallback;
    }
  }

  /** 浏览器附件：写入 Bot workspace 的 .hl/uploads/<date>/，Agent 可用文件工具直接读 */
  async saveUpload(
    botId: string,
    name: string,
    mime: string,
    data: Buffer,
  ): Promise<AttachmentView> {
    const state = await this.ensureState(botId);
    if (data.length === 0 || data.length > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, "UPLOAD_TOO_LARGE", "attachment must be 1..50 MB");
    }
    const original =
      path.basename(typeof name === "string" ? name : "file").slice(0, 120) || "file";
    const ext = path.extname(original).toLowerCase();
    const safeExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : "";
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(state.profile.workspace, ".hl", "uploads", day);
    await mkdir(dir, { recursive: true });
    const workspaceReal = await realpath(state.profile.workspace).catch(() =>
      path.resolve(state.profile.workspace),
    );
    const dirReal = await realpath(dir).catch(() => null);
    if (!dirReal || !dirReal.startsWith(workspaceReal + path.sep)) {
      throw new HttpError(422, "INVALID_WORKSPACE", "upload directory escapes workspace");
    }
    const id = "att-" + randomUUID();
    await writeFile(path.join(dir, id + safeExt), data, { mode: 0o600 });
    const normalizedMime =
      typeof mime === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(mime)
        ? mime.slice(0, 120)
        : "application/octet-stream";
    return {
      id,
      name: original,
      mime: normalizedMime,
      size: data.length,
      path: [".hl", "uploads", day, id + safeExt].join("/"),
    };
  }

  /** 读取已上传附件（仅 .hl/uploads 下、host 生成的文件名） */
  async readUpload(
    botId: string,
    relative: string,
  ): Promise<{ data: Buffer; mime: string }> {
    const state = await this.ensureState(botId);
    const rel = typeof relative === "string" ? relative : "";
    if (!UPLOAD_PATH.test(rel)) {
      throw new HttpError(404, "NOT_FOUND", "attachment not found");
    }
    const file = path.resolve(state.profile.workspace, rel);
    const workspaceReal = await realpath(state.profile.workspace).catch(() =>
      path.resolve(state.profile.workspace),
    );
    const real = await realpath(file).catch(() => null);
    if (!real || !real.startsWith(workspaceReal + path.sep)) {
      throw new HttpError(404, "NOT_FOUND", "attachment not found");
    }
    const data = await readFile(real).catch(() => null);
    if (!data) throw new HttpError(404, "NOT_FOUND", "attachment not found");
    return { data, mime: mimeForPath(real) };
  }

  /** 校验客户端回传的附件：路径只能落在本 Bot workspace 的 .hl/uploads 下 */
  private async normalizeAttachments(
    botId: string,
    raw: unknown,
  ): Promise<AttachmentView[]> {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new HttpError(422, "INVALID_INPUT", "attachments must be an array");
    }
    if (raw.length > MAX_ATTACHMENTS) {
      throw new HttpError(422, "INVALID_INPUT", "too many attachments");
    }
    if (raw.length === 0) return [];
    const state = await this.ensureState(botId);
    const root = path.resolve(state.profile.workspace) + path.sep;
    const out: AttachmentView[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") {
        throw new HttpError(422, "INVALID_ATTACHMENT", "invalid attachment");
      }
      const entry = item as Record<string, unknown>;
      const rel = typeof entry.path === "string" ? entry.path : "";
      if (!UPLOAD_PATH.test(rel)) {
        throw new HttpError(422, "INVALID_ATTACHMENT", "invalid attachment path");
      }
      const absolute = path.resolve(state.profile.workspace, rel);
      if (!absolute.startsWith(root)) {
        throw new HttpError(422, "INVALID_ATTACHMENT", "invalid attachment path");
      }
      const info = await stat(absolute).catch(() => null);
      if (!info?.isFile() || info.size > MAX_UPLOAD_BYTES) {
        throw new HttpError(422, "INVALID_ATTACHMENT", "attachment not found");
      }
      const name =
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim().slice(0, 120)
          : path.basename(rel);
      const mime =
        typeof entry.mime === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(entry.mime)
          ? entry.mime.slice(0, 120)
          : "application/octet-stream";
      out.push({
        id:
          typeof entry.id === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(entry.id)
            ? entry.id
            : path.basename(rel, path.extname(rel)),
        name,
        mime,
        size: info.size,
        path: rel,
      });
    }
    return out;
  }

  async startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options: {
      forwardedBy?: string;
      attachments?: unknown;
      taskId?: string;
      internal?: boolean;
    } = {},
  ): Promise<StartTurnResult> {
    const state = await this.ensureState(botId);
    this.assertCompatBot(botId, state.kind);
    if (state.kind === "sub" && !options.taskId) {
      throw new HttpError(
        403,
        "BOT_NOT_USER_FACING",
        "specialist bots cannot be addressed directly",
      );
    }
    const text = typeof input === "string" ? input.trim() : "";
    const attachments = await this.normalizeAttachments(botId, options.attachments);
    if ((!text && attachments.length === 0) || text.length > MAX_INPUT) {
      throw new HttpError(422, "INVALID_INPUT", "input must be 1.." + MAX_INPUT + " characters");
    }
    if (!clientTurnId || clientTurnId.length > MAX_CLIENT_TURN_ID) {
      throw new HttpError(422, "INVALID_INPUT", "clientTurnId is required");
    }

    const existing = state.record.clientTurns[clientTurnId];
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

    let taskScope: MemoryScope | undefined;
    if (options.taskId) {
      const task = await this.tasks.get(options.taskId);
      if (!task) throw new HttpError(404, "TASK_NOT_FOUND", "task not found");
      taskScope = task.brief.memoryScope;
      if (task.brief.assigneeId !== botId) {
        throw new HttpError(409, "TASK_ASSIGNEE_MISMATCH", "task belongs to another specialist");
      }
      if (task.status !== "assigned" && task.status !== "needs_user") {
        throw new HttpError(409, "TASK_NOT_ASSIGNABLE", "task is not assignable: " + task.status);
      }
    }

    if (state.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
    }
    if (this.countRunningTurns() >= MAX_RUNNING_TURNS) {
      throw new HttpError(429, "RATE_LIMITED", "global turn concurrency limit reached", false, 5);
    }

    this.preemptConsolidation(state);
    await this.maybeCheckpoint(state);
    await this.maybeCompact(state);

    const now = Date.now();
    const turnId = "turn-" + randomUUID();
    if (options.taskId) {
      await this.tasks.startAttempt(options.taskId, turnId);
      this.botTasks.set(botId, options.taskId);
      this.botTaskAccess.set(botId, {
        taskId: options.taskId,
        memoryScope: taskScope ?? { readKeys: [], writeKeys: [], privateNotes: true },
      });
    } else {
      this.botTaskAccess.delete(botId);
    }
    const turn: TurnView = {
      id: turnId,
      botId,
      clientTurnId,
      status: "running",
      forwardedBy: options.forwardedBy,
      internal: options.internal,
      taskId: options.taskId,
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
    state.record.clientTurns[clientTurnId] = { turnId, status: "running" };
    state.record.status = "running";
    state.record.updatedAt = new Date().toISOString();
    state.activeTurnId = turnId;
    const baseMessages = state.runtime.snapshotMessages();
    const controller = new AbortController();
    state.activeController = controller;
    await this.store
      .appendLog(botId, {
        type: "turn.start",
        at: now,
        turnId,
        clientTurnId,
        user: turn.user,
      })
      .catch((error) => {
        this.logger?.({
          event: "web.log.error",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({
      type: "turn.start",
      turnId,
      clientTurnId,
      userContent: text,
      userAttachments: attachments.length ? attachments : undefined,
      ts: now,
      seq,
    }));

    state.runtime.setPersistentFacts(this.factsPromptFor(state));
    state.activeRun = this.runTurn(
      state,
      turn,
      text + attachmentManifest(attachments),
      baseMessages,
      controller,
    );
    this.broadcastHost({
      type: "bot.changed",
      id: botId,
      action: "turn.started",
    });
    return { turnId };
  }

  async cancel(botId: string): Promise<string> {
    const state = await this.ensureState(botId);
    const turn = state.record.turns.find((entry) => entry.status === "running");
    if (!turn || !state.activeController) {
      throw new HttpError(409, "TURN_BUSY", "no running turn");
    }
    state.activeController.abort();
    return turn.id;
  }

  async subscribe(
    botId: string,
    after: number | undefined,
    send: (event: ServerEvent) => void,
  ): Promise<() => void> {
    const state = await this.ensureState(botId);
    send({
      type: "conversation",
      conversation: this.metaOf(state),
      activeTurn: state.record.turns.find((turn) => turn.status === "running") ?? null,
      lastSeq: state.seq,
      epoch: this.epoch,
    });
    if (after !== undefined && Number.isFinite(after)) {
      for (const event of state.ring) {
        if (eventSeq(event) > after) send(event);
      }
    }
    state.subscribers.add(send);
    return () => {
      state.subscribers.delete(send);
    };
  }

  async toolOutput(botId: string, callId: string): Promise<string | null> {
    const state = await this.ensureState(botId);
    return this.store.readToolOutput(state.record.botId, callId);
  }

  /** Git Memory：commit 历史 */
  /** 记忆面板：事实（含已撤销）+ 待整合数量 */
  async memoryFacts(botId: string) {
    await this.ensureState(botId);
    const [facts, pending] = await Promise.all([
      this.facts.list(botId),
      this.consolidation.list(botId),
    ]);
    return { facts, pendingCount: pending.length };
  }

  /** 记忆面板：情景时间线（最新在前） */
  async memoryEpisodes(botId: string, limit = 50) {
    await this.ensureState(botId);
    const episodes = await this.episodes.list(botId);
    const size = Math.max(1, Math.min(Math.trunc(limit) || 50, 200));
    return { episodes: episodes.slice().reverse().slice(0, size) };
  }

  /** 手动修改事实：同键写入新版本，旧条自动撤销 */
  async updateFact(botId: string, factId: string, rawBody: unknown) {
    const state = await this.ensureState(botId);
    const body = typeof rawBody === "string" ? rawBody.trim() : "";
    if (!body || body.length > 800) {
      throw new HttpError(422, "INVALID_INPUT", "body must be 1..800 characters");
    }
    const facts = await this.facts.list(botId);
    const fact = facts.find((entry) => entry.id === factId);
    if (!fact) throw new HttpError(404, "FACT_NOT_FOUND", "fact not found");
    if (fact.status !== "active") {
      throw new HttpError(409, "FACT_SUPERSEDED", "fact is already superseded");
    }
    await this.facts.record(botId, {
      key: fact.key,
      body,
      volatility: fact.volatility,
      source: "user_explicit",
      evidenceIds: [...fact.evidenceIds.slice(0, 5), "ui:edit"],
      observedAt: new Date().toISOString(),
    });
    await this.refreshFactInjection(state);
    return this.memoryFacts(botId);
  }

  /** 遗忘事实：旧条标 superseded 并写 validTo，不再注入 */
  async forgetFact(botId: string, factId: string) {
    const state = await this.ensureState(botId);
    const retired = await this.facts.retire(botId, factId);
    if (!retired) throw new HttpError(404, "FACT_NOT_FOUND", "active fact not found");
    await this.refreshFactInjection(state);
    return this.memoryFacts(botId);
  }

  private async refreshFactInjection(state: ConversationState): Promise<void> {
    state.facts = await this.facts.active(state.record.botId);
    state.runtime.setPersistentFacts(this.factsPromptFor(state));
    await this.syncMemoryProjection(state);
  }

  async memoryLog(botId: string, limit?: number) {
    await this.ensureState(botId);
    return this.memory.log(botId, limit);
  }

  /** Git Memory：单次提交 diff */
  async memoryShow(botId: string, hash: string): Promise<string> {
    await this.ensureState(botId);
    return this.memory.show(botId, hash);
  }

  async close(): Promise<void> {
    await this.mcp.close().catch(() => undefined);
    const states = [...this.states.values()];
    const runs = states
      .map((state) => state.activeRun)
      .filter((run): run is Promise<void> => run !== null);
    for (const state of states) {
      state.activeController?.abort();
      state.consolidationController?.abort();
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      if (state.consolidationTimer) {
        clearTimeout(state.consolidationTimer);
        state.consolidationTimer = null;
      }
    }
    const consolidations = states
      .map((state) => state.consolidation)
      .filter((task): task is Promise<void> => task !== null);
    await Promise.all([...runs, ...consolidations].map((task) => task.catch(() => undefined)));
    for (const state of states) {
      await state.saveChain.catch(() => undefined);
    }
  }

  /**
   * 工作窗口预算到 20%/45%/70% 时，用 Writer 增量更新会话状态。
   * 只写当前事务，不与主对话抢同一次调用；失败不推进游标，下轮重试。
   */
  private async maybeCheckpoint(state: ConversationState): Promise<void> {
    const total = messagesChars(state.record.messages);
    const ratio = total / Math.max(1, this.maxContextChars);
    const cursor = state.record.checkpoint ?? { covered: 0, fired: [] };
    const crossed = CHECKPOINT_RATIOS.filter(
      (threshold) => ratio >= threshold && !cursor.fired.includes(threshold),
    );
    if (crossed.length === 0) return;

    const body = state.record.messages.filter((message) => message.role !== "system");
    const covered = Math.min(cursor.covered, body.length);
    const fresh = body.slice(covered);
    const fired = [...cursor.fired, ...crossed].sort((a, b) => a - b);
    if (fresh.length === 0) {
      state.record.checkpoint = { covered, fired };
      this.scheduleSave(state);
      return;
    }

    const entry = this.modelEntry(state.profile.model);
    try {
      const next = await updateSessionState(
        this.providerFor(entry),
        entry.model,
        state.sessionState,
        fresh,
        AbortSignal.timeout(60_000),
      );
      state.sessionState = next;
      state.runtime.setSessionState(formatSessionState(next));
      await this.sessionState.write(state.record.botId, next);
      state.record.checkpoint = { covered: body.length, fired };
      this.scheduleSave(state);
      this.logger?.({
        event: "web.session_state.checkpoint",
        botId: state.record.botId,
        ratio,
        covered: body.length,
        fired,
      });
    } catch (error) {
      this.logger?.({
        event: "web.session_state.error",
        botId: state.record.botId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 超预算时把最早的整轮压成摘要，保留最近 35% 的原文 */
  private async maybeCompact(state: ConversationState): Promise<void> {
    const before = messagesChars(state.record.messages);
    if (before < this.compactAt) return;
    const plan = planCompaction(state.record.messages, this.keepChars);
    if (!plan) return;
    const system =
      state.record.messages[0]?.role === "system" ? state.record.messages[0] : undefined;
    try {
      const summary = await summarizeHistory(
        this.provider,
        this.model,
        state.record.summary ?? "",
        plan.head,
        AbortSignal.timeout(60_000),
      );
      state.record.summary = summary;
      state.record.messages = system ? [system, ...plan.tail] : [...plan.tail];
      // 窗口换了，检查点游标从新窗口重新计数；会话状态本身保留
      state.record.checkpoint = { covered: 0, fired: [] };
      state.runtime.restoreMessages(state.record.messages);
      state.runtime.setContextSummary(summary);
      state.runtime.setSessionState(
        state.sessionState ? formatSessionState(state.sessionState) : undefined,
      );
      state.runtime.setPersistentFacts(this.factsPromptFor(state));
      await this.saveNow(state);
      this.logger?.({
        event: "web.conversation.compacted",
        botId: state.record.botId,
        before,
        after: messagesChars(state.record.messages),
        summaryChars: summary.length,
      });
    } catch (error) {
      this.logger?.({
        event: "web.conversation.compact_error",
        botId: state.record.botId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private broadcastHost(event: HostEvent): void {
    for (const subscriber of [...this.hostSubscribers]) {
      try {
        subscriber(event);
      } catch {
        this.hostSubscribers.delete(subscriber);
      }
    }
  }

  subscribeHostEvents(send: (event: HostEvent) => void): () => void {
    this.hostSubscribers.add(send);
    return () => {
      this.hostSubscribers.delete(send);
    };
  }

  async inboxView(): Promise<InboxView> {
    const entries = await this.inbox.list();
    const unread: Record<string, number> = {};
    let unreadTotal = 0;
    for (const entry of entries) {
      if (entry.read) continue;
      unread[entry.botId] = (unread[entry.botId] ?? 0) + 1;
      unreadTotal += 1;
    }
    const views: InboxEntryView[] = entries.map((entry) => ({
      ...entry,
      botName: this.states.get(entry.botId)?.profile.name,
    }));
    return { entries: views, unread, unreadTotal };
  }

  async markInboxRead(id?: string, botId?: string): Promise<InboxView> {
    if (id) {
      await this.inbox.markRead(id);
    } else {
      await this.inbox.markAllRead(botId);
    }
    await this.recomputeUnread();
    this.broadcastHost({ type: "inbox.changed", id: id ?? botId ?? "*", action: "read" });
    return this.inboxView();
  }

  /** Turn 结束时写入用户 Inbox：完成 → 回复；失败/中断 → 失败送达 */
  private async appendInboxTurnEnd(state: ConversationState, turn: TurnView): Promise<void> {
    if (turn.internal) return;
    const botName = state.profile.name;
    const isFailure = turn.status !== "done";
    const title = isFailure
      ? `${botName} 未能完成回复（${turn.errorCode ?? turn.status}）`
      : `${botName}：${(turn.assistant?.content ?? "").trim().split("\n")[0].slice(0, 60) || "已回复"}`;
    await this.inbox
      .append({
        id: "inbox-" + turn.id,
        botId: turn.botId,
        type: isFailure ? "failure" : "reply",
        title,
        turnId: turn.id,
        createdAt: turn.endedAt ?? Date.now(),
        read: false,
      })
      .catch(() => undefined);
    this.inboxUnread.set(turn.botId, (this.inboxUnread.get(turn.botId) ?? 0) + 1);
    this.broadcastHost({
      type: "inbox.changed",
      id: turn.botId,
      action: "appended",
    });
  }

  private countRunningTurns(): number {
    let count = 0;
    for (const state of this.states.values()) {
      if (state.record.turns.some((entry) => entry.status === "running")) count += 1;
    }
    return count;
  }

  /** 任务结果里的共享事实只入审核队列，不直接写入事实库 */
  private async enqueueTaskFactProposals(record: TaskRecord): Promise<void> {
    const facts = record.result?.factsToRemember;
    if (!facts?.length) return;
    for (const fact of facts) {
      try {
        const queued = await this.factProposals.enqueue({
          taskId: record.brief.taskId,
          proposerId: record.brief.assigneeId,
          targetBotId: DEFAULT_BOT_ID,
          key: fact.key,
          value: fact.value,
          evidence: fact.evidence,
          confidence: fact.confidence,
        });
        if (!queued.created) continue;
        this.broadcastHost({
          type: "proposal.changed",
          id: queued.record.id,
          action: "created",
        });
        this.logger?.({
          event: "web.fact_proposal.enqueued",
          proposalId: queued.record.id,
          taskId: record.brief.taskId,
          key: fact.key,
        });
      } catch (error) {
        this.logger?.({
          event: "web.fact_proposal.enqueue_error",
          taskId: record.brief.taskId,
          key: fact.key,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** 内部任务 Turn 收尾：task_report 未提交时由宿主合成结果，避免静默丢单 */
  private async completeTaskTurn(
    state: ConversationState,
    turn: TurnView,
    outcome: "done" | "failed" | "aborted",
    code?: string,
  ): Promise<void> {
    const taskId = turn.taskId;
    if (!taskId) return;
    try {
      const record = await this.tasks.get(taskId);
      if (!record || record.status !== "running") return;
      const text = (turn.assistant?.content ?? "").trim();
      if (outcome === "done") {
        await this.tasks.finish(taskId, {
          taskId,
          status: "succeeded",
          summary: (text || "专助手执行完毕但未返回文字结果").slice(0, 3_900),
          caveats: ["未按契约回报，结果由宿主从答复合成"],
        });
      } else {
        const reason = code ?? (outcome === "aborted" ? "ABORTED" : "TASK_TURN_FAILED");
        await this.tasks.finish(taskId, {
          taskId,
          status: "failed",
          summary: (
            "专助手执行未完成（" + reason + "）" + (text ? "；已完成部分：" + text : "")
          ).slice(0, 3_900),
          caveats: text ? ["失败前的输出已附在 summary"] : ["专助手未返回任何结果"],
        });
      }
      this.broadcastHost({ type: "task.changed", id: taskId, action: "result" });
    } catch (error) {
      if (error instanceof SecretDetectedError) {
        await this.tasks.interrupt(taskId, "SECRET_DETECTED").catch(() => undefined);
      }
      this.logger?.({
        event: "web.task.complete.error",
        botId: state.record.botId,
        turnId: turn.id,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runTurn(
    state: ConversationState,
    turn: TurnView,
    input: string,
    baseMessages: Message[],
    controller: AbortController,
  ): Promise<void> {
    let terminal = false;
    this.currentTurnIds.set(state.record.botId, turn.id);
    try {
      for await (const event of state.runtime.run(input, controller.signal)) {
        if (event.type === "tool_result" && event.result.content) {
          await this.store
            .writeToolOutput(turn.botId, event.call.id, event.result.content)
            .catch(() => undefined);
        }
        this.applyEvent(state, turn, event);
        if (event.type === "done") {
          terminal = true;
          const usage = event.usage;
          if (turn.assistant) turn.assistant.deliveryStatus = "delivered";
          if (usage) {
            state.record.usage.inputTokens += usage.inputTokens;
            state.record.usage.outputTokens += usage.outputTokens;
          }
          state.record.messages = state.runtime.snapshotMessages();
          // 在线只落待整合队列；提升事实与情景写入交给空闲 Worker
          await this.enqueueConsolidation(state, turn);
          await this.completeTaskTurn(state, turn, "done");
          turn.status = "done";
          turn.endedAt = Date.now();
          turn.usage = usage;
          state.record.status = "idle";
          state.record.updatedAt = new Date().toISOString();
          state.record.clientTurns[turn.clientTurnId] = { turnId: turn.id, status: "done" };
          state.activeTurnId = null;
          await this.saveNow(state);
          this.scheduleConsolidation(state);
          await this.appendTurnEnd(state, turn);
          await this.appendInboxTurnEnd(state, turn);
          await this.completeForward(turn);
          // Bot 可能在本 Turn 中更新了记忆文件
          await this.afterTurnMemory(state, turn);
          this.broadcastHost({
            type: "bot.changed",
            id: turn.botId,
            action: "turn.ended",
          });
          this.broadcast(state, (seq) => ({
            type: "turn.end",
            turnId: turn.id,
            status: "done",
            usage,
            seq,
          }));
          return;
        }
        if (event.type === "error") {
          terminal = true;
          await this.failTurn(
            state,
            turn,
            baseMessages,
            event.code ?? "PROVIDER_ERROR",
            event.message,
            event.retryable ?? false,
            controller.signal.aborted,
          );
          return;
        }
      }
      if (!terminal) {
        await this.failTurn(
          state,
          turn,
          baseMessages,
          "INTERNAL",
          "turn ended without a terminal event",
          false,
          controller.signal.aborted,
        );
      }
    } catch (error) {
      await this.failTurn(
        state,
        turn,
        baseMessages,
        controller.signal.aborted ? "ABORTED" : "INTERNAL",
        error instanceof Error ? error.message : String(error),
        false,
        controller.signal.aborted,
      );
    } finally {
      if (state.activeTurnId === turn.id) state.activeTurnId = null;
      state.activeController = null;
      state.activeRun = null;
      if (this.currentTurnIds.get(state.record.botId) === turn.id) {
        this.currentTurnIds.delete(state.record.botId);
      }
      if (turn.taskId && this.botTasks.get(turn.botId) === turn.taskId) {
        this.botTasks.delete(turn.botId);
      }
      if (turn.taskId && this.botTaskAccess.get(turn.botId)?.taskId === turn.taskId) {
        this.botTaskAccess.delete(turn.botId);
      }
    }
  }

  private async appendTurnEnd(state: ConversationState, turn: TurnView): Promise<void> {
    await this.store
      .appendLog(state.record.botId, { type: "turn.end", at: Date.now(), turn })
      .catch((error) => {
        this.logger?.({
          event: "web.log.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private applyEvent(state: ConversationState, turn: TurnView, event: RunEvent): void {
    if (event.type === "text" && turn.assistant) {
      turn.assistant.content += event.delta;
    } else if (event.type === "thinking" && turn.assistant) {
      turn.assistant.thinking = (turn.assistant.thinking ?? "") + event.delta;
    } else if (event.type === "tool_call") {
      turn.tools.push({
        callId: event.call.id,
        name: event.call.name,
        state: "running",
        summary: summarizeTool(event.call.name, event.call.arguments),
      });
    } else if (event.type === "tool_result") {
      const tool = turn.tools.find((entry) => entry.callId === event.call.id);
      if (tool) {
        tool.state = event.result.ok ? "done" : "error";
        tool.preview = preview(event.result.content);
        tool.errorCode = event.result.error?.code;
      }
    }
    this.scheduleSave(state);
    this.broadcast(state, (seq) => ({ type: "run", turnId: turn.id, event, seq }));
  }

  private async failTurn(
    state: ConversationState,
    turn: TurnView,
    baseMessages: Message[],
    code: string,
    message: string,
    retryable: boolean,
    aborted: boolean,
  ): Promise<void> {
    await this.completeTaskTurn(state, turn, aborted ? "aborted" : "failed", code);
    turn.status = aborted ? "aborted" : "failed";
    turn.endedAt = Date.now();
    turn.errorCode = code;
    turn.retryable = retryable;
    if (turn.assistant) turn.assistant.deliveryStatus = "failed";
    state.record.messages = baseMessages;
    state.runtime.restoreMessages(baseMessages);
    state.record.status = aborted ? "interrupted" : "failed";
    state.record.updatedAt = new Date().toISOString();
    state.record.clientTurns[turn.clientTurnId] = {
      turnId: turn.id,
      status: turn.status,
      retryable,
    };
    state.activeTurnId = null;
    await this.saveNow(state);
    await this.appendTurnEnd(state, turn);
    await this.appendInboxTurnEnd(state, turn);
    await this.completeForward(turn);
    this.broadcastHost({
      type: "bot.changed",
      id: turn.botId,
      action: "turn.ended",
    });
    this.broadcast(state, (seq) => ({
      type: "turn.end",
      turnId: turn.id,
      status: turn.status,
      errorCode: code,
      seq,
    }));
    if (!aborted) {
      this.logger?.({
        event: "web.turn.error",
        botId: state.record.botId,
        turnId: turn.id,
        code,
        message,
      });
    }
  }

  private broadcast(state: ConversationState, make: (seq: number) => ServerEvent): void {
    const seq = ++state.seq;
    const event = make(seq);
    state.ring.push(event);
    if (state.ring.length > MAX_RING) state.ring.shift();
    for (const subscriber of [...state.subscribers]) {
      try {
        subscriber(event);
      } catch {
        state.subscribers.delete(subscriber);
      }
    }
  }

  private scheduleSave(state: ConversationState): void {
    if (state.saveTimer) return;
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      void this.saveNow(state);
    }, 200);
    state.saveTimer.unref?.();
  }

  private saveNow(state: ConversationState): Promise<void> {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    state.saveChain = state.saveChain
      .then(() => this.store.save(state.record))
      .catch((error) => {
        this.logger?.({
          event: "web.store.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return state.saveChain;
  }
}

function eventSeq(event: ServerEvent): number {
  return "seq" in event ? event.seq : 0;
}

function summarizeTool(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (name === "bash" && typeof parsed.command === "string") {
      // 保留命令原始换行与完整内容（前端按代码块渲染）
      return parsed.command.trim().slice(0, 800);
    }
    for (const key of ["path", "query", "url", "name"]) {
      if (typeof parsed[key] === "string") return String(parsed[key]).slice(0, 300);
    }
  } catch {
    return args.slice(0, 120);
  }
  return "";
}

function preview(content: string): string {
  const lines = content.trim().split("\n");
  return lines.slice(0, 12).join("\n").slice(0, 4000);
}

function formatBytes(size: number): string {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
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
    "\n请使用 read / bash 工具按相对 workspace 路径读取这些文件。"
  );
}

function mimeForPath(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mov":
      return "video/quicktime";
    case ".m4v":
      return "video/x-m4v";
    case ".pdf":
      return "application/pdf";
    case ".txt":
    case ".md":
    case ".log":
      return "text/plain; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    default:
      // SVG/HTML 等可执行内容一律按二进制返回，避免被浏览器当作活动文档
      return "application/octet-stream";
  }
}
