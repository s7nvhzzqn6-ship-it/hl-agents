import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { createProvider, ProviderError } from "@hl/ai";
import type { ImageInput, Message, Provider, ReasoningEffort } from "@hl/ai";
import type { AgentRuntime, RunEvent, Tool, ToolResult } from "@hl/agent-core";
import {
  buildSystemPrompt,
  connectorHintText,
  createConnectorTools,
  createHarness,
  createSkillTools,
  loadConfig,
  McpManager,
  promptFingerprint,
} from "@hl/harness";
import {
  CodeAgentConfigStore,
  CodeAgentSessionStore,
  createCodeAgentTools,
  ensurePiMcpAdapter,
  piMcpAdapterEntry,
} from "@hl/code-agents";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import type { AppConfig, HarnessOptions, McpServerConfig } from "@hl/harness";
import type {
  CodeAgentCapabilitySettings,
  CodeAgentProvider,
  CodeAgentProviderView,
  CodeAgentSettings,
} from "@hl/protocol";
import type {
  AttachmentView,
  BotDetail,
  BotLastTurn,
  BotPhase,
  BotSettingsView,
  BotSummary,
  ConversationMeta,
  ConversationSnapshot,
  ContextUsageView,
  HostEvent,
  InboxEntryView,
  InboxView,
  ConnectorToolView,
  ConnectorView,
  MemoryScope,
  MessageView,
  NotificationChannel,
  NotificationDeliveryView,
  ScheduledTaskRunView,
  ServerEvent,
  SettingsView,
  SkillLibraryView,
  SkillSummaryView,
  SpecialistProfile,
  StartTurnResult,
  TaskStatus,
  TaskView,
  TurnView,
  WebMeta,
} from "@hl/protocol";
import { messageChars, messagesChars, planCompaction, summarizeHistory } from "./compact.ts";
import { SessionStateStore, formatSessionState, type SessionState } from "./session-state.ts";
import {
  FactStore,
  applyFactProjection,
  rankFactsForQuery,
  stripFactProjection,
  type FactRecord,
} from "./facts.ts";
import { extractFactProposals, hasRememberCue } from "./fact-extractor.ts";
import { EpisodeStore } from "./episodes.ts";
import { ConnectorLibrary } from "./connector-library.ts";
import { StablePromptCache, RetrievalCache } from "./context-cache.ts";
import { createHistorySearchTool } from "./history-tool.ts";
import { searchHistory } from "./history.ts";
import { ConsolidationStore, type ConsolidationItem } from "./consolidation.ts";
import { CHECKPOINT_RATIOS, updateSessionState } from "./session-writer.ts";
import { BotRegistry, DEFAULT_BOT_ID, type BotDefinition } from "./bots.ts";
import { MemoryStore } from "./memory.ts";
import {
  BotSettingsStore,
  isModelProvider,
  normalizeAvatar,
  SettingsStore,
  type BotSettings,
} from "./settings.ts";
import type { ModelEntry } from "./settings.ts";
import { ConversationStore, InboxStore, type ConversationRecord } from "./store.ts";
import {
  TaskStore,
  taskView,
  type TaskRecord,
} from "./tasks.ts";
import { ScheduledTaskStore, type ScheduledTaskRecord } from "./scheduled-tasks.ts";
import { WorkflowStore } from "./workflows.ts";
import { FileTriggerWatcher } from "./triggers/file-watcher.ts";
import { NotificationDispatcher } from "./notifications.ts";
import { filterFactsByScope, keyInScope, mergeSharedFacts } from "./memory-scope.ts";
import { FactProposalStore } from "./fact-proposals.ts";
import { PrivateNotesStore } from "./notes.ts";
import { KnowledgeStore } from "./knowledge.ts";
import { CredentialVault, hostAllowed } from "./vault.ts";
import { SecretDetectedError } from "./secrets.ts";
import { SkillLibrary } from "./skills.ts";
import { McpServerStore } from "./mcp-servers.ts";
import { HttpError } from "./manager/errors.ts";
import type { ConnectorCallInput } from "./connector-library.ts";
import { knowledgeApi, type KnowledgeApi } from "./manager/knowledge-api.ts";
import { vaultApi, type VaultApi } from "./manager/vault-api.ts";
import { skillsApi, type SkillsApi } from "./manager/skills-api.ts";
import { mcpApi, hasRunningTurn as mcpHasRunningTurn, reloadMcp as mcpReload, type McpApi } from "./manager/mcp-api.ts";
import { taskTools, type TaskTools } from "./manager/tools/task-tools.ts";
import { memoryTools, type MemoryTools } from "./manager/tools/memory-tools.ts";
import { knowledgeTools, type KnowledgeTools } from "./manager/tools/knowledge-tools.ts";
import { vaultTools, type VaultTools } from "./manager/tools/vault-tools.ts";
import { adminTools, type AdminTools } from "./manager/tools/admin-tools.ts";
import { scheduledApi, type ScheduledApi } from "./manager/scheduled-api.ts";
import { workflowApi, type WorkflowApi } from "./manager/workflow-api.ts";
import { connectorApi, type ConnectorApi } from "./manager/connector-api.ts";
import { codeAgentApi, type CodeAgentApi } from "./manager/code-agent-api.ts";
import { memoryApi, type MemoryApi } from "./manager/memory-api.ts";
import { uploadsApi, type UploadsApi } from "./manager/uploads.ts";
import { settingsApi, type SettingsApi } from "./manager/settings-api.ts";
import { historyApi, type HistoryApi } from "./manager/history-api.ts";
import { prepareAttachmentContent } from "./manager/attachment-content.ts";
export { MAX_UPLOAD_BYTES } from "./manager/uploads.ts";


const MAX_RING = 2000;
const MAX_INPUT = 32_000;
const RETRIEVAL_TTL_MS = 5 * 60 * 1000;
const HISTORY_CUE = /上次|之前|先前|记得|约定|截止|哪天|什么时候|说过|曾经|曾经问|历史|去年|上个月|上周|前几天|早先|此前/;

/** 从 mcp.<server>.<tool> 中取出 server 名 */
function mcpServerOf(toolName: string): string {
  const rest = toolName.startsWith("mcp.") ? toolName.slice(4) : toolName;
  const index = rest.indexOf(".");
  return index >= 0 ? rest.slice(0, index) : rest;
}

/** 常见 MCP 客户端配置位置；导入时只允许读这些文件 */
function defaultMcpImportPaths(): Array<{ path: string; label: string }> {
  const home = os.homedir();
  return [
    { path: path.join(home, ".config", "Claude", "claude_desktop_config.json"), label: "Claude Desktop" },
    {
      path: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      label: "Claude Desktop (macOS)",
    },
    { path: path.join(home, ".cursor", "mcp.json"), label: "Cursor" },
    { path: path.join(home, ".codebuddy", "mcp.json"), label: "CodeBuddy" },
    { path: path.join(home, ".codex", "mcp.json"), label: "Codex" },
  ];
}
const MAX_CLIENT_TURN_ID = 120;
/** 全局并发 Turn 上限；超出直接 429，不排队 */
const MAX_RUNNING_TURNS = 2;
/** 单个 Bot 同时挂起的异步委派上限 */
const MAX_PENDING_DELEGATIONS = 5;
/** 异步委派最长等待时间；超时后取消目标 Turn，并把失败结果回填到来源对话 */
const DELEGATION_TIMEOUT_MS = 10 * 60 * 1000;
const notificationDispatcher = new NotificationDispatcher();

type ConnectorToolPackage = {
  id: string;
  name: string;
  kind: "notify" | "stdio";
  tools: ConnectorToolView[];
};

export { HttpError } from "./manager/errors.ts";

interface ManagerOptions {
  config: AppConfig;
  provider: Provider;
  allowBash: boolean;
  /** 生产入口默认开启 destructive 工具审批；测试可关闭 */
  requireToolApproval?: boolean;
  store: ConversationStore;
  settings: SettingsStore;
  registry: BotRegistry;
  memory: MemoryStore;
  knowledge?: KnowledgeStore;
  inbox: InboxStore;
  sessionState: SessionStateStore;
  facts: FactStore;
  episodes: EpisodeStore;
  consolidation: ConsolidationStore;
  tasks: TaskStore;
  scheduledTasks: ScheduledTaskStore;
  workflows?: WorkflowStore;
  factProposals: FactProposalStore;
  vault: CredentialVault;
  /** 全局技能库；省略时使用 ~/.hl/skills */
  skills?: SkillLibrary;
  /** Web 端 MCP 配置；省略时使用 <dataDir>/mcp.json */
  mcpServers?: McpServerStore;
  /** 可导入的其它客户端配置；省略时使用常见默认路径（Claude Desktop / Cursor / CodeBuddy / Codex） */
  mcpImportPaths?: Array<string | { path: string; label?: string }>;
  /** 连接器包库；省略时按 dataDir 默认创建 */
  connectors?: ConnectorLibrary;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
}

export interface ConversationState {
  record: ConversationRecord;
  kind: "main" | "sub";
  specialist?: SpecialistProfile;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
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
  /** 当前 Turn 已接受、尚未被 runtime 拉取的插话 */
  pendingSteer: MessageView[];
  /** 插话 clientTurnId → 目标 Turn id，防止重试重复插入 */
  steerTurns: Map<string, string>;
}

export class BotManager {
  /** 事件触发使用的工作区根；同时供 scheduledApi 的 Ctx 读取 */
  readonly workspace: string;
  fileWatcher: FileTriggerWatcher | null = null;
  triggerSeen = new Map<string, number>();
  private readonly config: AppConfig;
  private readonly provider: Provider;
  private readonly allowBash: boolean;
  private readonly requireToolApproval: boolean;
  private readonly store: ConversationStore;
  private readonly settings: SettingsStore;
  private readonly registry: BotRegistry;
  private readonly memory: MemoryStore;
  private readonly knowledge: KnowledgeStore;
  private readonly skills: SkillLibrary;
  private readonly inbox: InboxStore;
  private readonly sessionState: SessionStateStore;
  private readonly facts: FactStore;
  private readonly episodes: EpisodeStore;
  private readonly consolidation: ConsolidationStore;
  private readonly tasks: TaskStore;
  /** 执行手会话与运行记录，落在 <home>/web/code-agents/<botId> */
  private codeAgentSessions = new CodeAgentSessionStore("");
  /** 执行手安装状态快照；由 refreshCodeAgentViews 刷新，视图读取缓存避免每次探测 */
  private codeAgentViews: CodeAgentProviderView[] = [];
  /** 按 provider 注入执行手进程的环境（模型凭据 + 隔离的 pi 配置目录） */
  private codeAgentEnvByProvider: Record<string, Record<string, string>> = {};
  /** 按 provider 注入的会话级配置项（thinking / sandbox 等） */
  private codeAgentOptionsByProvider: Record<string, Record<string, string>> = {};
  /** 按 provider 的全局默认模型；Bot 端 codeAgent.model 优先 */
  private codeAgentModelsByProvider: Record<string, string> = {};
  /** 执行手全局配置（默认值，Bot 端可覆盖） */
  private codeAgentConfigs = new CodeAgentConfigStore("");
  /** 配置版本号：任何配置变更都会让 runtime 指纹失效，避免「配了没生效」 */
  private codeAgentRevision = 0;
  /** 当前生效的配置摘要，用于视图里的 effective 标记 */
  private codeAgentEffective = new Map<CodeAgentProvider, number>();
  /** 终端接管的会话：一个 Bot 同时只允许一个 */
  private attachedSessions = new Map<string, import("@hl/code-agents").AttachedSession>();
  private readonly scheduledTasks: ScheduledTaskStore;
  readonly workflows: WorkflowStore;
  readonly workflowActiveRuns = new Set<string>();
  private readonly workflowApprovals = new Map<
    string,
    { runId: string; stepId: string; resolve: (approved: boolean) => void; timer: NodeJS.Timeout }
  >();
  private schedulerTimer: NodeJS.Timeout | null = null;
  private readonly scheduledCompletionCleanups = new Set<() => void>();
  private readonly factProposals: FactProposalStore;
  private readonly vault: CredentialVault;
  private readonly notes: PrivateNotesStore;
  private readonly mcpServers: McpServerStore;
  private readonly connectors: ConnectorLibrary;
  private connectorPackagesCache: ConnectorToolPackage[] = [];
  private connectorViewsCache: ConnectorView[] = [];
  private mcp: McpManager;
  /** config.yaml 里的 mcp.servers；文件变更时热更新 */
  private mcpFileServers: McpServerConfig[] = [];
  /** 可导入的其它客户端配置（路径与展示名） */
  private readonly mcpImportPaths: Array<{ path: string; label: string }>;
  private mcpRebuildTimer: NodeJS.Timeout | null = null;
  private configWatcher: FSWatcher | null = null;
  private configReloadTimer: NodeJS.Timeout | null = null;
  private readonly epoch: string;
  private readonly logger?: (event: Record<string, unknown>) => void;
  /** 关闭中：不再安排新的后台任务，避免 close 返回后仍有任务写文件 */
  private closing = false;
  /** 后台任务（整合、知识库维护等）：close 必须等它们全部结束 */
  private readonly backgroundTasks = new Set<Promise<unknown>>();
  private readonly states = new Map<string, ConversationState>();
  private metaHarness: ReturnType<typeof createHarness>;
  private readonly hostSubscribers = new Set<(event: HostEvent) => void>();
  /** 每 Bot 未读 Inbox 计数缓存（botSummaries 同步返回） */
  private readonly inboxUnread = new Map<string, number>();
  /** SOUL/MEMORY 内容缓存（runtime 创建时注入 system prompt） */
  private readonly soulCache = new Map<string, string>();
  private readonly memoryCache = new Map<string, string>();
  private readonly knowledgeSummaryCache = new Map<string, string>();
  /** 进行中的 @ 转发：目标 turnId → 发起方（turn 完成后回填发起方对话） */
  private readonly pendingForwards = new Map<
    string,
    { fromBotId: string; fromTurnId: string }
  >();
  /** 工具发起的 Bot 间委派边（防 A→B→A 死锁） */
  private readonly activeDelegations = new Set<string>();
  /** 异步委派：目标 Turn id → 来源与任务；目标结束后回填到来源对话 */
  private readonly pendingDelegations = new Map<
    string,
    {
      fromBotId: string;
      targetId: string;
      targetName: string;
      task: string;
      startedAt: number;
      edge: string;
      timer: NodeJS.Timeout;
    }
  >();
  /** 专助手 Bot → 当前任务 id；一个 Bot 同时只跑一个 Turn，task_report 只认这一条 */
  private readonly botTasks = new Map<string, string>();
  /** taskId → 请求方 Bot（默认主 Bot）；用于任务完成后异步回填结果 */
  private readonly taskRequesters = new Map<string, { botId: string; turnId?: string }>();
  /** destructive 工具待审批请求 */
  private readonly pendingApprovals = new Map<
    string,
    { resolve: (approved: boolean) => void; timer: NodeJS.Timeout; botId: string }
  >();
  /** 当前任务 Turn 的访问边界：事实注入与历史检索按此过滤 */
  private readonly botTaskAccess = new Map<
    string,
    { taskId: string; memoryScope: MemoryScope }
  >();
  /** 全局默认上下文预算；已有 Bot 用自己保存的 contextChars */
  private readonly maxContextChars: number;
  /** 全局模型条目（多供应商）；各 Bot 按名字选用 */
  private models: ModelEntry[];
  private model: string;
  /** 主模型失败时使用的备用模型名；空表示不降级 */
  private fallbackModel: string;
  /** 通用默认值（新 Bot 继承） */
  private defaults: {
    maxSteps: number;
    maxToolCalls: number;
    workspace: string;
    hostName: string;
    uiFontSize: "sm" | "md" | "lg";
    uiTheme: "light" | "dark" | "system";
  };
  private readonly providerCache = new Map<string, Provider>();
  /** 运行时的工具 schema 字符开销：用于上下文用量统计 */
  private readonly runtimeToolChars = new WeakMap<AgentRuntime, number>();
  /** 稳定前缀指纹：system prompt 与工具 schema，用于缓存命中日志 */
  private readonly runtimePromptMeta = new WeakMap<
    AgentRuntime,
    { system: string; tools: string; systemChars: number }
  >();
  /** 本地复用缓存：稳定 system prompt + 短 TTL 的检索结果 */
  private readonly promptCache = new StablePromptCache();
  private readonly retrievalCache = new RetrievalCache();

  constructor(options: ManagerOptions) {
    this.config = options.config;
    this.workspace = options.config.workspace;
    this.provider = options.provider;
    this.allowBash = options.allowBash;
    this.requireToolApproval = options.requireToolApproval === true;
    this.store = options.store;
    this.settings = options.settings;
    this.registry = options.registry;
    this.memory = options.memory;
    this.knowledge =
      options.knowledge ??
      new KnowledgeStore(this.registry.root, {
        embedding:
          process.env.HL_EMBEDDING_MODEL || process.env.HL_EMBEDDING_BASE_URL
            ? {
                apiKey: process.env.HL_EMBEDDING_API_KEY ?? this.config.apiKey,
                baseUrl: process.env.HL_EMBEDDING_BASE_URL ?? this.config.baseUrl,
                model: process.env.HL_EMBEDDING_MODEL || undefined,
              }
            : undefined,
      });
    this.skills = options.skills ?? new SkillLibrary();
    this.inbox = options.inbox;
    this.sessionState = options.sessionState;
    this.facts = options.facts;
    this.episodes = options.episodes;
    this.consolidation = options.consolidation;
    this.tasks = options.tasks;
    this.scheduledTasks = options.scheduledTasks;
    this.workflows = options.workflows ?? new WorkflowStore(this.store.root);
    this.factProposals = options.factProposals;
    this.vault = options.vault;
    this.notes = new PrivateNotesStore(this.registry.root);
    this.logger = options.logger;
    this.mcpServers = options.mcpServers ?? new McpServerStore(this.store.root);
    this.codeAgentSessions = new CodeAgentSessionStore(path.join(this.store.root, "code-agents"));
    this.codeAgentConfigs = new CodeAgentConfigStore(this.store.root);
    this.connectors =
      options.connectors ??
      new ConnectorLibrary({
        dataDir: this.store.root,
        onChange: (id, action) =>
          this.broadcastHost({
            type: "connector.changed",
            id,
            action:
              action === "enabled" || action === "disabled" || action === "token" || action === "status"
                ? action
                : "status",
          }),
      });
    this.mcpImportPaths = (options.mcpImportPaths ?? defaultMcpImportPaths()).map((entry) =>
      typeof entry === "string"
        ? { path: path.resolve(entry), label: path.resolve(entry) }
        : { path: path.resolve(entry.path), label: entry.label ?? path.resolve(entry.path) },
    );
    this.mcpFileServers = [...(this.config.mcp?.servers ?? [])];
    this.mcp = this.createMcpManager(this.mcpFileServers);
    this.epoch = options.epoch;
    this.models = [
      {
        name: options.config.model,
        provider: options.config.provider ?? "deepseek",
        model: options.config.model,
        baseUrl: options.config.baseUrl,
      },
    ];
    this.model = options.config.model;
    this.fallbackModel = process.env.HL_FALLBACK_MODEL ?? "";
    this.defaults = {
      maxSteps: options.config.maxSteps,
      maxToolCalls: options.config.maxToolCalls,
      workspace: options.config.workspace,
      hostName: "hl",
      uiFontSize: "md",
      uiTheme: "light",
    };
    this.maxContextChars = options.config.maxContextChars ?? 200_000;
    this.metaHarness = this.buildMetaHarness();
  }

  private createMcpManager(configs: McpServerConfig[]): McpManager {
    return new McpManager(configs, {
      logger: this.logger,
      reconnect: this.config.mcp?.reconnect,
      refreshIntervalMs: this.config.mcp?.refreshIntervalMs,
      onToolsChanged: () => this.scheduleMcpRebuild(),
    });
  }

  /** MCP 工具集合变化后延迟重建 runtime，避免周期刷新抖动 */
  private scheduleMcpRebuild(): void {
    if (this.mcpRebuildTimer) return;
    this.mcpRebuildTimer = setTimeout(() => {
      this.mcpRebuildTimer = null;
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "mcp.changed", action: "refreshed" });
    }, 1_000);
    this.mcpRebuildTimer.unref?.();
  }

  /** 监听 config.yaml：mcp.servers 变化后热更新，不需要重启 host */
  private startConfigWatch(): void {
    const file = this.config.configPath;
    if (!file) return;
    try {
      const base = path.basename(file);
      this.configWatcher = watch(path.dirname(file), (_event, filename) => {
        if (filename && filename.toString() !== base) return;
        this.scheduleConfigReload();
      });
      this.configWatcher.on("error", () => this.stopConfigWatch());
      this.configWatcher.unref?.();
    } catch {
      // 文件系统不支持 watch 时静默跳过，页面「全部重启」仍可手动刷新
    }
  }

  private stopConfigWatch(): void {
    this.configWatcher?.close();
    this.configWatcher = null;
    if (this.configReloadTimer) {
      clearTimeout(this.configReloadTimer);
      this.configReloadTimer = null;
    }
  }

  /** 编辑器保存常触发多次事件，合并后再读取 */
  private scheduleConfigReload(delayMs = 400): void {
    if (this.configReloadTimer) clearTimeout(this.configReloadTimer);
    this.configReloadTimer = setTimeout(() => {
      this.configReloadTimer = null;
      void this.reloadMcpFromConfig();
    }, delayMs);
    this.configReloadTimer.unref?.();
  }

  /** 重新读取 config.yaml 的 mcp.servers；无变化则什么都不做 */
  private async reloadMcpFromConfig(): Promise<void> {
    const file = this.config.configPath;
    if (!file) return;
    let next: McpServerConfig[];
    try {
      const loaded = await loadConfig({ path: file });
      next = loaded.mcp?.servers ?? [];
    } catch (error) {
      this.logger?.({
        event: "web.mcp.config.invalid",
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (JSON.stringify(next) === JSON.stringify(this.mcpFileServers)) return;
    if (this.hasRunningTurn()) {
      // 有 Turn 在跑时不动连接，稍后重试
      this.scheduleConfigReload(3_000);
      return;
    }
    this.mcpFileServers = next;
    try {
      await this.reloadMcp("refreshed");
      this.logger?.({ event: "web.mcp.config.reloaded", servers: next.length });
    } catch (error) {
      this.logger?.({
        event: "web.mcp.config.reload.failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async init(): Promise<void> {
    this.closing = false;
    const saved = await this.settings.load({
      provider: this.config.provider ?? "deepseek",
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      maxSteps: this.config.maxSteps,
      maxToolCalls: this.config.maxToolCalls,
      workspace: this.config.workspace,
    });
    this.models = saved.models;
    this.model = saved.model;
    this.fallbackModel = saved.fallbackModel;
    this.defaults = {
      maxSteps: saved.defaultMaxSteps,
      maxToolCalls: saved.defaultMaxToolCalls,
      workspace: saved.defaultWorkspace,
      hostName: saved.hostName,
      uiFontSize: saved.uiFontSize,
      uiTheme: saved.uiTheme,
    };
    this.metaHarness = this.buildMetaHarness();
    await this.skills.init();
    await this.connectors.init();
    await this.refreshConnectorPackages();
    const effective = await this.mcpServers.effective(this.mcpFileServers);
    this.mcp = this.createMcpManager(effective);
    await this.mcp.init();
    // 启动时准备执行手环境并探测一次状态；失败不影响 host 启动
    await this.prepareCodeAgentEnv().catch(() => undefined);
    await this.refreshCodeAgentViews().catch(() => undefined);
    this.startConfigWatch();
    const bots = await this.registry.list();
    for (const bot of bots) {
      await this.ensureState(bot.id);
      await this.knowledge.ensure(bot.id);
      await this.refreshKnowledgeSummary(bot.id);
    }
    await this.reconcileTasks();
    await this.startScheduler();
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
        provider: this.config.provider ?? "deepseek",
        model: this.config.model,
        baseUrl: this.config.baseUrl,
      }
    );
  }

  /** 图像生成复用当前模型条目的接口配置；全局 key 只给默认供应商 */
  private imageConfigFor(entry: ModelEntry): {
    apiKey: string;
    baseUrl: string;
    model: string;
  } {
    return {
      apiKey: entry.apiKey ?? (entry.provider === "deepseek" ? this.config.apiKey : ""),
      baseUrl: entry.baseUrl,
      model: entry.model,
    };
  }

  /** 备用模型解析：名字无效、等于当前模型时都不启用降级 */
  private fallbackFor(primaryName?: string): { provider: Provider; model: string } | undefined {
    if (!this.fallbackModel || this.fallbackModel === primaryName) return undefined;
    const entry = this.models.find((model) => model.name === this.fallbackModel);
    if (!entry) return undefined;
    return { provider: this.providerFor(entry), model: entry.model };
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
    const provider = createProvider({
      // 全局 key 只属于默认供应商；其他供应商未单独配置时宁可 401，也不要把 key 发错域名
      apiKey: entry.apiKey ?? (entry.provider === "deepseek" ? this.config.apiKey : ""),
      baseUrl: entry.baseUrl,
      model: entry.model,
      provider: entry.provider,
      temperature: this.config.temperature,
      maxTokens: this.config.maxOutputTokens,
      timeoutMs: this.config.timeoutMs,
    });
    this.providerCache.set(key, provider);
    return provider;
  }

  private buildMetaHarness(): ReturnType<typeof createHarness> {
    const entry = this.modelEntry(this.model);
    const fallback = this.fallbackFor(entry.name);
    return createHarness({
      config: { ...this.config, model: entry.model },
      provider: this.providerFor(entry),
      fallbackProvider: fallback?.provider,
      fallbackModel: fallback?.model,
      allowBash: this.allowBash,
      webSearchBaseUrl: process.env.HL_SEARCH_BASE_URL || undefined,
      webSearchAllowPrivate: process.env.HL_SEARCH_ALLOW_PRIVATE === "1",
      imageGenerate: this.imageConfigFor(entry),
      logger: this.logger,
    });
  }

  /** 模型条目变更后重建所有 Bot 的 runtime（保留消息与摘要） */
  private rebuildAllRuntimes(): void {
    this.providerCache.clear();
    this.metaHarness = this.buildMetaHarness();
    for (const state of this.states.values()) {
      const messages = state.record.messages;
      state.runtime = this.createRuntime(
        state.record.botId,
        state.kind,
        state.profile.workspace,
        state.profile.model,
        state.profile.maxSteps,
        state.profile.maxToolCalls,
        state.profile.enabledTools,
        this.reasoningEffortFor(state.profile),
        state.profile.contextChars,
        this.enabledSkillsFor(state.profile),
        this.enabledMcpServersFor(state.profile),
        this.enabledMcpToolsFor(state.profile),
        this.enabledConnectorsFor(state.profile),
        state.profile.codeAgent,
        state.profile.codeAgentCapabilities,
      );
      state.runtime.restoreMessages(messages);
      this.refreshRuntimeContext(state);
    }
  }

  private reasoningEffortFor(settings: BotSettings): ReasoningEffort | undefined {
    return settings.reasoningEffort === "auto" ? undefined : settings.reasoningEffort;
  }

  /**
   * 按 Bot 生成执行手启动参数。
   *
   * 两家的能力不同，不能套同一套：
   * - CodeBuddy：--tools 限定内置工具；--mcp-config + --strict-mcp-config 只加载指定 MCP；
   *   技能通过隔离配置 / 项目 / 内置目录 + CODEBUDDY_SESSION_SKILL_DIRS 显式注入来严格限定。
   * - pi：pi-acp 固定用 `pi --mode rpc --no-themes` 启动，参数只能通过 PI_ACP_PI_COMMAND
   *   包一层脚本注入（--tools / --no-tools / --no-skills / --skill）；MCP 走 pi-mcp-adapter 扩展。
   */
  private async codeAgentLaunch(
    botId: string,
    settings: CodeAgentSettings,
    capabilities?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>,
  ): Promise<{ args?: string[]; env?: Record<string, string> }> {
    const root = path.join(this.store.root, "code-agents", "launch");
    const safeId = botId.replace(/[^A-Za-z0-9_-]/g, "_");
    const args: string[] = [];
    // Bot 覆盖 > 该 provider 的全局默认 > 执行手自身默认
    const global = await this.codeAgentConfigs.read(settings.provider).catch(() => null);
    const override = capabilities?.[settings.provider];
    const tools = override?.tools ?? global?.tools;
    const mcpServers = override?.mcpServers ?? global?.mcpServers;
    const skills = override?.skills ?? global?.skills;

    if (settings.provider === "codebuddy") {
      const env: Record<string, string> = {};
      if (tools !== undefined) {
        const value = tools.join(",");
        // Windows 的 AcpTransport 走 shell:true，空参数会被吞掉，必须显式写成 ""；
        // 其余情况直接传空字符串，由 CLI 自己解释为“全部关闭”。
        args.push("--tools", value === "" && process.platform === "win32" ? '""' : value);
      }
      if (mcpServers !== undefined) {
        const file = path.join(root, `mcp-${safeId}.json`);
        await mkdir(root, { recursive: true });
        const config = await this.mcpServersConfig(mcpServers);
        // 文件里可能包含解析后的密钥，权限收紧到仅当前用户可读
        await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        // Windows 下 AcpTransport 走 shell:true，含空格的路径必须自带引号
        args.push("--mcp-config", process.platform === "win32" ? `"${file}"` : file);
        args.push("--strict-mcp-config");
      }
      if (skills !== undefined) {
        // CodeBuddy 没有 --skill 开关，技能发现只认目录：把用户 / 项目 / 内置目录
        // 全部指向隔离空目录，再通过 SESSION_SKILL_DIRS 只注入勾选的技能目录。
        // 空白名单时 SESSION_SKILL_DIRS 为空，执行手一个技能都拿不到。
        const skillRoot = path.join(root, `skills-${safeId}`);
        const home = path.join(skillRoot, "home");
        const project = path.join(skillRoot, "project");
        const builtin = path.join(skillRoot, "builtin");
        await mkdir(home, { recursive: true });
        await mkdir(project, { recursive: true });
        await mkdir(builtin, { recursive: true });
        // 隔离 home 后不能丢掉 CodeBuddy 自己的登录态：把与账号 / 设置相关的文件
        // 复制进来，而不是把整个 home（含 skills 目录）拿过来。
        const realHome = path.join(os.homedir(), ".codebuddy");
        for (const name of ["codebuddy.db", "codebuddy.db-wal", "codebuddy.db-shm", "mcp.json"]) {
          await copyFile(path.join(realHome, name), path.join(home, name)).catch(() => undefined);
        }
        // 插件技能也需要一并关掉：保留原设置，但清空 enabledPlugins。
        const settingsPath = path.join(realHome, "settings.json");
        const settingsJson = await readFile(settingsPath, "utf8").catch(() => null);
        if (settingsJson) {
          try {
            const settings = JSON.parse(settingsJson) as Record<string, unknown>;
            settings.enabledPlugins = {};
            await writeFile(path.join(home, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, {
              encoding: "utf8",
              mode: 0o600,
            });
          } catch {
            await copyFile(settingsPath, path.join(home, "settings.json")).catch(() => undefined);
          }
        }
        const dirs = new Map(
          this.skills.registry.list().map((skill) => [skill.name, skill.dir] as const),
        );
        const chosen = skills
          .map((name) => dirs.get(name))
          .filter((dir): dir is string => Boolean(dir));
        env.CODEBUDDY_CONFIG_DIR = home;
        env.CODEBUDDY_PROJECT_CONFIG_DIR = project;
        env.CODEBUDDY_BUILTIN_SKILLS_DIR = builtin;
        env.CODEBUDDY_SESSION_SKILL_DIRS = chosen.join(path.delimiter);
      }
      return { ...(args.length > 0 ? { args } : {}), ...(Object.keys(env).length > 0 ? { env } : {}) };
    }

    if (settings.provider === "pi") {
      const mcpEnabled = mcpServers !== undefined;
      if (tools === undefined && skills === undefined && !mcpEnabled) return {};
      const flags: string[] = [];
      if (tools !== undefined) {
        if (tools.length === 0) {
          // --no-tools 会连扩展工具一起关掉；配置了 MCP 时只关内置工具，保留 mcp 网关
          flags.push(mcpEnabled ? "--no-builtin-tools" : "--no-tools");
        } else {
          // mcp 是 pi-mcp-adapter 的网关工具，白名单模式要显式放行
          const allow = mcpEnabled && !tools.includes("mcp") ? [...tools, "mcp"] : tools;
          flags.push("--tools", allow.join(","));
        }
      }
      if (skills !== undefined) {
        // --no-skills 关掉自动发现，--skill 显式加载勾选的目录
        flags.push("--no-skills");
        const dirs = new Map(
          this.skills.registry.list().map((skill) => [skill.name, skill.dir] as const),
        );
        for (const name of skills) {
          const dir = dirs.get(name);
          if (dir) flags.push("--skill", dir);
        }
      }
      if (mcpEnabled) {
        // MCP 通过 pi-mcp-adapter 扩展落地；入口缺失时按需安装
        const ensured = await ensurePiMcpAdapter();
        if (!ensured.ok) throw new Error(ensured.message ?? "pi-mcp-adapter 安装失败");
        const file = path.join(root, `mcp-pi-${safeId}.json`);
        await mkdir(root, { recursive: true });
        const config = await this.mcpServersConfig(mcpServers);
        // 文件里可能包含解析后的密钥，权限收紧到仅当前用户可读
        await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        // writePiShim 会给每个参数加引号；这里传裸路径，避免双层引号在含空格路径下被 cmd 拆错
        flags.unshift("-e", piMcpAdapterEntry());
        flags.push("--mcp-config", file);
      }
      const env: Record<string, string> = {
        PI_ACP_PI_COMMAND: await this.writePiShim(root, safeId, flags),
      };
      if (mcpEnabled) {
        // 独占模式：适配器只读宿主下发的配置，忽略用户全局与项目 MCP 文件
        env.PI_MCP_CONFIG_MODE = "exclusive";
      }
      return { env };
    }

    return {};
  }

  /** pi 不支持在 ACP 参数里带启动选项，只能写一个透传脚本交给 pi-acp */
  private async writePiShim(dir: string, id: string, flags: string[]): Promise<string> {
    await mkdir(dir, { recursive: true });
    const windows = process.platform === "win32";
    const file = path.join(dir, `pi-${id}${windows ? ".cmd" : ".sh"}`);
    const quoted = flags
      .map((flag) =>
        windows ? `"${flag.replace(/%/g, "%%")}"` : `'${flag.replace(/'/g, "'\\''")}'`,
      )
      .join(" ");
    const body = windows
      ? `@echo off\r\npi ${quoted} %*\r\n`
      : `#!/bin/sh\nexec pi ${quoted} "$@"\n`;
    await writeFile(file, body, "utf8");
    if (!windows) await chmod(file, 0o755);
    return file;
  }

  /** 把宿主 MCP 配置转成 CodeBuddy 的 --mcp-config 格式；vault 引用在这里解析成明文 */
  private async mcpServersConfig(
    selected: string[],
  ): Promise<{ mcpServers: Record<string, unknown> }> {
    const wanted = new Set(selected);
    const mcpServers: Record<string, unknown> = {};
    for (const config of this.mcp.configsSnapshot()) {
      if (!wanted.has(config.name)) continue;
      if (config.transport === "http" && config.url) {
        const headers = await this.resolveVaultRecord(config.headers);
        mcpServers[config.name] = {
          type: "http",
          url: config.url,
          ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
        };
      } else if (config.command) {
        const env = await this.resolveVaultRecord(config.env);
        mcpServers[config.name] = {
          command: config.command,
          ...(config.args && config.args.length > 0 ? { args: config.args } : {}),
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
        };
      }
    }
    return { mcpServers };
  }

  private async resolveVaultRecord(
    input?: Record<string, string>,
  ): Promise<Record<string, string> | undefined> {
    if (!input) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      if (value.startsWith("vault://")) {
        const secret = await this.vault.resolve(value).catch(() => null);
        if (secret) out[key] = secret;
        continue;
      }
      out[key] = value;
    }
    return out;
  }

  private createRuntime(
    botId: string,
    kind: "main" | "sub",
    workspace: string,
    model: string,
    maxSteps: number,
    maxToolCalls: number,
    enabledTools?: string[],
    reasoningEffort?: ReasoningEffort,
    contextChars: number = this.maxContextChars,
    enabledSkills?: string[],
    enabledMcpServers?: string[],
    enabledMcpTools?: string[],
    enabledConnectors?: string[],
    codeAgent?: CodeAgentSettings,
    codeAgentCapabilities?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>,
  ): AgentRuntime {
    const entry = this.modelEntry(model);
    const codeOnly = codeAgent?.codeOnly === true;
    // 全权委托模式：skills/MCP/连接器一律不注入，尽量把事情交给执行手。
    // read/write/edit/bash 不移除，只靠提示词引导编码任务优先派活。
    const mcpTools = codeOnly
      ? []
      : this.mcpToolsFor(botId, enabledMcpServers, enabledMcpTools);
    // 编码执行手按 Bot 独立配置：只要是这个 Bot 自己显式选了 provider 才注入，
    // 与 kind 无关（每个 Bot 都有自己的 workspace，隔离在 Bot 这一层完成）
    const codeTools =
      codeAgent
        ? createCodeAgentTools({
            botId,
            workspace,
            settings: {
              ...codeAgent,
              // Bot 端没单独填 model 时用全局默认；都没有就交给 adapter 的 defaultModel
              model: codeAgent.model ?? this.codeAgentModelsByProvider[codeAgent.provider],
            },
            store: this.codeAgentSessions,
            extraEnv: this.codeAgentEnvByProvider[codeAgent.provider],
            configOptions: this.codeAgentOptionsByProvider[codeAgent.provider],
            configRevision: this.codeAgentRevision,
            prepare: () => this.codeAgentLaunch(botId, codeAgent, codeAgentCapabilities),
            onEvent: (event) =>
              this.broadcastHost({
                type: "code_agent.update",
                botId,
                taskId: String(event.taskId ?? ""),
                update: (event.update ?? {}) as Record<string, unknown>,
              }),
          })
        : [];
    const connectorPackages = this.connectorPackageDefinitions();
    // 提示词只按该 Bot 实际启用的连接器生成，避免关闭后仍要求调用未注册的工具。
    const activeConnectorPackages =
      enabledConnectors === undefined
        ? connectorPackages
        : connectorPackages.filter((pkg) => enabledConnectors.includes(pkg.id));
    // enabledTools 只约束内置/协作工具；MCP 与执行手工具由各自开关单独决定，
    // 这样历史 Bot 保存的显式工具白名单不会把新加的工具挡掉。
    // 挂执行手不移除 read/write/edit/bash：是否派活由提示词引导，不靠代码强制。
    const toolWhitelist =
      enabledTools === undefined
        ? undefined
        : [
            ...new Set([
              ...enabledTools,
              ...mcpTools.map((tool) => tool.name),
              ...codeTools.map((tool) => tool.name),
            ]),
          ];
    const persona = this.soulCache.get(botId);
    const memory = this.memoryPrompt(botId);
    const knowledgeSummary = this.knowledgeSummaryCache.get(botId);
    const rolePrompt = this.rolePromptFor(botId, kind, codeAgent);
    const skillMenu = codeOnly ? "" : this.skills.registry.menuText(enabledSkills ?? null);
    const connectorHint = codeOnly ? "" : connectorHintText(activeConnectorPackages);
    const harnessOptions: HarnessOptions = {
      config: {
        ...this.config,
        model: entry.model,
        workspace,
        maxSteps,
        maxToolCalls,
        maxContextChars: contextChars,
      },
      provider: this.providerFor(entry),
      fallbackProvider: this.fallbackFor(entry.name)?.provider,
      fallbackModel: this.fallbackFor(entry.name)?.model,
      allowBash: this.allowBash,
      webSearchBaseUrl: process.env.HL_SEARCH_BASE_URL || undefined,
      webSearchAllowPrivate: process.env.HL_SEARCH_ALLOW_PRIVATE === "1",
      imageGenerate: this.imageConfigFor(entry),
      ...(this.requireToolApproval
        ? {
            approveTool: (request: {
              tool: { name: string; risk: string };
              input: unknown;
            }) =>
              this.requestToolApproval(botId, request.tool.name, request.tool.risk, request.input),
          }
        : {}),
      logger: this.logger
        ? (event) => this.logger?.({ ...event, botId })
        : undefined,
      persona,
      memory,
      knowledgeSummary,
      vaultTools: kind === "main",
      rolePrompt,
      vaultResolver: async (binding, context) =>
        await this.resolveVaultForBot(botId, binding, context),
      extraTools: [
        ...this.collaborationToolsFor(botId, kind),
        ...mcpTools,
        ...codeTools,
      ],
      enabledTools: toolWhitelist,
      skillMenu,
      skillTools: codeOnly
        ? []
        : createSkillTools(this.skills.registry, { enabledIds: enabledSkills ?? null }),
      connectorTools: codeOnly
        ? []
        : createConnectorTools(connectorPackages, async (input) =>
            await this.connectors.call(input),
          { enabledIds: enabledConnectors ?? null }),
      connectorHint,
      historySearch: true,
    };
    const promptKey = promptFingerprint(
      JSON.stringify({
        botId,
        kind,
        workspace,
        model: entry.model,
        maxSteps,
        maxToolCalls,
        contextChars,
        persona,
        memory,
        knowledgeSummary,
        rolePrompt,
        skillMenu,
        connectorHint,
        enabledTools: toolWhitelist,
        enabledSkills,
        enabledMcpServers,
        enabledMcpTools,
        enabledConnectors,
        codeAgent: codeAgent ?? null,
        codeAgentRevision: this.codeAgentRevision,
      }),
    );
    const systemPrompt = this.promptCache.get(promptKey, () => buildSystemPrompt(harnessOptions));
    const harness = createHarness({ ...harnessOptions, systemPromptOverride: systemPrompt });
    harness.runtime.setModel(entry.model);
    harness.runtime.setReasoningEffort(reasoningEffort);
    harness.runtime.setUserMessageSource(() => this.drainSteer(botId));
    const toolChars = harness.registry
      .schemas()
      .reduce((sum, schema) => sum + JSON.stringify(schema).length + 16, 0);
    this.runtimeToolChars.set(harness.runtime, toolChars);
    this.runtimePromptMeta.set(harness.runtime, {
      system: promptFingerprint(harness.systemPrompt),
      tools: harness.registry.schemaFingerprint(),
      systemChars: harness.systemPrompt.length,
    });
    return harness.runtime;
  }

  /** 当前全局启用且已信任的连接器包（同步缓存；init/变更时刷新） */
  private connectorPackageDefinitions(): ConnectorToolPackage[] {
    return this.connectorPackagesCache;
  }

  private async refreshConnectorPackages(): Promise<void> {
    const views = await this.connectors.view();
    this.connectorViewsCache = views;
    this.connectorPackagesCache = views
      .filter((view) => view.enabled && view.trusted)
      .map((view) => ({
        id: view.id,
        name: view.name,
        kind: view.kind === "windows-notify" ? "notify" : "stdio",
        tools: view.tools,
      }));
  }

  private enabledConnectorsFor(profile: BotSettings): string[] {
    const available = this.connectorPackagesCache.map((pkg) => pkg.id);
    if (profile.enabledConnectors === undefined) return available;
    const allowed = new Set(profile.enabledConnectors);
    return available.filter((id) => allowed.has(id));
  }

  /** MCP 工具：按 Bot 启用的 server 与工具过滤；undefined 表示全部 */
  private mcpToolsFor(botId: string, servers?: string[], tools?: string[]): Tool[] {
    let list = this.mcp.toolsFor((binding, context) =>
      this.resolveVaultForBot(botId, binding, context),
    );
    if (servers !== undefined) {
      const allowed = new Set(servers);
      list = list.filter((tool) => allowed.has(mcpServerOf(tool.name)));
    }
    if (tools !== undefined) {
      const allowed = new Set(tools);
      list = list.filter((tool) => allowed.has(tool.name));
    }
    return list;
  }

  /** 全局已启用的 MCP server 名（来自 McpManager 当前连接） */
  private mcpServerNames(): string[] {
    return this.mcp
      .status()
      .map((status) => status.name)
      .sort((a, b) => a.localeCompare(b));
  }

  /** 解析每 Bot 的 MCP server 开关；undefined 表示全部启用 */
  private enabledMcpServersFor(profile: BotSettings): string[] {
    const names = this.mcpServerNames();
    if (profile.enabledMcpServers === undefined) return names;
    const allowed = new Set(profile.enabledMcpServers);
    return names.filter((name) => allowed.has(name));
  }

  /** 解析每 Bot 的 MCP 工具开关；undefined 表示所选 server 的全部工具 */
  private enabledMcpToolsFor(profile: BotSettings): string[] {
    const servers = new Set(this.enabledMcpServersFor(profile));
    const available = this.mcp
      .toolSummaries()
      .map((tool) => tool.name)
      .filter((name) => servers.has(mcpServerOf(name)));
    if (profile.enabledMcpTools === undefined) return available;
    const allowed = new Set(profile.enabledMcpTools);
    return available.filter((name) => allowed.has(name));
  }

  /** 拉取当前 Bot 已接受、尚未注入 runtime 的插话 */
  private drainSteer(botId: string): string[] {
    const state = this.states.get(botId);
    if (!state || state.pendingSteer.length === 0) return [];
    return state.pendingSteer.splice(0).map((message) => message.content);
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
    const value = await this.vault.resolve(ref);
    if (!value) {
      return { ok: false, code: "VAULT_DECRYPT_FAILED", message: "credential could not be read" };
    }
    this.logger?.({
      event: "web.vault.use",
      botId,
      ref,
      purpose: context.purpose,
      ...(targetHost ? { host: targetHost } : {}),
      ...(binding.env ? { env: binding.env } : {}),
      ...(binding.header ? { header: binding.header } : {}),
      ...(access ? { taskId: access.taskId } : {}),
    });
    const fieldSlash = ref.startsWith("vault://") ? ref.indexOf("/", "vault://".length) : -1;
    await this.vault.recordUse({
      itemId: item.id,
      botId,
      purpose: context.purpose,
      ...(targetHost ? { host: targetHost } : {}),
      ...(fieldSlash > 0 ? { fields: [ref.slice(fieldSlash + 1)] } : {}),
    });
    return { ok: true, value };
  }

  /** 当前 Turn 可见的事实：任务期间按 memoryScope 过滤，主助手看全部 */
  private factsPromptFor(state: ConversationState, query = ""): string {
    if (state.kind === "sub") {
      const access = this.botTaskAccess.get(state.record.botId);
      if (!access) return "";
      const own = filterFactsByScope(state.facts, access.memoryScope);
      const sharedState = this.states.get(DEFAULT_BOT_ID);
      const shared = sharedState
        ? filterFactsByScope(sharedState.facts, access.memoryScope)
        : [];
      return rankFactsForQuery(mergeSharedFacts(own, shared), query);
    }
    return rankFactsForQuery(state.facts, query);
  }

  /**
   * 统一刷新当前轮动态上下文。内容只前置到本轮 user 消息，
   * 不写进 system prompt，也不改历史消息，从而保住跨轮共享前缀。
   */
  /** 时间/回忆类问题先本地预取历史，结果只进当前轮动态块，不改历史消息 */
  private async prefetchHistoryFor(
    state: ConversationState,
    query: string,
  ): Promise<string[]> {
    if (!HISTORY_CUE.test(query)) return [];
    const access = this.botTaskAccess.get(state.record.botId);
    const scope = access
      ? { taskId: access.taskId, memoryScope: access.memoryScope }
      : undefined;
    const search = { query: query.slice(0, 500), limit: 5 };
    const hits = await this.retrievalCache.get(
      `history|${state.record.botId}|${JSON.stringify(scope ?? null)}|${JSON.stringify(search)}`,
      RETRIEVAL_TTL_MS,
      () => searchHistory(this.store, this.episodes, state.record.botId, search, scope),
    );
    if (hits.length === 0) return [];
    const lines = [
      "Relevant past context (pre-fetched for this question; call history_search for more if needed):",
    ];
    for (const hit of hits) {
      const line = "- " + hit.at + " [" + hit.kind + "] " + hit.text;
      if (lines.join("\n").length + line.length > 6_000) break;
      lines.push(line);
    }
    return lines.length > 1 ? [lines.join("\n")] : [];
  }

  private refreshRuntimeContext(
    state: ConversationState,
    query = "",
    extraSections: string[] = [],
  ): void {
    const sections: string[] = [];
    const summary = state.record.summary?.trim();
    if (summary) {
      sections.push("Conversation summary so far (compacted from earlier turns):\n" + summary);
    }
    const facts = this.factsPromptFor(state, query);
    if (facts) sections.push(facts);
    const session = state.sessionState ? formatSessionState(state.sessionState) : "";
    if (session) sections.push("Current session state (structured):\n" + session);
    sections.push(...extraSections);
    state.runtime.setDynamicContext(sections.join("\n\n"));
  }

  private memoryPrompt(botId: string): { content: string; path: string } {
    // 自动同步块只给人看；助手拿结构化事实注入，避免同一信息出现新旧两份
    return {
      content: stripFactProjection(this.memoryCache.get(botId) ?? ""),
      path: this.registry.memoryDir(botId) + "/MEMORY.md",
    };
  }

  /** 只把知识库的目录规模注入 system prompt，全文由工具按需取。 */
  private async refreshKnowledgeSummary(botId: string): Promise<void> {
    const view = await this.knowledge.view(botId);
    const parts = Object.entries(view.summary.byType)
      .filter(([, count]) => count > 0)
      .map(([type, count]) => type + "(" + count + ")");
    const text =
      "可用主题：" + (parts.join("、") || "暂无") +
      "；共 " + view.summary.total + " 篇（活跃 " + view.summary.active + "）。";
    this.knowledgeSummaryCache.set(botId, text);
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
    // 专助手任务 Turn 的原文不进入用户记忆提取；共享事实只能走 TaskResult.factsToRemember。
    // 编码执行手的完整过程只存在 code-agents/<botId>/runs/*.log，never 进这里：
    // 这里只处理 turn.user.content（用户输入），且只入队非 internal 的 Turn。
    // 所以「只有输入输出进 Bot，执行细节不进记忆」是结构性保证，不靠约定。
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

  /** 登记后台任务，close 时统一等待；任务结束自动从集合移除 */
  private track(task: Promise<unknown>): void {
    this.backgroundTasks.add(task);
    void task.then(
      () => this.backgroundTasks.delete(task),
      () => this.backgroundTasks.delete(task),
    );
  }

  /** 空闲时触发整合；有回合在跑时留到下一次 */
  private scheduleConsolidation(state: ConversationState): void {
    if (this.closing) return;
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

  /** 整合并登记为后台任务：close 会等它结束，避免关闭后还碰知识库仓库 */
  private consolidate(botId: string): Promise<void> {
    const task = this.runConsolidation(botId);
    this.track(task);
    return task;
  }

  /**
   * 离线整合：提升事实、落情景事件、按同键撤销。
   * 只处理已完成回合；处理完的条目出队，失败条目丢弃并记录，避免毒条目循环。
   */
  private runConsolidation(botId: string): Promise<void> {
    const state = this.states.get(botId);
    if (!state || state.consolidation) return Promise.resolve();
    if (state.record.turns.some((turn) => turn.status === "running")) {
      this.scheduleConsolidation(state);
      return Promise.resolve();
    }
    // 同步占位：list()/maintenance() 都在任务内部 await，期间也必须被视为“正在整合”，
    // 否则回合结束会再排一轮，两个任务处理同一批条目并互相覆盖 controller。
    const controller = new AbortController();
    if (this.closing) controller.abort();
    state.consolidationController = controller;
    let task: Promise<void>;
    task = (async () => {
      if (controller.signal.aborted) return;
      const items = await this.consolidation.list(botId);
      // 空闲时顺带刷新知识库整理建议缓存；只生成建议，不自动改写文档。
      // 与事实整合并行：它要跑 git，串行会拖慢队列；但仍登记为后台任务，close 会等它。
      this.track(this.knowledge.maintenance(botId).catch(() => undefined));
      if (controller.signal.aborted || items.length === 0) return;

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
        this.retrievalCache.invalidate();
        this.refreshRuntimeContext(state);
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
        // 只清自己这一轮，避免误清后来者；closing 后不再排下一轮。
        if (state.consolidation === task) {
          state.consolidation = null;
          state.consolidationController = null;
        }
        if (state.consolidationPending) {
          state.consolidationPending = false;
          this.scheduleConsolidation(state);
        }
      });
    state.consolidation = task;
    return task;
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

  private rolePromptFor(
    botId: string,
    kind: "main" | "sub",
    codeAgentProfile?: CodeAgentSettings,
  ): string | undefined {
    // 派活标准按「任务性质」而非规模：只读查看自己来，编码活尽量交给执行手。
    // 工具不强制移除，只在这里做提示词引导。
    // 用 createRuntime 传入的 profile：ensureState 在 states.set 之前就要建 runtime，
    // 从 states 反读会在冷启动/首次加载时丢掉整段执行手提示词。
    const codeAgentLines = codeAgentProfile
      ? codeAgentProfile.codeOnly
        ? [
            "- 你开启了「全权委托」：尽量把各类事情都写成清楚的 brief 用 code_task 派给执行手；skills / MCP / 连接器已不再注入。",
            "- read / write / edit / bash 仍然可用，但只用于查看确认等轻量操作；编码任务一律交给执行手，不要自己动手。",
            "- code_task 返回结论与改动清单；不满意就带具体要求再派一次。",
          ]
        : [
            "- 你挂了编码执行手：read / write / edit / bash 都在，但写代码、改代码、跑构建或测试这类编码活，尽量写成清楚的 brief 用 code_task 派给执行手，不要自己动手。",
            "- 看文件、查资料这类轻量操作可以自己来；做 PPT、查资料等非编码任务用自己的 skills / MCP / 连接器工具。",
            "- 你要做的是理解需求、写清 brief、验收执行手返回的结论与改动清单，然后汇总汇报。",
            "- code_task 返回结论与改动清单；不满意就带具体要求再派一次，不要自己重做。",
          ]
      : [];
    if (kind === "sub") {
      return [
        "## 专助手职责",
        "- 你可以直接和用户沟通；有绑定任务时按 goal 与 acceptance 执行，完成后调用 task_report 回报。",
        "- 缺材料、越权或需要用户决定时停止猜测，用 task_report 报 needs_user，不要自行承诺。",
        "- 需要其他领域能力时调用 ask_coordinator 向主助手求助；不要直接委派给其他专助手。",
        "- 完成后必须调用 task_report；summary、deliverables、caveats 要完整，保留意见不得省略。",
        "- 回报以结论、交付物与保留意见为主；工具输出和过程细节留在执行记录，不要长篇复述。",
        ...codeAgentLines,
      ].join("\n");
    }
    if (botId !== DEFAULT_BOT_ID) {
      // 工作 Bot：能直接与用户对话，不是被主 Bot 派活的专助手。
      return [
        "## 工作助手职责",
        "- 你可以直接和用户沟通；用户找你聊这一类事情时自己处理，不要转给主 Bot。",
        "- 你也可以接主 Bot 派发的任务：按 TaskBrief 判断是自己做还是交给编码执行手，自己做汇总协调，最后用 task_report 回报。",
        "- 编码执行手只负责写代码；澄清、汇报、写记忆、跨 Bot 沟通这些事由你自己做。",
        "- 需要主 Bot 协调其他 Bot、或需要跨领域决策时，用 ask_coordinator / bot_delegate 找 @hl；不要假装自己有主 Bot 的权限。",
        "- 交付时说清结论、改动与风险，不要把工具过程倾倒给用户。",
        ...codeAgentLines,
      ].join("\n");
    }
    return [
      "## 主助手职责",
      "- 用户只面对你。能一句话答清的短问直接回答，不为了用工具而派活。",
      "- 重活先 task_list 查重、task_specialists 选人，再用 task_assign 提交完整 TaskBrief。",
      "- task_assign 是异步提交：提交后立即回复用户，不要等待、轮询，也不要把本轮拖到专助手完成。",
      "- 专助手完成后，结果会作为新事件回填到当前对话；收到后再转告用户，期间可以继续处理其他请求。",
      "- 专助手通过 ask_coordinator 求助时，按同样流程为它派发新的专助手。",
      "- 同一目标不要重复派发；对方失败或超时，向用户说明失败原因并询问是否重试。",
      ...codeAgentLines,
      "## 输出风格",
      "- 默认只给结论、关键结果、风险与待决项；不要复述工具调用、命令输出、内部思考或逐步执行过程。",
      "- 用户明确要求「详细步骤 / 过程 / 日志」时再展开；否则细节留在执行记录里，并提示可在「执行详情」查看。",
      "- 转告委派结果时只给摘要与保留意见，不倾倒对方完整过程。",
    ].join("\n");
  }

  private collaborationToolsFor(botId: string, kind: "main" | "sub"): Tool[] {
    if (kind === "sub") {
      return [
        createHistorySearchTool(
          botId,
          this.store,
          this.episodes,
          () => {
            const access = this.botTaskAccess.get(botId);
            return access
              ? { taskId: access.taskId, memoryScope: access.memoryScope }
              : undefined;
          },
          this.retrievalCache,
        ),
        ...this.buildSpecialistTaskTools(botId),
        ...this.buildNoteTools(botId),
        ...this.buildKnowledgeTools(botId),
      ];
    }
    const tools = this.buildBotTools(botId);
    if (botId === DEFAULT_BOT_ID) {
      // 默认主 Bot 走 TaskBrief 派发；旧的 bot_delegate 仅保留给非默认 main Bot。
      return [
        ...tools.filter((tool) => tool.name !== "bot_delegate"),
        ...this.buildKnowledgeTools(botId),
        ...this.buildVaultTools(botId),
        ...this.buildAdminTools(),
        ...this.buildCoordinatorTools(botId),
      ];
    }
    // 工作 Bot：保留自己的对话与管理工具，同时具备接任务、回报任务的能力。
    tools.push(
      ...this.buildSpecialistTaskTools(botId),
      ...this.buildKnowledgeTools(botId),
      ...this.buildVaultTools(botId),
    );
    return tools;
  }


  /** 异步派发：只启动专助手 Turn，立即返回；结果由 notifyTaskResult 回填 */
  private async dispatchTask(
    target: BotDefinition,
    record: TaskRecord,
    requesterBotId = DEFAULT_BOT_ID,
    requesterTurnId?: string,
  ): Promise<ToolResult> {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const taskId = record.brief.taskId;
    try {
      this.taskRequesters.set(taskId, { botId: requesterBotId, turnId: requesterTurnId });
      await this.startTurn(
        target.id,
        this.renderTaskPrompt(record.brief, record.attempts.length > 0, target),
        "task-" + taskId + "-" + randomUUID(),
        { taskId, internal: true },
      );
      this.broadcastHost({ type: "task.changed", id: taskId, action: "status" });
      return ok(
        JSON.stringify(
          {
            accepted: true,
            taskId,
            assigneeId: target.id,
            status: "assigned",
            message: "已派发，结果会异步回填；请继续对话，不要等待或轮询。",
          },
          null,
          2,
        ),
      );
    } catch (error) {
      this.taskRequesters.delete(taskId);
      const settled = await this.tasks.get(taskId).catch(() => null);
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

  /** 找到可委派的目标 Bot（按名字/id/别名，排除自己） */
  private async findDelegateTarget(fromBotId: string, raw: string): Promise<BotDefinition | null> {
    const token = raw.replace(/^@/, "").trim().toLowerCase();
    if (!token) return null;
    for (const state of this.states.values()) {
      if (state.record.botId === fromBotId) continue;
      const definition = await this.registry.get(state.record.botId);
      if (!definition || definition.status !== "active") continue;
      if (
        this.displayName(definition).toLowerCase() === token ||
        definition.id.toLowerCase() === token ||
        definition.alias?.toLowerCase() === token
      ) {
        return definition;
      }
    }
    return null;
  }

  /** Bot→Bot 异步委派：启动目标 Turn 后立即返回，目标结束后回填来源对话 */
  private async delegateToBot(
    fromBotId: string,
    toRaw: string,
    task: string,
  ): Promise<string> {
    const target = await this.findDelegateTarget(fromBotId, toRaw);
    if (!target) throw new Error("target bot not found: " + toRaw);
    const targetState = await this.ensureState(target.id);
    if (targetState.record.turns.some((turn) => turn.status === "running")) {
      throw new Error("target bot is busy: " + target.name);
    }
    const pendingForFrom = [...this.pendingDelegations.values()].filter(
      (entry) => entry.fromBotId === fromBotId,
    );
    if (pendingForFrom.length >= MAX_PENDING_DELEGATIONS) {
      throw new Error("too many pending delegations; wait for one to finish");
    }
    const duplicate = pendingForFrom.find(
      (entry) => entry.targetId === target.id && entry.task === task,
    );
    if (duplicate) {
      return (
        "已委派给「" +
        target.name +
        "」：" +
        task +
        "。同一任务正在后台执行，完成后会通知你。"
      );
    }
    const edge = fromBotId + "->" + target.id;
    const reverse = target.id + "->" + fromBotId;
    if (this.activeDelegations.has(edge)) {
      throw new Error("a delegation to " + target.name + " is already in progress");
    }
    if (this.activeDelegations.has(reverse)) {
      throw new Error("delegation cycle detected between " + fromBotId + " and " + target.id);
    }
    this.activeDelegations.add(edge);

    let started: StartTurnResult;
    try {
      started = await this.startTurn(target.id, task, "tool-" + randomUUID(), {
        forwardedBy: fromBotId,
      });
    } catch (error) {
      this.activeDelegations.delete(edge);
      throw error;
    }

    const timer = setTimeout(() => {
      const pending = this.pendingDelegations.get(started.turnId);
      if (!pending) return;
      this.logger?.({
        event: "web.delegate.timeout",
        fromBotId,
        targetId: pending.targetId,
        turnId: started.turnId,
      });
      void this.cancel(pending.targetId).catch(() => undefined);
    }, DELEGATION_TIMEOUT_MS);
    timer.unref?.();

    this.pendingDelegations.set(started.turnId, {
      fromBotId,
      targetId: target.id,
      targetName: target.name,
      task,
      startedAt: Date.now(),
      edge,
      timer,
    });
    this.logger?.({
      event: "web.delegate.started",
      fromBotId,
      targetId: target.id,
      turnId: started.turnId,
    });
    return (
      "已委派给「" +
      target.name +
      "」：" +
      task +
      "。对方在后台处理，完成后结果会自动出现在对话里；你可以继续做别的事。"
    );
  }

  /** 目标 Turn 终态后，把异步委派结果追加到来源对话 */
  private async completeAsyncDelegation(targetTurn: TurnView): Promise<void> {
    const pending = this.pendingDelegations.get(targetTurn.id);
    if (!pending) return;
    this.pendingDelegations.delete(targetTurn.id);
    clearTimeout(pending.timer);
    this.activeDelegations.delete(pending.edge);
    const from = this.states.get(pending.fromBotId);
    if (!from) return;

    const done = targetTurn.status === "done";
    const reply = (targetTurn.assistant?.content ?? "").trim();
    const now = Date.now();
    const summary = done
      ? await this.summarizeDelegation(from, pending.task, targetTurn)
      : reply
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 3)
          .join("\n")
          .slice(0, 400);
    const content = done
      ? "【" + pending.targetName + " 完成委派】\n" + summary
      : "【" +
        pending.targetName +
        " 委派失败" +
        (targetTurn.errorCode ? "（" + targetTurn.errorCode + "）" : "") +
        "】" +
        (summary ? "\n" + summary : "");
    const delegated: TurnView = {
      id: "turn-" + randomUUID(),
      botId: pending.fromBotId,
      clientTurnId: "delegate-" + randomUUID(),
      status: done
        ? "done"
        : targetTurn.status === "aborted"
          ? "aborted"
          : targetTurn.status === "interrupted"
            ? "interrupted"
            : "failed",
      startedAt: pending.startedAt,
      endedAt: targetTurn.endedAt ?? now,
      forwardedTo: pending.targetId,
      ...(targetTurn.errorCode ? { errorCode: targetTurn.errorCode } : {}),
      user: {
        id: "msg-" + randomUUID(),
        role: "user",
        content: "",
        createdAt: pending.startedAt,
      },
      assistant: {
        id: "msg-" + randomUUID(),
        role: "assistant",
        content,
        deliveryStatus: done ? "delivered" : "failed",
        createdAt: now,
      },
      tools: [],
    };
    from.record.turns.push(delegated);
    const note: Message = {
      role: "user",
      content:
        "[后台委派结果] " +
        pending.targetName +
        " 完成「" +
        pending.task +
        "」：\n" +
        (summary || targetTurn.errorCode || "无结果"),
    };
    from.runtime.appendContextMessage(note);
    from.record.messages.push(note);
    from.record.updatedAt = new Date().toISOString();
    await this.saveNow(from);
    await this.appendTurnEnd(from, delegated);
    await this.appendInboxTurnEnd(from, delegated);
    this.broadcastHost({ type: "bot.changed", id: pending.fromBotId, action: "turn.ended" });
    this.broadcast(from, (seq) => ({
      type: "conversation",
      conversation: this.metaOf(from),
      activeTurn: from.record.turns.find((turn) => turn.status === "running") ?? null,
      lastSeq: from.seq,
      epoch: this.epoch,
      seq,
    }));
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
      contextChars: this.maxContextChars,
      reasoningEffort: "auto",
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
      this.reasoningEffortFor(profile),
      profile.contextChars,
      this.enabledSkillsFor(profile),
      this.enabledMcpServersFor(profile),
      this.enabledMcpToolsFor(profile),
      this.enabledConnectorsFor(profile),
      profile.codeAgent,
      profile.codeAgentCapabilities,
    );
    runtime.restoreMessages(record.messages);
    const state: ConversationState = {
      record,
      kind: definition.kind,
      specialist: definition.specialist,
      group: definition.group,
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
      pendingSteer: [],
      steerTurns: new Map(),
    };
    this.states.set(botId, state);
    this.refreshRuntimeContext(state);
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

  /**
   * 创建 main Bot。内部 id 规则（统一约定）：
   * 1. 显式传 id 时优先使用，必须匹配 /^[a-z0-9][a-z0-9._-]*$/，重复直接 409；
   * 2. 名字含 ASCII 时取 ASCII slug（Researcher → researcher）；
   * 3. 纯中文名不再塌缩成 "bot"，改为 bot-<名字 sha256 前 8 位>，稳定且可区分；
   * 4. 委派时用 id、中文名或 alias 都能命中（见 findDelegateTarget / findSpecialist）。
   */
  async createBot(input: {
    name?: unknown;
    alias?: unknown;
    purpose?: unknown;
    avatar?: unknown;
    id?: unknown;
    group?: unknown;
  }): Promise<BotSummary> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 40) {
      throw new HttpError(422, "INVALID_INPUT", "name must be 1..40 characters");
    }
    let group: string | undefined;
    if (input.group !== undefined) {
      if (typeof input.group !== "string" || input.group.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "group must be at most 40 characters");
      }
      group = input.group.trim() || undefined;
    }
    const explicit = typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
    if (explicit && !/^[a-z0-9][a-z0-9._-]*$/.test(explicit)) {
      throw new HttpError(422, "INVALID_INPUT", "id 只能用小写字母、数字、点、下划线和连字符，且以字母或数字开头");
    }
    let base = explicit;
    if (!base) {
      base = name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
      if (!base || !/^[a-z0-9]/.test(base)) {
        base = "bot-" + createHash("sha256").update(name).digest("hex").slice(0, 8);
      }
    }
    if (explicit && (await this.registry.get(base))) {
      throw new HttpError(409, "BOT_ID_EXISTS", `bot id 已被占用：${base}`);
    }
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
      alias:
        typeof input.alias === "string" && input.alias.trim()
          ? input.alias.trim()
          : /[^\x00-\x7f]/.test(name)
            ? name
            : undefined,
      purpose:
        typeof input.purpose === "string" && input.purpose.trim()
          ? input.purpose.trim()
          : undefined,
      group,
    });
    const state = await this.ensureState(bot.id);
    const avatar = normalizeAvatar(input.avatar);
    if (avatar) {
      state.profile = { ...state.profile, avatar };
      await state.botSettings.save(state.profile);
    }
    this.broadcastHost({ type: "bot.changed", id: bot.id, action: "created" });
    return this.botSummaries().find((entry) => entry.id === bot.id)!;
  }

  /** 侧栏头像只吃「现在在做什么」；完成/失败展示交给客户端结合 lastTurn 处理 */
  private botPulse(active: TurnView | undefined): BotPhase {
    if (!active) return "idle";
    if (active.tools.some((tool) => tool.state === "running")) return "working";
    return "thinking";
  }

  private lastTurnOf(state: ConversationState): BotLastTurn | undefined {
    for (let index = state.record.turns.length - 1; index >= 0; index -= 1) {
      const turn = state.record.turns[index];
      if (!turn || turn.status === "running" || !turn.endedAt) continue;
      return {
        id: turn.id,
        status: turn.status,
        endedAt: turn.endedAt,
        ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
      };
    }
    return undefined;
  }

  botSummaries(includeSpecialists = false): BotSummary[] {
    const summaries: BotSummary[] = [];
    for (const state of this.states.values()) {
      if (!includeSpecialists && state.kind === "sub") continue;
      const active = state.record.turns.find((turn) => turn.status === "running");
      const unread = this.inboxUnread.get(state.record.botId) ?? 0;
      const lastTurn = this.lastTurnOf(state);
      summaries.push({
        id: state.record.botId,
        name: state.profile.name,
        ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
        // 唯一的主 Bot 是 DEFAULT_BOT_ID；其他 main-kind Bot 是可与人对话的工作 Bot。
        alias:
          state.kind === "sub"
            ? undefined
            : state.record.botId === DEFAULT_BOT_ID
              ? "main"
              : "worker",
        kind: state.kind,
        roleId: state.kind === "sub" ? "specialist" : "principal",
        group: state.group,
        status: "active",
        runtime: active ? "running" : "sleeping",
        phase: this.botPulse(active),
        ...(lastTurn ? { lastTurn } : {}),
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

  botDetail(botId: string): BotDetail {
    const state = this.states.get(botId);
    if (!state || state.kind === "sub") {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    const active = state.record.turns.find((turn) => turn.status === "running");
    const lastTurn = this.lastTurnOf(state);
    return {
      id: botId,
      name: state.profile.name,
      ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
      alias: botId === DEFAULT_BOT_ID ? "main" : "worker",
      kind: "main",
      roleId: "principal",
      group: state.group,
      status: "active",
      runtime: active ? "running" : "sleeping",
      phase: this.botPulse(active),
      ...(lastTurn ? { lastTurn } : {}),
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
      uiFontSize: this.defaults.uiFontSize,
      uiTheme: this.defaults.uiTheme,
      model: this.model,
      maxContextChars: this.maxContextChars,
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
    };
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
        hasApiKey:
          model.provider === "ollama" ||
          Boolean(model.apiKey ?? (model.provider === "deepseek" ? this.config.apiKey : "")),
      })),
      model: this.model,
      provider: entry.provider,
      maxSteps: this.defaults.maxSteps,
      maxToolCalls: this.defaults.maxToolCalls,
      defaultWorkspace: this.defaults.workspace,
      hostName: this.defaults.hostName,
      fallbackModel: this.fallbackModel,
      uiFontSize: this.defaults.uiFontSize,
      uiTheme: this.defaults.uiTheme,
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
      { name: "web_search", risk: "read", description: "联网搜索，返回标题、链接与摘要" },
      { name: "workspace_search", risk: "read", description: "在工作区文件里按关键词定位代码与文档" },
      { name: "image_generate", risk: "write", description: "根据提示词生成图片并保存到工作区" },
      ...(this.allowBash
        ? [{ name: "bash", risk: "destructive", description: "在 workspace 内执行命令" }]
        : []),
    ];
    const kind = this.states.get(botId)?.kind ?? "main";
    const collaboration =
      kind === "sub"
        ? [
            createHistorySearchTool(botId, this.store, this.episodes, undefined, this.retrievalCache),
            ...this.buildSpecialistTaskTools(botId),
            ...this.buildNoteTools(botId),
          ]
        : [
            ...(botId === DEFAULT_BOT_ID
              ? [...this.buildAdminTools(), ...this.buildCoordinatorTools(botId)]
              : []),
            ...(botId === DEFAULT_BOT_ID
              ? this.buildBotTools(botId).filter((tool) => tool.name !== "bot_delegate")
              : [
                  ...this.buildBotTools(botId),
                  ...this.buildSpecialistTaskTools(botId),
                ]),
          ];
    const extra = collaboration.map((tool) => ({
      name: tool.name,
      risk: tool.risk,
      description: tool.description,
    }));
    const profile = this.states.get(botId)?.profile;
    const codeOnly = profile?.codeAgent?.codeOnly === true;
    return [
      ...core,
      ...extra,
      ...(codeOnly
        ? []
        : this.mcp.toolSummaries().map((tool) => ({
            name: tool.name,
            risk: tool.risk,
            description: tool.description,
          }))),
      ...(codeOnly
        ? []
        : this.connectorPackageDefinitions()
            .filter((pkg) => this.enabledConnectorsFor(profile ?? ({} as BotSettings)).includes(pkg.id))
            .flatMap((pkg) =>
              pkg.tools.map((tool) => ({
                name: tool.name,
                risk: tool.risk,
                description: tool.description,
              })),
            )),
      ...(this.states.get(botId)?.profile.codeAgent
        ? [
            { name: "code_task", risk: "destructive", description: "把编码任务派给挂载的执行手" },
            { name: "code_status", risk: "read", description: "查看执行手任务状态" },
            { name: "code_redirect", risk: "write", description: "运行中追加指令（当前不支持，需先取消再重派）" },
            { name: "code_cancel", risk: "write", description: "终止当前编码任务" },
          ]
        : []),
    ];
  }

  /** 每 Bot 设置视图（右键 Bot 卡片） */
  botSettingsView(botId: string): BotSettingsView {
    const state = this.states.get(botId);
    if (!state) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    const groups = Array.from(
      new Set(
        [...this.states.values()]
          .map((entry) => entry.group?.trim())
          .filter((group): group is string => Boolean(group)),
      ),
    ).sort((a, b) => a.localeCompare(b, "zh-CN"));
    return {
      botId,
      name: state.profile.name,
      ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
      group: state.group,
      groups,
      workspace: state.profile.workspace,
      model: state.profile.model,
      models: this.models.map((entry) => entry.name),
      maxSteps: state.profile.maxSteps,
      maxToolCalls: state.profile.maxToolCalls,
      contextChars: state.profile.contextChars,
      reasoningEffort: state.profile.reasoningEffort,
      context: "auto-summary",
      soul: this.soulCache.get(botId) ?? "",
      availableTools: this.availableToolsFor(botId),
      enabledTools: state.profile.enabledTools ?? this.availableToolsFor(botId).map((t) => t.name),
      availableSkills: this.availableSkillsFor(),
      enabledSkills: this.enabledSkillsFor(state.profile),
      availableMcpServers: this.mcp.status().map((status) => ({
        name: status.name,
        transport: status.transport,
        state: status.state,
        toolCount: status.tools.length,
      })),
      enabledMcpServers: this.enabledMcpServersFor(state.profile),
      enabledMcpTools: this.enabledMcpToolsFor(state.profile),
      availableConnectors: this.connectorViewsCache.filter(
        (view) => view.enabled && view.trusted,
      ),
      enabledConnectors: this.enabledConnectorsFor(state.profile),
      availableCodeAgents: this.codeAgentViews,
      codeAgent: state.profile.codeAgent ?? null,
      codeAgentCapabilities: state.profile.codeAgentCapabilities ?? {},
      codeAgentWorkspaceReady: existsSync(path.join(state.profile.workspace, ".git")),
      kind: state.kind,
    };
  }

  /** 刷新执行手安装状态；安装/卸载后调用，视图读取缓存 */
  /** 未显式设置时，默认只启用已安装（managed）技能；本地目录技能需手动开启 */
  private enabledSkillsFor(profile: BotSettings): string[] {
    if (profile.enabledSkills !== undefined) return profile.enabledSkills;
    return this.skills.registry
      .list()
      .filter((skill) => skill.origin === "managed")
      .map((skill) => skill.name);
  }

  /** 技能库里的全部技能（每 Bot 开关用；不含版本细节） */
  private availableSkillsFor(): SkillSummaryView[] {
    const counts = this.skillEnabledCounts();
    return this.skills.registry.list().map((meta) => ({
      name: meta.name,
      description: meta.description,
      triggers: meta.triggers,
      userInvocable: meta.userInvocable,
      whenToUse: meta.whenToUse,
      origin: meta.origin,
      userEdited: false,
      editable: meta.origin === "managed",
      removable: meta.origin === "managed",
      enabledBots: counts.get(meta.name) ?? 0,
    }));
  }

  /** 每个技能被多少个 Bot 启用；enabledSkills 为 undefined 表示该 Bot 全部启用 */
  private skillEnabledCounts(): Map<string, number> {
    const names = this.skills.registry.list().map((skill) => skill.name);
    const available = new Set(names);
    const managed = this.skills.registry
      .list()
      .filter((skill) => skill.origin === "managed")
      .map((skill) => skill.name);
    const counts = new Map<string, number>();
    for (const state of this.states.values()) {
      const enabled = state.profile.enabledSkills;
      const list = enabled === undefined ? managed : enabled.filter((name) => available.has(name));
      for (const name of list) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }

  private withSkillCounts(view: SkillLibraryView): SkillLibraryView {
    const counts = this.skillEnabledCounts();
    return {
      ...view,
      skills: view.skills.map((skill) => ({
        ...skill,
        enabledBots: counts.get(skill.name) ?? 0,
      })),
    };
  }

  /** 技能库视图（全局 Skills 页） */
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

  /** 该 Bot 是否有可插话的运行中 Turn（影子 Turn 不算） */
  hasSteerableTurn(botId: string): boolean {
    return this.states.get(botId)?.activeTurnId != null;
  }

  async snapshot(botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> {
    const state = await this.ensureState(botId);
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
      contextUsage: this.contextUsageOf(state),
    };
  }

  /** 新建对话：归档旧对话并清空当前上下文；进行中的 Turn 不允许重置。 */
  async resetConversation(botId: string, archive = true): Promise<ConversationSnapshot> {
    const state = await this.ensureState(botId);
    if (state.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_RUNNING", "conversation has a running turn");
    }
    if (archive) await this.store.archive(botId);
    const now = new Date().toISOString();
    state.record = {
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
    state.seq += 1;
    state.ring = [];
    state.activeTurnId = null;
    state.activeController = null;
    state.pendingSteer = [];
    state.sessionState = null;
    state.record.summary = undefined;
    state.runtime.reset();
    await this.saveNow(state);
    this.broadcastHost({ type: "bot.changed", id: botId, action: "conversation.reset" });
    return this.snapshot(botId);
  }

  /** 设置页的模型连通性检查；不写设置，只发一次最小请求。 */
  async testModel(input: {
    name?: unknown;
    provider?: unknown;
    model?: unknown;
    baseUrl?: unknown;
    apiKey?: unknown;
  }): Promise<{
    ok: boolean;
    latencyMs: number;
    error?: { code: string; message: string };
  }> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const existing = this.models.find((entry) => entry.name === name);
    const provider = isModelProvider(input.provider)
      ? input.provider
      : existing?.provider ?? "deepseek";
    const model =
      typeof input.model === "string" && input.model.trim()
        ? input.model.trim()
        : existing?.model ?? "";
    const baseUrl =
      typeof input.baseUrl === "string" && input.baseUrl.trim()
        ? input.baseUrl.trim()
        : existing?.baseUrl ?? "";
    if (!model || !/^https?:\/\//.test(baseUrl)) {
      return {
        ok: false,
        latencyMs: 0,
        error: { code: "INVALID_INPUT", message: "模型 ID 与接口地址不能为空" },
      };
    }
    const apiKey =
      (typeof input.apiKey === "string" && input.apiKey.trim()) ||
      existing?.apiKey ||
      (provider === "deepseek" ? this.config.apiKey : "");
    if (!apiKey && provider !== "ollama") {
      return {
        ok: false,
        latencyMs: 0,
        error: { code: "AUTH_REQUIRED", message: "缺少 API key" },
      };
    }
    const started = Date.now();
    try {
      const client = createProvider({
        apiKey,
        baseUrl,
        model,
        provider,
        timeoutMs: 15_000,
      });
      for await (const event of client.complete({
        model,
        messages: [{ role: "user", content: "Reply with OK." }],
        tools: [],
        maxTokens: 8,
        signal: AbortSignal.timeout(15_000),
      })) {
        if (event.type === "done") break;
      }
      return { ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      const status = error instanceof ProviderError ? error.status : 0;
      const code =
        status === 401 || status === 403
          ? "AUTH_FAILED"
          : status === 404
            ? "MODEL_NOT_FOUND"
            : status === 499
              ? "TIMEOUT"
              : "PROVIDER_ERROR";
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: {
          code,
          message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        },
      };
    }
  }

  /** 上下文用量：system 提示词 + 工具 schema + 对话消息，按 Bot 自己的预算计算 */
  private contextUsageOf(state: ConversationState): ContextUsageView {
    const messages = state.runtime.getMessages();
    const systemMessage = messages[0]?.role === "system" ? messages[0] : undefined;
    const system =
      (systemMessage ? messageChars(systemMessage) : 0) + state.runtime.contextOverheadChars();
    const rest = systemMessage ? messages.slice(1) : [...messages];
    const conversation = messagesChars(rest);
    const tools = this.runtimeToolChars.get(state.runtime) ?? 0;
    const limit = Math.max(1, state.profile.contextChars);
    const used = system + tools + conversation;
    const cacheRead = state.record.usage.cacheReadTokens;
    const input = state.record.usage.inputTokens;
    return {
      used,
      limit,
      ratio: Math.min(1, used / limit),
      breakdown: { system, tools, messages: conversation },
      ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
      ...(state.record.usage.promptCacheMissTokens !== undefined
        ? { promptCacheMissTokens: state.record.usage.promptCacheMissTokens }
        : {}),
      ...(cacheRead !== undefined && input > 0 ? { cacheHitRatio: cacheRead / input } : {}),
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
      const name = this.displayName(definition).toLowerCase();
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
          ? await this.summarizeDelegation(from, shadow.user.content, targetTurn)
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
    task: string,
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
              task.slice(0, 2_000) +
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


  /**
   * 编辑/重新生成某一轮：把该轮及其之后的 Turn 从当前上下文移除，
   * 再用新文本重跑。一个 Bot 仍只有一条会话，log.jsonl 的完整记录不删除。
   */
  async replayTurn(
    botId: string,
    turnId: string,
    input: string,
    clientTurnId: string,
    options: { attachments?: unknown } = {},
  ): Promise<StartTurnResult> {
    if (this.closing) {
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

    // TurnView 没有 message id 关联；按“每轮一条主 user + 若干插话”的顺序定位消息边界。
    const skippedUsers = state.record.turns
      .slice(0, index)
      .reduce((sum, turn) => sum + 1 + (turn.userMessages?.length ?? 0), 0);
    let seen = 0;
    let cut = 0;
    for (let i = 0; i < state.record.messages.length; i += 1) {
      if (state.record.messages[i]!.role !== "user") continue;
      if (seen === skippedUsers) {
        cut = i;
        break;
      }
      seen += 1;
    }
    // 压缩可能已经把早期 user 消息换成摘要：此时只保留 system 上下文。
    if (cut === 0) cut = Math.min(state.record.messages.length, 1);

    const removed = state.record.turns.slice(index);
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
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({ type: "turn.replaced", turnId, seq }));

    return await this.startTurn(botId, text, clientTurnId, options);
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
    if (this.closing) {
      throw new HttpError(503, "HOST_CLOSING", "host is shutting down");
    }
    const state = await this.ensureState(botId);
    if (state.kind === "sub" && !options.taskId) {
      throw new HttpError(
        403,
        "BOT_NOT_USER_FACING",
        "specialist bots cannot be addressed directly",
      );
    }
    const text = typeof input === "string" ? input.trim() : "";
    const attachments = await this.normalizeAttachments(botId, options.attachments);
    const attachmentContent = await prepareAttachmentContent(attachments, (relative) =>
      this.readUpload(botId, relative),
    );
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

    const runningTurn = state.record.turns.find((turn) => turn.status === "running");
    if (runningTurn) {
      // 只有主 Bot 自己正在执行的 Turn 可以插话；影子 Turn/专助手 Turn 仍按忙处理
      if (state.kind !== "main" || state.activeTurnId !== runningTurn.id) {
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

    const prefetched = await this.prefetchHistoryFor(state, text);
    this.refreshRuntimeContext(state, text, prefetched);
    state.activeRun = this.runTurn(
      state,
      turn,
      text + attachmentManifest(attachments) + attachmentContent.text,
      baseMessages,
      controller,
      attachmentContent.images,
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


  isClosing(): boolean {
    return this.closing;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.stopConfigWatch();
    for (const [id, pending] of this.pendingApprovals) {
      clearTimeout(pending.timer);
      pending.resolve(false);
      this.pendingApprovals.delete(id);
    }
    // 工作流审批保留在磁盘状态里，重启后由 recoverWorkflowRuns 用同一 id 重新注册。
    for (const pending of this.workflowApprovals.values()) {
      clearTimeout(pending.timer);
    }
    this.workflowApprovals.clear();
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.fileWatcher?.close();
    this.fileWatcher = null;
    this.triggerSeen.clear();
    for (const cleanup of [...this.scheduledCompletionCleanups]) cleanup();
    if (this.mcpRebuildTimer) {
      clearTimeout(this.mcpRebuildTimer);
      this.mcpRebuildTimer = null;
    }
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
    // 后台整合/知识库维护可能仍在跑 git；必须等它们结束再允许清理临时目录。
    while (this.backgroundTasks.size > 0) {
      await Promise.all([...this.backgroundTasks].map((task) => task.catch(() => undefined)));
    }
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
    const ratio = total / Math.max(1, state.profile.contextChars);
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
      this.refreshRuntimeContext(state);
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
    if (before < Math.floor(state.profile.contextChars * 0.7)) return;
    const plan = planCompaction(state.record.messages, Math.floor(state.profile.contextChars * 0.35));
    if (!plan) return;
    const system =
      state.record.messages[0]?.role === "system" ? state.record.messages[0] : undefined;
    try {
      const entry = this.modelEntry(state.profile.model);
      const summary = await summarizeHistory(
        this.providerFor(entry),
        entry.model,
        state.record.summary ?? "",
        plan.head,
        AbortSignal.timeout(60_000),
      );
      state.record.summary = summary;
      state.record.messages = system ? [system, ...plan.tail] : [...plan.tail];
      this.retrievalCache.invalidate();
      // 窗口换了，检查点游标从新窗口重新计数；会话状态本身保留
      state.record.checkpoint = { covered: 0, fired: [] };
      state.runtime.restoreMessages(state.record.messages);
      this.refreshRuntimeContext(state);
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

  // ── 定时任务 ────────────────────────────────────────────────────────────────


  /** 危险工具执行前的用户确认；无 UI 连接时直接拒绝，定时任务不会无限等待。 */
  async requestToolApproval(
    botId: string,
    tool: string,
    risk: string,
    input: unknown,
  ): Promise<boolean> {
    if (this.hostSubscribers.size === 0) return false;
    const id = "approval-" + randomUUID();
    const preview = JSON.stringify(input).slice(0, 4_000);
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(id);
        this.broadcastHost({ type: "approval.resolved", id, approved: false });
        resolve(false);
      }, 120_000);
      timer.unref?.();
      this.pendingApprovals.set(id, { resolve, timer, botId });
      this.broadcastHost({
        type: "approval.requested",
        id,
        botId,
        tool,
        risk,
        input: preview,
        createdAt: Date.now(),
      });
    });
  }

  resolveApproval(id: string, approved: boolean): void {
    const workflow = this.workflowApprovals.get(id);
    if (workflow) {
      clearTimeout(workflow.timer);
      this.workflowApprovals.delete(id);
      workflow.resolve(approved);
      this.broadcastHost({ type: "approval.resolved", id, approved });
      return;
    }
    const pending = this.pendingApprovals.get(id);
    if (!pending) throw new HttpError(404, "APPROVAL_NOT_FOUND", "approval not found");
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(id);
    pending.resolve(approved);
    this.broadcastHost({ type: "approval.resolved", id, approved });
  }

  /** 定时/事件触发器启动工作流；返回运行 id 供运行记录关联。 */
  async runWorkflowForTrigger(
    workflowId: string,
    trigger?: import("@hl/protocol").ScheduledTaskRunView["trigger"],
    source?: { taskId: string; runId: string },
  ): Promise<string> {
    return await this.runWorkflow(workflowId, trigger, source);
  }

  async patchScheduledRun(
    taskId: string,
    runId: string,
    patch: Partial<ScheduledTaskRunView>,
  ): Promise<ScheduledTaskRunView | null> {
    return await this.scheduledTasks.patchRun(taskId, runId, patch);
  }

  /** 工作流 agent 步骤复用定时任务的 Bot 执行路径，但不写定时任务运行记录。 */
  async runWorkflowAgent(
    botId: string,
    prompt: string,
    stepId: string,
  ): Promise<{ status: "succeeded" | "failed"; summary?: string; error?: string }> {
    const now = Date.now();
    const task: ScheduledTaskRecord = {
      id: "wf-" + stepId,
      name: "工作流步骤",
      prompt,
      botId,
      repeat: "once",
      time: "00:00",
      enabled: true,
      nextRunAt: 0,
      createdAt: now,
      updatedAt: now,
      runs: [],
    };
    const result = await this.executeScheduledTask(task, now, undefined, {
      internal: true,
      idPrefix: "wf",
    });
    return {
      status: result.status === "succeeded" ? "succeeded" : "failed",
      summary: result.summary,
      error: result.error,
    };
  }

  /** 人工卡点：复用审批事件与 API，但保留独立 id 与超时。 */
  async requestWorkflowApproval(input: {
    id: string;
    runId: string;
    stepId: string;
    botId: string;
    title: string;
    context: string;
    timeoutMs: number;
  }): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.workflowApprovals.delete(input.id);
        this.broadcastHost({ type: "approval.resolved", id: input.id, approved: false });
        resolve(false);
      }, Math.min(Math.max(input.timeoutMs, 1_000), 2_147_000_000));
      timer.unref?.();
      this.workflowApprovals.set(input.id, {
        runId: input.runId,
        stepId: input.stepId,
        resolve,
        timer,
      });
      this.broadcastHost({
        type: "approval.requested",
        id: input.id,
        botId: input.botId,
        tool: input.title,
        risk: "workflow",
        input: input.context,
        createdAt: Date.now(),
        source: "workflow",
        title: input.title,
        workflowRunId: input.runId,
        stepId: input.stepId,
        context: input.context,
      });
    });
  }

  async dispatchWorkflowNotification(
    event: {
      kind: "workflow.finished" | "approval.requested";
      title: string;
      message: string;
      status?: string;
      workflowName: string;
      stepLabel?: string;
      summary?: string;
      error?: string;
      createdAt: number;
    },
    channels: NotificationChannel[] | undefined,
  ): Promise<NotificationDeliveryView[]> {
    return await notificationDispatcher.dispatch(event, channels, {
      callConnector: (input) => this.notificationCallConnector(input),
      resolveSecret: (ref) => this.notificationResolveSecret(ref),
      startSkill: (botId, prompt) => this.notificationStartSkill(botId, prompt),
      logger: this.logger,
    });
  }

  /** 通知通道的执行边界：连接器调用、保险库解析与技能触发都从这里进入。 */
  async notificationCallConnector(
    input: ConnectorCallInput,
  ): Promise<{ ok: boolean; error?: { message: string } }> {
    return await this.connectors.call(input);
  }

  async notificationResolveSecret(ref: string): Promise<string | null> {
    const value = await this.vault.resolve(ref);
    if (value === null) return null;
    const itemId = ref.startsWith("vault://") ? ref.slice("vault://".length).split("/")[0] ?? "" : "";
    if (itemId) {
      await this.vault
        .recordUse({ itemId, botId: "automation", purpose: "notification" })
        .catch(() => undefined);
    }
    return value;
  }

  async notificationStartSkill(botId: string, prompt: string): Promise<unknown> {
    return await this.startTurn(botId, prompt, "notify-" + randomUUID(), { internal: true });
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

  /** 任务完成后把紧凑结果异步回填请求方；不等待主 Bot 回复 */
  private async notifyTaskResult(taskId: string, turn: TurnView): Promise<void> {
    const requester = this.taskRequesters.get(taskId);
    if (!requester) return;
    this.taskRequesters.delete(taskId);
    const record = await this.tasks.get(taskId);
    if (!record?.result) return;
    await this.deliverAsyncNote(
      requester.botId,
      formatTaskResultNote(record),
      "后台任务结果已回填，请把结论和保留意见转告用户。",
      { event: "web.task.notify.error", taskId, turnId: turn.id },
    );
  }

  /** 把异步事件写入目标 Bot 会话；忙时走 steer 队列，空闲时触发一次内部 Turn */
  private async deliverAsyncNote(
    botId: string,
    content: string,
    triggerPrompt: string,
    logContext: Record<string, unknown> = {},
  ): Promise<void> {
    const state =
      this.states.get(botId) ?? (await this.ensureState(botId).catch(() => null));
    if (!state) return;
    const eventContent = "[ASYNC_EVENT]\n" + content;
    if (state.activeTurnId) {
      // 目标正在和用户对话：写入 runtime 与落库，但不新开 Turn、不阻塞沟通。
      state.runtime.appendContextMessage({ role: "user", content: eventContent });
      state.record.messages.push({ role: "user", content: eventContent });
      state.record.updatedAt = new Date().toISOString();
      await this.saveNow(state);
      this.broadcast(state, (seq) => ({
        type: "conversation",
        conversation: this.metaOf(state),
        activeTurn: state.record.turns.find((turn) => turn.status === "running") ?? null,
        lastSeq: seq,
        seq,
        epoch: this.epoch,
      }));
      return;
    }
    state.runtime.appendContextMessage({ role: "user", content: eventContent });
    state.record.messages.push({ role: "user", content: eventContent });
    state.record.updatedAt = new Date().toISOString();
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({
      type: "conversation",
      conversation: this.metaOf(state),
      activeTurn: null,
      lastSeq: seq,
      seq,
      epoch: this.epoch,
    }));
    // 不自动开启新的主 Bot Turn：结果只作为事件进入会话，等下一次用户对话时转告，
    // 避免打扰用户当前沟通。triggerPrompt/logContext 保留给未来可配置的主动转告策略。
    void triggerPrompt;
    void logContext;
  }

  private async runTurn(
    state: ConversationState,
    turn: TurnView,
    input: string,
    baseMessages: Message[],
    controller: AbortController,
    images: ImageInput[] = [],
  ): Promise<void> {
    let terminal = false;
    try {
      for await (const event of state.runtime.run(input, controller.signal, images)) {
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
            if (usage.cacheReadTokens !== undefined) {
              state.record.usage.cacheReadTokens =
                (state.record.usage.cacheReadTokens ?? 0) + usage.cacheReadTokens;
            }
            if (usage.promptCacheMissTokens !== undefined) {
              state.record.usage.promptCacheMissTokens =
                (state.record.usage.promptCacheMissTokens ?? 0) + usage.promptCacheMissTokens;
            }
          }
          const meta = this.runtimePromptMeta.get(state.runtime);
          const runtimeMessages = state.runtime.getMessages();
          this.logger?.({
            event: "web.request.context",
            botId: state.record.botId,
            turnId: turn.id,
            systemChars: meta?.systemChars ?? 0,
            dynamicChars: state.runtime.contextOverheadChars(),
            toolsChars: this.runtimeToolChars.get(state.runtime) ?? 0,
            historyChars: messagesChars(runtimeMessages.slice(1)),
            messages: runtimeMessages.length,
            systemFingerprint: meta?.system ?? "",
            toolsFingerprint: meta?.tools ?? "",
            cacheReadTokens: usage?.cacheReadTokens ?? 0,
            promptCacheMissTokens: usage?.promptCacheMissTokens ?? 0,
            cacheHitRatio:
              usage && usage.cacheReadTokens !== undefined && usage.inputTokens > 0
                ? usage.cacheReadTokens / usage.inputTokens
                : 0,
          });
          state.record.messages = state.runtime.snapshotMessages();
          this.retrievalCache.invalidate();
          // 在线只落待整合队列；提升事实与情景写入交给空闲 Worker
          await this.enqueueConsolidation(state, turn);
          await this.completeTaskTurn(state, turn, "done");
          await this.notifyTaskResult(turn.taskId ?? "", turn);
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
          await this.completeAsyncDelegation(turn);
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
      if (turn.taskId && this.botTasks.get(turn.botId) === turn.taskId) {
        this.botTasks.delete(turn.botId);
      }
      if (turn.taskId && this.botTaskAccess.get(turn.botId)?.taskId === turn.taskId) {
        this.botTaskAccess.delete(turn.botId);
      }
      await this.resumeLeftoverSteer(state, turn);
    }
  }

  /** Turn 结束前仍未被 runtime 拉取的插话：从旧 Turn 移出，自动开一轮新 Turn */
  private async resumeLeftoverSteer(
    state: ConversationState,
    turn: TurnView,
  ): Promise<void> {
    for (const [clientTurnId, turnId] of state.steerTurns) {
      if (turnId === turn.id) state.steerTurns.delete(clientTurnId);
    }
    if (state.pendingSteer.length === 0) return;
    const leftovers = state.pendingSteer.splice(0);
    const ids = new Set(leftovers.map((message) => message.id));
    if (turn.userMessages) {
      turn.userMessages = turn.userMessages.filter((message) => !ids.has(message.id));
      if (turn.userMessages.length === 0) delete turn.userMessages;
    }
    state.record.updatedAt = new Date().toISOString();
    await this.saveNow(state);
    this.broadcast(state, (seq) => ({
      type: "conversation",
      conversation: this.metaOf(state),
      activeTurn: null,
      lastSeq: state.seq,
      epoch: this.epoch,
      seq,
    }));
    const text = leftovers
      .map((message) => message.content.trim())
      .filter(Boolean)
      .join("\n\n");
    if (!text) return;
    setTimeout(() => {
      void this.startTurn(state.record.botId, text, "steer-" + randomUUID()).catch(
        (error) => {
          this.logger?.({
            event: "web.steer.resume.error",
            botId: state.record.botId,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    }, 0);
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
    if (event.type === "tool_call" || event.type === "tool_result") {
      // 侧栏所有 Bot 都要在「思考」和「跑工具」之间切换，不能只靠当前对话的 SSE。
      this.broadcastHost({ type: "bot.changed", id: turn.botId, action: "phase" });
    }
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
    await this.notifyTaskResult(turn.taskId ?? "", turn);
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
    await this.completeAsyncDelegation(turn);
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

/** 子 Bot 协作请求的主 Bot 注入文本 */
/** 异步回填给主 Bot 的紧凑结果：保留意见与待决项必须全文 inline */
function formatTaskResultNote(record: TaskRecord): string {
  const result = record.result;
  const lines = [
    "[后台任务结果] " + record.brief.taskId,
    "状态：" + record.status,
    "目标：" + record.brief.goal,
    "结论：" + (result?.summary ?? "无结果"),
  ];
  if (result?.caveats?.length) {
    lines.push("保留意见：", ...result.caveats.map((item) => "- " + item));
  }
  if (result?.userDecisionsNeeded?.length) {
    lines.push("待用户决定：", ...result.userDecisionsNeeded.map((item) => "- " + item));
  }
  if (result?.nextSuggested) lines.push("建议下一步：" + result.nextSuggested);
  if (result?.deliverables?.length) {
    lines.push(
      "交付物：",
      ...result.deliverables.map((item) => {
        const label = item.label || item.kind || "交付物";
        return "- " + label + (item.ref ? " → " + item.ref : "");
      }),
    );
  }
  lines.push("完整记录可用 task_detail 按 taskId 查看。");
  const text = lines.join("\n");
  return text.length > 8_000 ? text.slice(0, 8_000) + "\n[truncated]" : text;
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


// 分层门面：知识库 / Vault / 技能 / MCP 等 API 分散在 manager/ 下，
// 这里通过原型装配挂回 BotManager，保持对外调用方式不变。
export interface BotManager
  extends KnowledgeApi,
    VaultApi,
    SkillsApi,
    McpApi,
    TaskTools,
    MemoryTools,
    KnowledgeTools,
    VaultTools,
    AdminTools,
    ScheduledApi,
    WorkflowApi,
    ConnectorApi,
    CodeAgentApi,
    MemoryApi,
    UploadsApi,
    SettingsApi,
    HistoryApi {
  hasRunningTurn(): boolean;
  reloadMcp(action: "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed", name?: string): Promise<void>;
}
Object.assign(
  BotManager.prototype,
  knowledgeApi,
  vaultApi,
  skillsApi,
  mcpApi,
  taskTools,
  memoryTools,
  knowledgeTools,
  vaultTools,
  adminTools,
  scheduledApi,
  workflowApi,
  connectorApi,
  codeAgentApi,
  memoryApi,
  uploadsApi,
  settingsApi,
  historyApi,
);

// MCP 热更新仍需要在配置监听里复用这两个内部动作。
function mcpCtx(manager: BotManager) {
  return manager as unknown as Parameters<typeof mcpHasRunningTurn>[0];
}
BotManager.prototype.hasRunningTurn = function hasRunningTurn(this: BotManager) {
  return mcpHasRunningTurn(mcpCtx(this));
};
BotManager.prototype.reloadMcp = async function reloadMcp(
  this: BotManager,
  action: Parameters<typeof mcpReload>[1],
  name?: string,
) {
  await mcpReload(mcpCtx(this), action, name);
};
