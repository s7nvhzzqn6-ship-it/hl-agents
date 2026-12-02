import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createProvider, ProviderError } from "@hl/ai";
import type { Message, Provider, ReasoningEffort } from "@hl/ai";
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
  acquireWorkspaceAttach,
  adapterFor,
  anyInstalling,
  attachSession,
  CodeAgentConfigStore,
  CodeAgentSessionStore,
  createCodeAgentTools,
  configEnv,
  configView,
  ensureGitRepo,
  installAdapter,
  isProvider,
  isWorkspaceAttached,
  listAdapters,
  releaseWorkspaceAttach,
  listProviderViews,
  normalizeProviderConfig,
  probeAdapterBinary,
} from "@hl/code-agents";
import { existsSync } from "node:fs";
import type { AppConfig, HarnessOptions, McpServerConfig } from "@hl/harness";
import type {
  CodeAgentConfigView,
  CodeAgentProvider,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
  CodeAgentSettings,
} from "@hl/protocol";
import type {
  AttachmentView,
  BotDetail,
  BotLastTurn,
  BotOptionView,
  BotPhase,
  BotSettingsView,
  BotSummary,
  ConversationMeta,
  ConversationSnapshot,
  ContextUsageView,
  CoordinationRequest,
  FactProposalStatus,
  FactProposalView,
  HostEvent,
  InboxEntryView,
  InboxView,
  Material,
  McpCatalogEntry,
  McpImportResultView,
  McpImportSourceView,
  McpServerView,
  McpTestResultView,
  ConnectorSourceView,
  ConnectorToolView,
  ConnectorUpdateView,
  ConnectorView,
  MemoryScope,
  MessageView,
  ServerEvent,
  ScheduledTaskRunView,
  ScheduledTasksView,
  ScheduledTaskView,
  SettingsView,
  SkillInstallPreviewView,
  SkillInstallResultView,
  SkillLibraryView,
  SkillSummaryView,
  SkillUpdateView,
  SkillView,
  SpecialistProfile,
  StartTurnResult,
  TaskBrief,
  TaskStatus,
  TaskView,
  TurnView,
  VaultItemView,
  VaultKind,
  VaultProposalView,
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
import { ConnectorLibrary, ConnectorLibraryError } from "./connector-library.ts";
import type { ConnectorCallResult } from "./connector-library.ts";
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
  isReasoningEffortSetting,
  normalizeAvatar,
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
import {
  nextRunAfter,
  ScheduledTaskError,
  ScheduledTaskStore,
  type ScheduledTaskRecord,
} from "./scheduled-tasks.ts";
import { filterFactsByScope, keyInScope, mergeSharedFacts } from "./memory-scope.ts";
import { FactProposalStore, type FactProposalRecord } from "./fact-proposals.ts";
import { PrivateNotesStore } from "./notes.ts";
import { KnowledgeError, KnowledgeStore, type KnowledgeWriteInput } from "./knowledge.ts";
import { CredentialVault, hostAllowed, type VaultFieldInput } from "./vault.ts";
import { SecretDetectedError } from "./secrets.ts";
import { SkillLibrary, SkillLibraryError } from "./skills.ts";
import {
  buildMcpViews,
  MCP_DEMO_SERVER,
  McpServerError,
  McpServerStore,
  normalizeMcpServer,
  parseServerDocument,
  toMcpToolView,
  type MergedMcpServer,
} from "./mcp-servers.ts";
import { mergeCatalog, normalizeCatalog } from "./mcp-catalog.ts";

/** 保管库字段入参校验：只接受 { key, label?, value, secret? } */
function parseVaultFields(raw: unknown): VaultFieldInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(422, "VAULT_INVALID", "fields must be an array");
  }
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new HttpError(422, "VAULT_INVALID", "fields[" + index + "] must be an object");
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.key !== "string" || !item.key.trim()) {
      throw new HttpError(422, "VAULT_INVALID", "fields[" + index + "].key is required");
    }
    return {
      key: item.key,
      ...(typeof item.label === "string" ? { label: item.label } : {}),
      value: typeof item.value === "string" ? item.value : "",
      ...(item.secret === true || item.secret === false ? { secret: item.secret } : {}),
    };
  });
}

const MAX_RING = 2000;
const MAX_INPUT = 32_000;
/** pi 各家 provider 对应的 API key 环境变量名 */
const PI_KEY_ENV: Record<string, string> = {
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  qwen: "DASHSCOPE_API_KEY",
  kimi: "MOONSHOT_API_KEY",
};
const RETRIEVAL_TTL_MS = 5 * 60 * 1000;
const HISTORY_CUE = /上次|之前|先前|记得|约定|截止|哪天|什么时候|说过|曾经|曾经问|历史|去年|上个月|上周|前几天|早先|此前/;
const MAX_ATTACHMENTS = 8;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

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
/** 只接受 host 自己写入的上传路径，避免客户端指向任意 workspace 文件 */
const UPLOAD_PATH = /^\.hl\/uploads\/\d{4}-\d{2}-\d{2}\/att-[A-Za-z0-9-]+(?:\.[A-Za-z0-9]{1,10})?$/;
const MAX_CLIENT_TURN_ID = 120;
/** 全局并发 Turn 上限；超出直接 429，不排队 */
const MAX_RUNNING_TURNS = 2;
/** 单个 Bot 同时挂起的异步委派上限 */
const MAX_PENDING_DELEGATIONS = 5;
/** 异步委派最长等待时间；超时后取消目标 Turn，并把失败结果回填到来源对话 */
const DELEGATION_TIMEOUT_MS = 10 * 60 * 1000;
/** 定时执行等待 Turn / 内部任务终态的上限 */
const SCHEDULED_TIMEOUT_MS = 10 * 60 * 1000;

type ConnectorToolPackage = {
  id: string;
  name: string;
  kind: "notify" | "stdio";
  tools: ConnectorToolView[];
};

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

interface ConversationState {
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
  /** 通用默认值（新 Bot 继承） */
  private defaults: {
    maxSteps: number;
    maxToolCalls: number;
    workspace: string;
    hostName: string;
    uiFontSize: "sm" | "md" | "lg";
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
    this.provider = options.provider;
    this.allowBash = options.allowBash;
    this.requireToolApproval = options.requireToolApproval === true;
    this.store = options.store;
    this.settings = options.settings;
    this.registry = options.registry;
    this.memory = options.memory;
    this.knowledge = options.knowledge ?? new KnowledgeStore(this.registry.root);
    this.skills = options.skills ?? new SkillLibrary();
    this.inbox = options.inbox;
    this.sessionState = options.sessionState;
    this.facts = options.facts;
    this.episodes = options.episodes;
    this.consolidation = options.consolidation;
    this.tasks = options.tasks;
    this.scheduledTasks = options.scheduledTasks;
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
    this.defaults = {
      maxSteps: options.config.maxSteps,
      maxToolCalls: options.config.maxToolCalls,
      workspace: options.config.workspace,
      hostName: "hl",
      uiFontSize: "md",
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
    this.defaults = {
      maxSteps: saved.defaultMaxSteps,
      maxToolCalls: saved.defaultMaxToolCalls,
      workspace: saved.defaultWorkspace,
      hostName: saved.hostName,
      uiFontSize: saved.uiFontSize,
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
    return createHarness({
      config: { ...this.config, model: entry.model },
      provider: this.providerFor(entry),
      allowBash: this.allowBash,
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
        this.reasoningEffortFor(state.profile),
        state.profile.contextChars,
        this.enabledSkillsFor(state.profile),
        this.enabledMcpServersFor(state.profile),
        this.enabledMcpToolsFor(state.profile),
        this.enabledConnectorsFor(state.profile),
        state.profile.codeAgent,
      );
      state.runtime.restoreMessages(messages);
      this.refreshRuntimeContext(state);
    }
  }

  private reasoningEffortFor(settings: BotSettings): ReasoningEffort | undefined {
    return settings.reasoningEffort === "auto" ? undefined : settings.reasoningEffort;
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
      allowBash: this.allowBash,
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

  private async specialistDirectory(): Promise<
    Array<{
      id: string;
      name: string;
      domain: string;
      capabilities: string[];
      purpose: string;
      tools: Array<{ name: string; purpose: string; sideEffects: string }>;
    }>
  > {
    const bots = await this.registry.list();
    return bots
      .filter((bot) => this.isTaskTarget(bot))
      .map((bot) => ({
        id: bot.id,
        name: bot.name,
        domain: bot.specialist?.domain ?? bot.id,
        capabilities: bot.specialist?.capabilities ?? [bot.purpose || "通用工作"],
        purpose: bot.specialist
          ? bot.specialist.capabilities.join("、") || bot.specialist.domain
          : bot.purpose || bot.name,
        tools: (bot.specialist?.tools ?? []).map((tool) => ({
          name: tool.name,
          purpose: tool.purpose,
          sideEffects: tool.sideEffects,
        })),
      }));
  }

  /**
   * 当前显示名。改名写在 BotSettings 里，可能还没同步到 registry；
   * 解析 @提及 / 委派 / 专助手时用运行时显示名，避免只能用 id 命中。
   */
  private displayName(definition: BotDefinition): string {
    return this.states.get(definition.id)?.profile.name ?? definition.name;
  }

  /** 工作 Bot：非默认主 Bot，既可与用户对话，也可接收主 Bot 派发的任务 */
  private isWorker(bot: BotDefinition): boolean {
    return bot.kind === "main" && bot.id !== DEFAULT_BOT_ID;
  }

  /** 可被 task_assign 派活的目标：专助手与工作 Bot */
  private isTaskTarget(bot: BotDefinition): boolean {
    return (
      bot.status === "active" &&
      ((bot.kind === "sub" && Boolean(bot.specialist)) || this.isWorker(bot))
    );
  }

  /** 工作 Bot 没有独立的 specialist 档案，按 bot id 合成一份，复用现有任务链路 */
  private specialistFor(bot: BotDefinition): SpecialistProfile | undefined {
    if (bot.specialist) return bot.specialist;
    if (!this.isWorker(bot)) return undefined;
    return {
      domain: bot.id,
      capabilities: [bot.purpose || bot.name],
      tools: [],
      memoryScope: {
        readKeys: [`user.${bot.id}`],
        writeKeys: [`user.${bot.id}`],
        privateNotes: true,
      },
      mayWriteSharedFacts: false,
      mayContactUser: false,
      mayContactSpecialists: false,
    };
  }

  private async findSpecialist(raw: string): Promise<BotDefinition | null> {
    const token = raw.replace(/^@/, "").trim().toLowerCase();
    if (!token) return null;
    for (const bot of await this.registry.list()) {
      if (!this.isTaskTarget(bot)) continue;
      if (
        bot.id.toLowerCase() === token ||
        this.displayName(bot).toLowerCase() === token ||
        bot.alias?.toLowerCase() === token
      ) {
        return bot;
      }
    }
    return null;
  }

  /** 按 domain 精确匹配专助手；用于 ask_coordinator 的确定性改派 */
  private async findSpecialistByDomain(domain: string): Promise<BotDefinition | null> {
    const token = domain.trim().toLowerCase();
    if (!token) return null;
    for (const bot of await this.registry.list()) {
      if (!this.isTaskTarget(bot)) continue;
      const domain = bot.specialist?.domain ?? bot.id;
      if (domain.toLowerCase() === token) return bot;
    }
    return null;
  }

  private taskMemoryScope(
    profile: MemoryScope,
    requested: Partial<MemoryScope> | undefined,
  ): MemoryScope {
    if (!requested) return profile;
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

  private renderTaskPrompt(brief: TaskBrief, resumed = false, target?: BotDefinition): string {
    // 工作 Bot 可以直接和用户说话；专助手不行。两种目标用同一套 TaskBrief，
    // 只在最后一条协作约束上分流。
    const contactLine =
      target && this.isWorker(target)
        ? "- 你可以直接和用户沟通；完成后必须用 task_report 回报，主助手会汇总。"
        : "- 不要直接联系用户，不要联络其他专助手；跨领域需求写进 caveats 或 nextSuggested，由主助手处理。";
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
      contactLine,
    ].join("\n");
  }

  /** 主助手工具：查看专助手目录 + 下发一件任务并等待 TaskResult */
  private buildCoordinatorTools(botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string, content?: string): ToolResult => ({
      ok: false,
      content: content ?? message,
      error: { code, message, retryable: false },
    });
    return [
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
        name: "task_list",
        description:
          "List tracked tasks by status/assignee. Call this before creating a new task so you do not duplicate work already in flight.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            status: { type: "string" },
            assigneeId: { type: "string" },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { status?: unknown; assigneeId?: unknown; limit?: unknown };
            const status = typeof input.status === "string" ? input.status : undefined;
            const records = await this.tasks.list({
              status: status as never,
              assigneeId: typeof input.assigneeId === "string" ? input.assigneeId : undefined,
              limit: typeof input.limit === "number" ? input.limit : 50,
            });
            return ok(
              JSON.stringify(
                records.map((record) => {
                  const view = taskView(record);
                  return {
                    taskId: view.taskId,
                    assigneeId: view.assigneeId,
                    domain: view.domain,
                    goal: view.goal,
                    status: view.status,
                    priority: view.priority,
                    updatedAt: view.updatedAt,
                  };
                }),
                null,
                2,
              ),
            );
          } catch (error) {
            return toolError(
              "TASK_LIST_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "task_detail",
        description:
          "Get the full TaskBrief, attempts and TaskResult for one taskId. Use it when the user asks for details that are not in the compact result.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { taskId?: unknown };
          const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
          if (!taskId) return toolError("TASK_INVALID", "taskId is required");
          const record = await this.tasks.get(taskId);
          if (!record) return toolError("TASK_NOT_FOUND", "task not found: " + taskId);
          return ok(JSON.stringify(taskView(record), null, 2));
        },
      },
      {
        name: "task_assign",
        description:
          "Submit exactly one task to one specialist asynchronously and return immediately. " +
          "Call task_list first to avoid duplicates and task_specialists to choose one specialist. " +
          "Requires a complete brief: goal, acceptance, materials, constraints and doNot. " +
          "Returns immediately; the TaskResult is delivered back asynchronously.",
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
          required: ["assigneeId", "domain", "goal", "acceptance", "materials", "constraints", "doNot"],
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
          if (input.goal.trim().length > 300) {
            return toolError("TASK_INVALID", "goal must be at most 300 characters");
          }
          if (
            !Array.isArray(input.acceptance) ||
            input.acceptance.length === 0 ||
            !input.acceptance.every(
              (item) => typeof item === "string" && item.trim().length > 0,
            )
          ) {
            return toolError("TASK_INVALID", "acceptance must be a non-empty string array");
          }
          for (const field of ["materials", "constraints", "doNot"] as const) {
            if (!Array.isArray(input[field])) {
              return toolError("TASK_INVALID", field + " must be an array (empty array allowed)");
            }
          }
          if (
            input.deadline !== undefined &&
            (typeof input.deadline !== "string" || Number.isNaN(Date.parse(input.deadline)))
          ) {
            return toolError("TASK_INVALID", "deadline must be an ISO timestamp");
          }
          if (typeof input.followUpOf === "string" && input.followUpOf.trim()) {
            const parent = await this.tasks.get(input.followUpOf.trim());
            if (!parent) {
              return toolError("TASK_NOT_FOUND", "followUpOf task not found: " + input.followUpOf);
            }
          }
          const target = await this.findSpecialist(input.assigneeId);
          if (!target || !this.specialistFor(target)) {
            const candidates = await this.specialistDirectory();
            return toolError(
              "ASSIGNEE_INVALID",
              "unknown or inactive specialist: " + input.assigneeId,
              JSON.stringify(
                { error: "ASSIGNEE_INVALID", assigneeId: input.assigneeId, candidates },
                null,
                2,
              ),
            );
          }
          const domain = typeof input.domain === "string" ? input.domain.trim() : "";
          if (!domain || domain !== this.specialistFor(target)!.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "task domain must match specialist domain: " + this.specialistFor(target)!.domain,
              JSON.stringify(
                { error: "DOMAIN_MISMATCH", expected: this.specialistFor(target)!.domain, candidates: await this.specialistDirectory() },
                null,
                2,
              ),
            );
          }
          const existing = await this.findOpenTask(target.id, input.goal);
          if (existing && existing.status !== "assigned") {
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
                memoryScope: this.taskMemoryScope(this.specialistFor(target)!.memoryScope, input.memoryScope),
              });
            } catch (error) {
              return toolError(
                error instanceof TaskError ? error.code : "TASK_INVALID",
                error instanceof Error ? error.message : String(error),
              );
            }
            this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });
          }

          return await this.dispatchTask(target, record, botId, ctx.turnId);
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
          if (!target || !this.specialistFor(target)) {
            return toolError(
              "ASSIGNEE_INVALID",
              "assigned specialist is missing or inactive: " + record.brief.assigneeId,
            );
          }
          if (this.specialistFor(target)!.domain !== record.brief.domain) {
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
          return await this.dispatchTask(target, updated, botId, ctx.turnId);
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
          if (!target || !this.specialistFor(target)) {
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
          return await this.dispatchTask(target, updated, botId, ctx.turnId);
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
          const target = await this.findSpecialist(input.assigneeId);
          if (!target || !this.specialistFor(target)) {
            return toolError(
              "ASSIGNEE_INVALID",
              "unknown or inactive specialist: " + input.assigneeId,
            );
          }
          const domain = typeof input.domain === "string" ? input.domain.trim() : "";
          if (!domain || domain !== this.specialistFor(target)!.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "task domain must match specialist domain: " + this.specialistFor(target)!.domain,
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
              memoryScope: this.taskMemoryScope(this.specialistFor(target)!.memoryScope, input.memoryScope),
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
          return await this.dispatchTask(target, record, botId, ctx.turnId);
        },
      },
    ];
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

  /** 专属知识库工具：每个 Bot 只能访问自己的 knowledge/，与 memory 完全分开 */
  private buildKnowledgeTools(botId: string): Tool[] {
    const ok = (content: string, meta?: Record<string, unknown>): ToolResult => ({
      ok: true,
      content,
      ...(meta ? { meta } : {}),
    });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    const errorResult = (error: unknown): ToolResult =>
      toolError(
        error instanceof KnowledgeError ? error.code : "KNOWLEDGE_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    const validTypes = ["pitfall", "runbook", "concept", "tool", "project"];

    return [
      {
        name: "knowledge_list",
        description:
          "List this bot's own knowledge base. Knowledge is separate from memory: it stores reusable methods, pitfalls and decisions, not personal recollections.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            type: { type: "string", enum: validTypes },
            status: { type: "string", enum: ["active", "draft", "archived"] },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { type?: string; status?: string; limit?: number };
            const view = await this.knowledge.view(botId);
            const docs = view.docs
              .filter((doc) => !input.type || doc.type === input.type)
              .filter((doc) => !input.status || doc.status === input.status)
              .slice(0, Math.max(1, Math.min(input.limit ?? 50, 200)));
            return ok(
              JSON.stringify(
                docs.map((doc) => ({
                  id: doc.id,
                  title: doc.title,
                  type: doc.type,
                  tags: doc.tags,
                  status: doc.status,
                  updatedAt: doc.updatedAt,
                  lockedByUser: doc.lockedByUser,
                })),
                null,
                2,
              ),
            );
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_search",
        description:
          "Search this bot's own knowledge base by keyword, tag or type. Use this before writing to avoid duplicate documents.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            type: { type: "string", enum: validTypes },
            tags: { type: "array", items: { type: "string" } },
            limit: { type: "number" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as { query?: string; type?: string; tags?: string[]; limit?: number };
            if (typeof input.query !== "string" || !input.query.trim()) {
              return toolError("INVALID_ARGS", "query is required");
            }
            const query = input.query.trim();
            const searchOptions = {
              type: validTypes.includes(input.type ?? "") ? (input.type as never) : undefined,
              tags: Array.isArray(input.tags)
                ? input.tags.filter((tag) => typeof tag === "string")
                : undefined,
              limit: Math.max(1, Math.min(input.limit ?? 10, 50)),
            };
            const results = await this.retrievalCache.get(
              `knowledge|${botId}|${JSON.stringify({ query, ...searchOptions })}`,
              RETRIEVAL_TTL_MS,
              () => this.knowledge.search(botId, query, searchOptions),
            );
            return ok(JSON.stringify(results, null, 2), { ctx: { purpose: "knowledge", target: "search" } });
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_maintenance",
        description:
          "List pending knowledge-base cleanup suggestions (duplicates, stale or fragment docs). Suggestions are advisory only: a user must approve the merge or archive.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            const suggestions = await this.knowledge.maintenance(botId);
            return ok(JSON.stringify(suggestions, null, 2));
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_read",
        description: "Read one document from this bot's own knowledge base by id.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as { id?: string };
            if (typeof input.id !== "string" || !input.id.trim()) {
              return toolError("INVALID_ARGS", "id is required");
            }
            const doc = await this.knowledge.read(botId, input.id.trim());
            if (!doc) return toolError("NOT_FOUND", "knowledge document not found");
            return ok(
              "# " + doc.title + "\n\n" + doc.body,
              { ctx: { purpose: "knowledge", target: ctx.turnId } },
            );
          } catch (error) {
            return errorResult(error);
          }
        },
      },
      {
        name: "knowledge_write",
        description:
          "Create or append a reusable knowledge document for this bot. Use create for a new lesson, append to add an update to an existing one. Never store secrets or copy large raw tool output.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "existing document id when appending" },
            title: { type: "string" },
            type: { type: "string", enum: validTypes },
            tags: { type: "array", items: { type: "string" } },
            body: { type: "string" },
            mode: { type: "string", enum: ["create", "append"] },
          },
          required: ["title", "type", "body", "mode"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as {
              id?: string;
              title?: string;
              type?: string;
              tags?: string[];
              body?: string;
              mode?: string;
            };
            if (
              typeof input.title !== "string" ||
              typeof input.body !== "string" ||
              !validTypes.includes(input.type ?? "") ||
              (input.mode !== "create" && input.mode !== "append")
            ) {
              return toolError("INVALID_ARGS", "title, type, body and mode are required");
            }
            const doc = await this.knowledge.write(botId, {
              id: input.id,
              title: input.title,
              type: input.type as never,
              tags: Array.isArray(input.tags) ? input.tags.filter((tag) => typeof tag === "string") : [],
              body: input.body,
              mode: input.mode,
              actor: "bot",
              sourceTurns: [ctx.turnId],
              sourceTools: [ctx.callId],
            });
            await this.refreshKnowledgeSummary(botId);
            return ok(
              JSON.stringify({ id: doc.id, title: doc.title, status: doc.status, mode: input.mode }),
            );
          } catch (error) {
            return errorResult(error);
          }
        },
      },
    ];
  }

  /** 保管库工具：只回引用与元数据，写入先生成待确认条目 */
  private buildVaultTools(botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "vault_list",
        description:
          "List saved credentials and contacts in the user's vault. Returns metadata and field references " +
          "(vault://<id>/<key>) only; secret values never appear. Pass a field reference to http_request " +
          "vaultRefs instead of asking the user for the password.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            kind: { type: "string", enum: ["login", "contact", "note", "secret"] },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { query?: unknown; kind?: unknown; limit?: unknown };
          const term = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
          const limit =
            typeof input.limit === "number" && Number.isFinite(input.limit)
              ? Math.max(1, Math.min(Math.floor(input.limit), 50))
              : 20;
          const items = await this.vault.list();
          const matched = items.filter((item) => {
            if (typeof input.kind === "string" && item.kind !== input.kind) return false;
            if (!term) return true;
            const visible = item.fields
              .filter((field) => !field.secret)
              .map((field) => field.value ?? "")
              .join(" ");
            return (item.title + " " + (item.tags ?? []).join(" ") + " " + visible)
              .toLowerCase()
              .includes(term);
          });
          return ok(
            JSON.stringify(
              matched.slice(0, limit).map((item) => ({
                id: item.id,
                ref: item.ref,
                kind: item.kind,
                title: item.title,
                tags: item.tags ?? [],
                fields: item.fields.map((field) => ({
                  key: field.key,
                  label: field.label,
                  secret: field.secret,
                  ref: item.ref + "/" + field.key,
                })),
                allowedHosts: item.allowedHosts ?? [],
                updatedAt: item.updatedAt,
              })),
              null,
              2,
            ),
          );
        },
      },
      {
        name: "vault_propose",
        description:
          "Propose a vault entry for the user to confirm. Use when the user shares a password, token, ID number " +
          "or contact details. The entry is NOT saved until the user approves it in the vault, and secret values " +
          "must never be repeated in chat, memory, knowledge or notes.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["login", "contact", "note", "secret"] },
            title: { type: "string", description: "e.g. 'GitHub 登录' or '张三 联系方式'" },
            fields: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  key: { type: "string", description: "lowercase identifier, e.g. username/password/phone" },
                  label: { type: "string" },
                  value: { type: "string" },
                  secret: { type: "boolean" },
                },
                required: ["key", "value"],
                additionalProperties: false,
              },
            },
            tags: { type: "array", items: { type: "string" } },
            allowedHosts: {
              type: "array",
              items: { type: "string" },
              description: "Optional host allowlist, e.g. ['github.com']; restricts where the entry can be used.",
            },
          },
          required: ["kind", "title", "fields"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as {
              kind?: unknown;
              title?: unknown;
              fields?: unknown;
              tags?: unknown;
              allowedHosts?: unknown;
            };
            const proposal = await this.vaultPropose({
              botId,
              turnId: ctx.turnId,
              kind: input.kind,
              title: input.title,
              fields: input.fields,
              tags: input.tags,
              allowedHosts: input.allowedHosts,
            });
            return ok(
              JSON.stringify(
                {
                  id: proposal.id,
                  title: proposal.title,
                  status: "pending",
                  fields: proposal.fields.map((field) => ({
                    key: field.key,
                    label: field.label,
                    secret: field.secret,
                  })),
                  note: "等待用户在保管库确认后才会保存；不要重复提交，也不要在回复里复述字段值。",
                },
                null,
                2,
              ),
            );
          } catch (error) {
            return toolError(
              "VAULT_INVALID",
              error instanceof HttpError
                ? error.message
                : error instanceof Error
                  ? error.message
                  : String(error),
            );
          }
        },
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
        name: "ask_coordinator",
        description:
          "Ask the main assistant to bring in another specialist. Returns immediately; the main assistant dispatches asynchronously and reports the result back to you/the user.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            neededDomain: { type: "string", description: "domain of the specialist you need" },
            reason: { type: "string", description: "why your current task needs help" },
            goal: { type: "string" },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
            doNot: { type: "array", items: { type: "string" } },
            urgency: { type: "string", enum: ["low", "normal", "high", "urgent"] },
          },
          required: ["neededDomain", "reason", "goal", "materials", "constraints", "doNot"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const activeTaskId = this.botTasks.get(botId);
          const input = raw as {
            neededDomain?: unknown;
            reason?: unknown;
            goal?: unknown;
            materials?: unknown;
            constraints?: unknown;
            doNot?: unknown;
            urgency?: unknown;
          };
          for (const field of ["neededDomain", "reason", "goal"] as const) {
            if (typeof input[field] !== "string" || !input[field]!.toString().trim()) {
              return toolError("TASK_INVALID", field + " is required");
            }
          }
          for (const field of ["materials", "constraints", "doNot"] as const) {
            if (!Array.isArray(input[field])) {
              return toolError("TASK_INVALID", field + " must be an array");
            }
          }
          const request: CoordinationRequest = {
            requestId: "coord-" + randomUUID(),
            fromBotId: botId,
            ...(activeTaskId ? { sourceTaskId: activeTaskId } : {}),
            neededDomain: (input.neededDomain as string).trim(),
            reason: (input.reason as string).trim(),
            goal: (input.goal as string).trim(),
            materials: input.materials as CoordinationRequest["materials"],
            constraints: input.constraints as string[],
            doNot: input.doNot as string[],
            ...(input.urgency
              ? { urgency: input.urgency as CoordinationRequest["urgency"] }
              : {}),
            createdAt: new Date().toISOString(),
          };
          await this.deliverAsyncNote(
            DEFAULT_BOT_ID,
            formatCoordinationRequestNote(request),
            "收到专助手的协作请求，请按 TaskBrief 流程异步派发合适的专助手。",
            { event: "web.task.coordination.error", requestId: request.requestId },
          );
          const target = await this.findSpecialistByDomain(request.neededDomain);
          if (!target || !this.specialistFor(target)) {
            return ok(
              JSON.stringify(
                {
                  accepted: true,
                  requestId: request.requestId,
                  coordination: "pending",
                  message: "已请求主助手协调；当前没有匹配该领域的专助手，结果会异步回填。",
                },
                null,
                2,
              ),
            );
          }
          const existing = await this.findOpenTask(target.id, request.goal);
          if (existing) {
            return ok(
              JSON.stringify(
                {
                  accepted: true,
                  requestId: request.requestId,
                  coordination: "reused",
                  taskId: existing.brief.taskId,
                  message: "该协作目标已有进行中的任务，复用原任务。",
                },
                null,
                2,
              ),
            );
          }
          const record = await this.tasks.create({
            assigneeId: target.id,
            domain: this.specialistFor(target)!.domain,
            goal: request.goal,
            acceptance: [request.goal],
            materials: request.materials,
            constraints: request.constraints,
            doNot: request.doNot,
            ...(request.urgency ? { priority: request.urgency } : {}),
            memoryScope: this.taskMemoryScope(this.specialistFor(target)!.memoryScope, undefined),
          });
          this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });
          const dispatched = await this.dispatchTask(target, record, DEFAULT_BOT_ID);
          return ok(
            JSON.stringify(
              {
                accepted: true,
                requestId: request.requestId,
                coordination: "dispatched",
                taskId: record.brief.taskId,
                message: "主助手已异步派出另一名专助手；结果会回填主对话。",
                dispatch: JSON.parse(dispatched.content),
              },
              null,
              2,
            ),
          );
        },
      },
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
          "Start a task on another bot asynchronously and return immediately. " +
          "The target works in the background; its result appears in this conversation when it finishes. " +
          "Do not wait, poll, or keep this turn open for the result. Use it when another bot is better suited.",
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
        run: async (raw) => {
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
      createHistorySearchTool(botId, this.store, this.episodes, undefined, this.retrievalCache),
    ];
  }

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
            const bots = this.botSummaries(true).map((bot) => ({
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
          "Create a new main bot. Returns the created bot summary. " +
          "Pass id explicitly for a stable ASCII id (recommended for Chinese names); otherwise the id is derived from the name.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "1..40 chars" },
            id: {
              type: "string",
              description: "optional stable id: lowercase letters, digits, . _ - ; e.g. kaifa",
            },
            purpose: { type: "string" },
          },
          required: ["name"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { name?: unknown; purpose?: unknown; id?: unknown };
            const bot = await this.createBot({
              name: input.name,
              purpose: input.purpose,
              id: input.id,
            });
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
  }): Promise<BotSummary> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 40) {
      throw new HttpError(422, "INVALID_INPUT", "name must be 1..40 characters");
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
      uiFontSize: this.defaults.uiFontSize,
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
      codeAgentWorkspaceReady: existsSync(path.join(state.profile.workspace, ".git")),
      kind: state.kind,
    };
  }

  /** 刷新执行手安装状态；安装/卸载后调用，视图读取缓存 */
  async refreshCodeAgentViews(): Promise<CodeAgentProviderView[]> {
    this.codeAgentViews = await listProviderViews();
    return this.codeAgentViews;
  }

  /**
   * 按 provider 重建执行手子进程环境与会话选项。
   *
   * 三条来源：全局配置（Vault 引用 / 端点 / 模型）→ 宿主主模型凭据（未单独配置时兜底）
   * → adapter 自带 env。密钥只以环境变量形式进子进程，绝不写进任何配置文件。
   */
  private async prepareCodeAgentEnv(): Promise<void> {
    // 跟随数据目录而不是硬编码 homedir：测试用临时 dataDir 时不会污染真实配置
    const agentsRoot = path.join(this.store.root, "..", "code-agents");
    const piDir = path.join(agentsRoot, "pi-config");
    const envs: Record<string, Record<string, string>> = {};
    const opts: Record<string, Record<string, string>> = {};
    const models: Record<string, string> = {};
    const effective = new Map<CodeAgentProvider, number>();

    for (const adapter of listAdapters()) {
      const provider = adapter.provider;
      const config = (await this.codeAgentConfigs.read(provider)) ?? undefined;
      const env: Record<string, string> = { ...configEnv(config ?? null) };

      if (provider === "pi") {
        env.PI_CODING_AGENT_DIR = piDir;
        const modelProvider = config?.modelProvider ?? this.config.provider ?? "deepseek";
        const envName = PI_KEY_ENV[modelProvider] ?? "DEEPSEEK_API_KEY";
        const secret = config?.apiKeyRef
          ? await this.vault.resolve(config.apiKeyRef).catch(() => null)
          : null;
        env[envName] = secret ?? this.config.apiKey;

        try {
          await mkdir(piDir, { recursive: true });
          await writeFile(
            path.join(piDir, "settings.json"),
            `${JSON.stringify(
              {
                defaultProvider: modelProvider,
                defaultModel: config?.defaultModel ?? this.config.model,
                quietStartup: true,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          // baseUrl 写进隔离目录的 models.json；不写 apiKey，避免明文落盘
          if (config?.baseUrl) {
            await writeFile(
              path.join(piDir, "models.json"),
              `${JSON.stringify(
                { providers: { [modelProvider]: { baseUrl: config.baseUrl } } },
                null,
                2,
              )}\n`,
              "utf8",
            );
          }
        } catch {
          // 配置目录不可写时仍继续：执行手可能用自己的登录态
        }
        if (config?.thinking) opts[provider] = { thought_level: config.thinking };
      } else if (provider === "codebuddy") {
        if (config?.apiKeyRef) {
          const secret = await this.vault.resolve(config.apiKeyRef).catch(() => null);
          if (secret) env.CODEBUDDY_API_KEY = secret;
        }
        if (config?.sandbox !== undefined) {
          opts[provider] = { sandbox: config.sandbox ? "true" : "false" };
        }
      }

      envs[provider] = env;
      if (config?.defaultModel) models[provider] = config.defaultModel;
      if (config?.updatedAt) effective.set(provider, config.updatedAt);
    }

    this.codeAgentEnvByProvider = envs;
    this.codeAgentOptionsByProvider = opts;
    this.codeAgentModelsByProvider = models;
    this.codeAgentEffective = effective;
  }

  /** 读取某家的配置视图；密钥只回布尔，不回明文 */
  async codeAgentConfigView(provider: string): Promise<CodeAgentConfigView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const config = (await this.codeAgentConfigs.read(adapter.provider)) ?? undefined;
    let hasApiKey = false;
    let apiKeyLabel: string | undefined;
    if (config?.apiKeyRef) {
      const item = await this.vault.get(config.apiKeyRef);
      hasApiKey = Boolean(item);
      apiKeyLabel = item?.title;
    }
    const appliedAt = this.codeAgentEffective.get(adapter.provider);
    return configView(config ?? null, adapter.provider, {
      hasApiKey,
      apiKeyLabel,
      effective: Boolean(config?.updatedAt && appliedAt === config.updatedAt),
    });
  }

  /**
   * 更新某家的全局配置。apiKey 明文单独走 Vault，配置里只存引用。
   * 传空字符串 apiKey 表示清除凭据；不传表示保持原样。
   */
  async updateCodeAgentConfig(
    provider: string,
    input: CodeAgentProviderConfig & { apiKey?: string },
  ): Promise<CodeAgentConfigView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const previous = (await this.codeAgentConfigs.read(adapter.provider)) ?? undefined;
    const next = normalizeProviderConfig(adapter.provider, input, previous);

    if ("apiKey" in input) {
      const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      if (!apiKey) {
        if (previous?.apiKeyRef) await this.vault.remove(previous.apiKeyRef).catch(() => undefined);
        delete next.apiKeyRef;
      } else {
        const title = `${adapter.label} API key`;
        const existing = previous?.apiKeyRef ? await this.vault.get(previous.apiKeyRef) : null;
        const item = existing
          ? await this.vault.update(existing.id, {
              kind: "secret",
              title,
              fields: [{ key: "secret", label: "API key", value: apiKey, secret: true }],
              tags: ["code-agent"],
            })
          : await this.vault.create({
              kind: "secret",
              title,
              fields: [{ key: "secret", label: "API key", value: apiKey, secret: true }],
              tags: ["code-agent"],
              createdBy: "user",
            });
        if (item) next.apiKeyRef = `vault://${item.id}/secret`;
      }
    }

    await this.codeAgentConfigs.write(adapter.provider, next);
    this.codeAgentRevision += 1;
    await this.prepareCodeAgentEnv();
    return await this.codeAgentConfigView(adapter.provider);
  }

  async resetCodeAgentConfig(provider: string): Promise<CodeAgentConfigView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const previous = await this.codeAgentConfigs.read(adapter.provider);
    if (previous?.apiKeyRef) await this.vault.remove(previous.apiKeyRef).catch(() => undefined);
    await this.codeAgentConfigs.remove(adapter.provider);
    this.codeAgentRevision += 1;
    await this.prepareCodeAgentEnv();
    return await this.codeAgentConfigView(adapter.provider);
  }

  codeAgentProviderViews(): CodeAgentProviderView[] {
    return this.codeAgentViews;
  }

  /** 某 Bot 的执行记录列表；按 provider 过滤，避免切换执行手后串台 */
  async codeAgentRuns(
    botId: string,
    provider?: string,
  ): Promise<Array<{ taskId: string; updatedAt: number; bytes: number; provider?: CodeAgentProvider }>> {
    await this.ensureState(botId);
    const match = provider && isProvider(provider) ? provider : undefined;
    return await this.codeAgentSessions.listRuns(botId, match);
  }

  /** 某条执行的完整日志；只允许读该 Bot 自己的记录 */
  async codeAgentRunLog(botId: string, taskId: string): Promise<string | null> {
    await this.ensureState(botId);
    return await this.codeAgentSessions.readRun(botId, taskId);
  }

  /** 终端接管：用 session/load 续接同一会话，不新建 */
  async attachCodeAgent(botId: string): Promise<{ id: string; sessionId: string; provider: string }> {
    const state = await this.ensureState(botId);
    const settings = state.profile.codeAgent;
    if (!settings) throw new HttpError(422, "NO_CODE_AGENT", "该 Bot 没有挂载编码执行手");
    if (this.attachedSessions.has(botId)) {
      throw new HttpError(409, "ALREADY_ATTACHED", "该 Bot 已有一个接管会话");
    }
    const stored = await this.codeAgentSessions.read(botId);
    if (!stored || stored.provider !== settings.provider) {
      throw new HttpError(422, "NO_SESSION", "还没有可接管的会话，先让 Bot 派一次活");
    }
    const workspace = state.profile.workspace;
    if (!acquireWorkspaceAttach(workspace)) {
      throw new HttpError(409, "WORKSPACE_BUSY", "该 workspace 正有任务运行，稍后再试");
    }

    let attachedId = "";
    try {
      const attached = await attachSession({
        botId,
        provider: settings.provider,
        sessionId: stored.sessionId,
        workspace,
        permission: settings.permission,
        model: settings.model ?? this.codeAgentModelsByProvider[settings.provider],
        extraEnv: this.codeAgentEnvByProvider[settings.provider],
        configOptions: this.codeAgentOptionsByProvider[settings.provider],
        onEvent: (event) =>
          this.broadcastHost({
            type: "code_agent.attach_event",
            botId,
            sessionId: attachedId,
            event,
          }),
      });
      attachedId = attached.id;
      this.attachedSessions.set(botId, attached);
      return { id: attachedId, sessionId: stored.sessionId, provider: settings.provider };
    } catch (error) {
      releaseWorkspaceAttach(workspace);
      throw error;
    }
  }

  /** 向被接管的会话发一条消息 */
  async sendToCodeAgent(botId: string, text: string): Promise<{ stopReason: string; text: string }> {
    const attached = this.attachedSessions.get(botId);
    if (!attached) throw new HttpError(404, "NOT_ATTACHED", "该 Bot 没有被接管的会话");
    return await attached.send(text);
  }

  async cancelCodeAgent(botId: string): Promise<void> {
    const attached = this.attachedSessions.get(botId);
    if (!attached) throw new HttpError(404, "NOT_ATTACHED", "该 Bot 没有被接管的会话");
    await attached.cancel();
  }

  async detachCodeAgent(botId: string): Promise<{ sessionId: string; summary: string }> {
    const attached = this.attachedSessions.get(botId);
    if (!attached) throw new HttpError(404, "NOT_ATTACHED", "该 Bot 没有被接管的会话");
    const sessionId = attached.sessionId;
    attached.close();
    this.attachedSessions.delete(botId);
    releaseWorkspaceAttach(attached.workspace);
    const stored = await this.codeAgentSessions.read(botId);
    await this.codeAgentSessions.write(botId, {
      provider: attached.provider,
      sessionId,
      workspace: attached.workspace,
      updatedAt: Date.now(),
      ...(stored?.usage ? { usage: stored.usage } : {}),
      summary: "用户终端接管期间的操作",
      configRevision: this.codeAgentRevision,
    });
    return { sessionId, summary: "已退出接管，会话保留" };
  }

  /** 深度重测一家：会真的跑一次 --version，只给「重新检测」按钮用 */
  async refreshCodeAgentProvider(provider: string): Promise<CodeAgentProviderView> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    const probe = await probeAdapterBinary(adapter);
    const view: CodeAgentProviderView = {
      provider: adapter.provider,
      label: adapter.label,
      status: probe.status,
      version: probe.version,
      binaryPath: probe.binaryPath,
      supportsReadOnly: adapter.supportsReadOnly,
      routesFs: adapter.routesFs,
      hint: probe.hint,
    };
    const index = this.codeAgentViews.findIndex((entry) => entry.provider === provider);
    if (index >= 0) this.codeAgentViews[index] = view;
    else this.codeAgentViews = [...this.codeAgentViews, view];
    return view;
  }

  /**
   * 安装一家执行手。
   * 包名只能由 adapterFor 从服务端注册表取，绝不接受调用方传入 —— 否则等于开放任意代码执行。
   */
  async installCodeAgent(provider: string): Promise<{ ok: boolean; version?: string; message?: string }> {
    const adapter = adapterFor(provider);
    if (!adapter) throw new HttpError(404, "UNKNOWN_PROVIDER", "code agent provider not found");
    if (anyInstalling()) throw new HttpError(409, "INSTALL_BUSY", "已有安装任务在进行中");
    const result = await installAdapter(adapter, (progress) => {
      this.broadcastHost({
        type: "code_agent.install",
        provider,
        phase: progress.phase,
        message: progress.message,
        version: progress.version,
      });
    });
    await this.refreshCodeAgentViews();
    return result;
  }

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
  async skillsView(): Promise<SkillLibraryView> {
    return this.withSkillCounts(await this.skills.view());
  }

  private mapSkillError(error: unknown): never {
    if (error instanceof SkillLibraryError) {
      const status =
        error.code === "SKILL_NOT_FOUND"
          ? 404
          : error.code === "SKILL_CONFLICT" || error.code === "SKILL_LOCAL_CHANGES"
            ? 409
            : error.code === "SKILL_READONLY"
              ? 403
              : error.code === "SKILL_UPDATE_FAILED"
                ? 502
                : 422;
      throw new HttpError(status, error.code, error.message);
    }
    throw error;
  }

  async skillDetail(name: string): Promise<SkillView> {
    try {
      return await this.skills.detail(name);
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillInstall(input: {
    url?: unknown;
    ref?: unknown;
    subdir?: unknown;
    confirm?: unknown;
  }): Promise<SkillInstallPreviewView | SkillInstallResultView> {
    if (typeof input.url !== "string" || !input.url.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "url is required");
    }
    try {
      const result = await this.skills.install({
        url: input.url,
        ref: typeof input.ref === "string" ? input.ref : undefined,
        subdir: typeof input.subdir === "string" ? input.subdir : undefined,
        confirm: input.confirm === true,
      });
      if ("installed" in result) {
        this.rebuildAllRuntimes();
        this.broadcastHost({ type: "skill.changed", action: "installed" });
      }
      return result;
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillAddLocalDir(value: unknown): Promise<SkillLibraryView> {
    if (typeof value !== "string" || !value.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "path is required");
    }
    try {
      const view = await this.skills.addLocalDir(value);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", action: "refreshed" });
      return this.withSkillCounts(view);
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillRemoveLocalDir(value: unknown): Promise<SkillLibraryView> {
    if (typeof value !== "string" || !value.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "path is required");
    }
    try {
      const view = await this.skills.removeLocalDir(value);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", action: "refreshed" });
      return this.withSkillCounts(view);
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillRefresh(): Promise<SkillLibraryView> {
    const view = await this.skills.refresh();
    this.rebuildAllRuntimes();
    this.broadcastHost({ type: "skill.changed", action: "refreshed" });
    return this.withSkillCounts(view);
  }

  async skillCheckUpdates(): Promise<SkillUpdateView[]> {
    try {
      return await this.skills.checkUpdates();
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillUpdate(name: string, force: unknown): Promise<SkillSummaryView> {
    try {
      const skill = await this.skills.update(name, force === true);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return { ...skill, enabledBots: this.skillEnabledCounts().get(name) ?? 0 };
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillRollback(name: string): Promise<SkillSummaryView> {
    try {
      const skill = await this.skills.rollback(name);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return { ...skill, enabledBots: this.skillEnabledCounts().get(name) ?? 0 };
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillUninstall(name: string): Promise<void> {
    try {
      await this.skills.uninstall(name);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", id: name, action: "removed" });
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  async skillWriteContent(name: string, content: unknown): Promise<SkillView> {
    if (typeof content !== "string") {
      throw new HttpError(422, "INVALID_INPUT", "content must be a string");
    }
    try {
      const view = await this.skills.writeContent(name, content);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return view;
    } catch (error) {
      return this.mapSkillError(error);
    }
  }

  /** MCP 页面视图：合并 config.yaml 与 Web 配置，附带连接状态与启用 Bot 数 */
  async mcpView(): Promise<McpServerView[]> {
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    return buildMcpViews(merged, this.mcp.status(), this.mcpEnabledBots(merged));
  }

  private mcpEnabledBots(merged: MergedMcpServer[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const state of this.states.values()) {
      const allowedServers = new Set(this.enabledMcpServersFor(state.profile));
      for (const entry of merged) {
        if (!allowedServers.has(entry.config.name)) continue;
        counts.set(entry.config.name, (counts.get(entry.config.name) ?? 0) + 1);
      }
    }
    return counts;
  }

  private hasRunningTurn(): boolean {
    for (const state of this.states.values()) {
      if (state.record.turns.some((turn) => turn.status === "running")) return true;
    }
    return false;
  }

  private assertMcpIdle(): void {
    if (this.hasRunningTurn()) {
      throw new HttpError(409, "TURN_BUSY", "cannot change mcp servers while a turn is running");
    }
  }

  private mapMcpError(error: unknown): never {
    if (error instanceof McpServerError) {
      const status =
        error.code === "MCP_NOT_FOUND"
          ? 404
          : error.code === "MCP_CONFIG_READONLY"
            ? 403
            : error.code === "MCP_CONFLICT"
              ? 409
              : 422;
      throw new HttpError(status, error.code, error.message);
    }
    throw error;
  }

  private async reloadMcp(
    action: "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed",
    name?: string,
  ): Promise<void> {
    this.assertMcpIdle();
    const effective = await this.mcpServers.effective(this.mcpFileServers);
    await this.mcp.reload(effective);
    this.rebuildAllRuntimes();
    this.broadcastHost({ type: "mcp.changed", id: name, action });
  }

  /** 新增 Web 配置；与 config.yaml 同名时形成覆盖 */
  async mcpCreate(input: Record<string, unknown>, confirm: unknown): Promise<McpServerView[]> {
    this.assertMcpIdle();
    try {
      await this.mcpServers.upsert(input, confirm === true);
    } catch (error) {
      return this.mapMcpError(error);
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    await this.reloadMcp("created", name);
    return this.mcpView();
  }

  /** 只编辑 Web 配置；config.yaml 与 mcp.d 条目不可直接编辑 */
  async mcpUpdate(
    name: string,
    input: Record<string, unknown>,
    confirm: unknown,
  ): Promise<McpServerView[]> {
    this.assertMcpIdle();
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const existing = merged.find((entry) => entry.config.name === name);
    if (!existing) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    if (existing.source !== "web") {
      throw new HttpError(
        403,
        "MCP_CONFIG_READONLY",
        existing.source === "dir"
          ? "mcp.d servers are read-only; add a web override instead"
          : "config.yaml servers cannot be edited; add a web override instead",
      );
    }
    const patch: Record<string, unknown> = { ...input, name };
    // 未传 env/headers 时保留原值；页面只展示 key，不回传明文
    if (patch.env === undefined) patch.env = existing.config.env;
    if (patch.headers === undefined) patch.headers = existing.config.headers;
    try {
      await this.mcpServers.upsert(patch, confirm === true);
    } catch (error) {
      return this.mapMcpError(error);
    }
    await this.reloadMcp("updated", name);
    return this.mcpView();
  }

  async mcpRemove(name: string): Promise<McpServerView[]> {
    this.assertMcpIdle();
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const target = merged.find((entry) => entry.config.name === name);
    if (!target) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    if (target.source === "config") {
      throw new HttpError(403, "MCP_CONFIG_READONLY", "config.yaml servers cannot be removed");
    }
    if (target.source === "dir") {
      throw new HttpError(403, "MCP_CONFIG_READONLY", "mcp.d servers cannot be removed");
    }
    try {
      await this.mcpServers.remove(name);
    } catch (error) {
      return this.mapMcpError(error);
    }
    await this.reloadMcp("removed", name);
    return this.mcpView();
  }

  async mcpSetEnabled(name: string, enabled: unknown): Promise<McpServerView[]> {
    this.assertMcpIdle();
    if (typeof enabled !== "boolean") {
      throw new HttpError(422, "INVALID_INPUT", "enabled must be a boolean");
    }
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    if (!merged.some((entry) => entry.config.name === name)) {
      throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    }
    await this.mcpServers.setEnabled(name, enabled);
    await this.reloadMcp("toggled", name);
    return this.mcpView();
  }

  async mcpTest(input: unknown): Promise<McpTestResultView> {
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Record<string, unknown>;
    let config: McpServerConfig;
    if (
      typeof record.name === "string" &&
      record.transport === undefined &&
      record.command === undefined &&
      record.url === undefined
    ) {
      const merged = await this.mcpServers.merge(this.mcpFileServers);
      const target = merged.find((entry) => entry.config.name === record.name);
      if (!target) {
        throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + record.name);
      }
      config = target.config;
    } else {
      try {
        config = normalizeMcpServer(input);
      } catch (error) {
        return this.mapMcpError(error);
      }
    }
    const result = await this.mcp.test(config);
    return {
      ok: result.ok,
      tools: result.tools.map((tool) => toMcpToolView(config.name, tool)),
      ...(result.error ? { error: result.error } : {}),
    };
  }

  async mcpRestart(name: string): Promise<McpServerView[]> {
    this.assertMcpIdle();
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const target = merged.find((entry) => entry.config.name === name);
    if (!target) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    if (!target.enabled) {
      throw new HttpError(409, "MCP_DISABLED", "enable the server before restarting it");
    }
    await this.mcp.restart(name);
    this.rebuildAllRuntimes();
    this.broadcastHost({ type: "mcp.changed", id: name, action: "restarted" });
    return this.mcpView();
  }

  async mcpReloadAll(): Promise<McpServerView[]> {
    await this.reloadMcp("refreshed");
    return this.mcpView();
  }

  /** 一键添加仓库自带的示例 server 并启用；无需重启 host */
  async mcpDemoCreate(): Promise<McpServerView[]> {
    this.assertMcpIdle();
    const info = await stat(MCP_DEMO_SERVER).catch(() => null);
    if (!info?.isFile()) {
      throw new HttpError(
        404,
        "MCP_DEMO_MISSING",
        "示例 server 不存在：" + MCP_DEMO_SERVER + "（仅源码仓库提供）",
      );
    }
    try {
      await this.mcpServers.upsert(
        {
          name: "demo",
          transport: "stdio",
          command: process.execPath,
          args: [MCP_DEMO_SERVER],
          timeoutMs: 15_000,
        },
        true,
      );
      await this.mcpServers.setEnabled("demo", true);
    } catch (error) {
      return this.mapMcpError(error);
    }
    await this.reloadMcp("created", "demo");
    return this.mcpView();
  }

  /** 预设目录：内置 + <dataDir>/mcp-catalog.json（每次现读，丢文件即生效） */
  async mcpCatalog(): Promise<McpCatalogEntry[]> {
    const file = path.join(this.mcpServers.root, "mcp-catalog.json");
    let user: McpCatalogEntry[] = [];
    try {
      user = normalizeCatalog(JSON.parse(await readFile(file, "utf8")));
    } catch {
      // 没有自定义目录或 JSON 损坏时只用内置
    }
    return mergeCatalog(user);
  }

  /** 预览其它客户端配置里的 MCP server；env/headers 只回 key，不落明文 */
  async mcpImportPreview(): Promise<McpImportSourceView[]> {
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const existing = new Set(merged.map((entry) => entry.config.name));
    const out: McpImportSourceView[] = [];
    for (const source of this.mcpImportPaths) {
      let text: string;
      try {
        text = await readFile(source.path, "utf8");
      } catch {
        continue;
      }
      let parsed: ReturnType<typeof parseServerDocument>;
      try {
        parsed = parseServerDocument(JSON.parse(text));
      } catch {
        out.push({ path: source.path, label: source.label, servers: [], error: "JSON 解析失败" });
        continue;
      }
      if (parsed.servers.length === 0 && parsed.warnings.length === 0) continue;
      out.push({
        path: source.path,
        label: source.label,
        servers: parsed.servers.map((config) => ({
          name: config.name,
          transport: config.transport === "http" ? "http" : "stdio",
          ...(config.command ? { command: config.command } : {}),
          ...(config.url ? { url: config.url } : {}),
          envKeys: Object.keys(config.env ?? {}),
          headerKeys: Object.keys(config.headers ?? {}),
          exists: existing.has(config.name),
        })),
        ...(parsed.warnings.length > 0 ? { error: parsed.warnings.slice(0, 3).join("; ") } : {}),
      });
    }
    return out;
  }

  /** 把选中的 server 导入为页面配置并启用 */
  async mcpImport(input: unknown): Promise<McpImportResultView> {
    this.assertMcpIdle();
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Record<string, unknown>;
    const source = this.mcpImportPaths.find((entry) => entry.path === record.path);
    if (!source) throw new HttpError(422, "INVALID_INPUT", "import path is not allowed");
    if (record.confirm !== true) {
      throw new HttpError(422, "MCP_CONFIRM_REQUIRED", "confirm is required to import servers");
    }
    let text: string;
    try {
      text = await readFile(source.path, "utf8");
    } catch {
      throw new HttpError(404, "MCP_IMPORT_NOT_FOUND", "config file not found: " + source.path);
    }
    let parsed: ReturnType<typeof parseServerDocument>;
    try {
      parsed = parseServerDocument(JSON.parse(text));
    } catch {
      throw new HttpError(422, "MCP_IMPORT_INVALID", "config file is not valid JSON");
    }
    const wanted = Array.isArray(record.names)
      ? new Set(record.names.filter((name): name is string => typeof name === "string"))
      : null;
    const imported: string[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    for (const config of parsed.servers) {
      if (wanted && !wanted.has(config.name)) continue;
      try {
        await this.mcpServers.upsert(config, true);
        await this.mcpServers.setEnabled(config.name, true);
        imported.push(config.name);
      } catch (error) {
        skipped.push({
          name: config.name,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    for (const warning of parsed.warnings) {
      skipped.push({ name: warning.split(":")[0]?.trim() || "?", reason: warning });
    }
    if (imported.length > 0) await this.reloadMcp("created", imported[0]);
    return { servers: await this.mcpView(), imported, skipped };
  }

  /** 全局设置：模型条目（多供应商）+ 默认模型 + 通用默认值 */
  async updateSettings(input: {
    models?: unknown;
    model?: unknown;
    defaultMaxSteps?: unknown;
    defaultMaxToolCalls?: unknown;
    defaultWorkspace?: unknown;
    hostName?: unknown;
    uiFontSize?: unknown;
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
    if (input.uiFontSize !== undefined) {
      if (input.uiFontSize !== "sm" && input.uiFontSize !== "md" && input.uiFontSize !== "lg") {
        throw new HttpError(422, "INVALID_INPUT", "uiFontSize must be sm, md or lg");
      }
      nextDefaults.uiFontSize = input.uiFontSize;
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
      uiFontSize: this.defaults.uiFontSize,
    });
    return this.settingsView();
  }

  /** 每 Bot 设置：名字、工作目录、选用模型、人格 */
  async updateBotSettings(
    botId: string,
    input: {
      name?: unknown;
      avatar?: unknown;
      group?: unknown;
      workspace?: unknown;
      model?: unknown;
      soul?: unknown;
      maxSteps?: unknown;
      maxToolCalls?: unknown;
      enabledTools?: unknown;
      enabledSkills?: unknown;
      enabledConnectors?: unknown;
      enabledMcpServers?: unknown;
      enabledMcpTools?: unknown;
      contextChars?: unknown;
      reasoningEffort?: unknown;
      codeAgent?: unknown;
    },
  ): Promise<BotSettingsView> {
    const state = await this.ensureState(botId);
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

    if (input.avatar !== undefined) {
      if (input.avatar === null) {
        delete profile.avatar;
      } else {
        const avatar = normalizeAvatar(input.avatar);
        if (!avatar) {
          throw new HttpError(422, "INVALID_INPUT", "avatar must be a supported shape and color");
        }
        profile.avatar = avatar;
      }
    }

    if (input.group !== undefined) {
      if (typeof input.group !== "string" || input.group.trim().length > 40) {
        throw new HttpError(422, "INVALID_INPUT", "group must be at most 40 characters");
      }
      const definition = await this.registry.setGroup(botId, input.group.trim() || undefined);
      state.group = definition.group;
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
    let contextChanged = false;
    if (input.contextChars !== undefined) {
      if (
        typeof input.contextChars !== "number" ||
        !Number.isFinite(input.contextChars) ||
        input.contextChars < 32_000 ||
        input.contextChars > 2_000_000
      ) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          "contextChars must be between 32000 and 2000000",
        );
      }
      const nextChars = Math.floor(input.contextChars);
      contextChanged = nextChars !== profile.contextChars;
      profile.contextChars = nextChars;
    }
    if (input.reasoningEffort !== undefined) {
      if (!isReasoningEffortSetting(input.reasoningEffort)) {
        throw new HttpError(
          422,
          "INVALID_INPUT",
          "reasoningEffort must be auto, off, low, medium or high",
        );
      }
      limitsChanged = limitsChanged || input.reasoningEffort !== profile.reasoningEffort;
      profile.reasoningEffort = input.reasoningEffort;
    }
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

    let skillsChanged = false;
    if (input.enabledSkills !== undefined) {
      if (
        !Array.isArray(input.enabledSkills) ||
        input.enabledSkills.some((name) => typeof name !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledSkills must be a string array");
      }
      const available = new Set(this.skills.registry.list().map((skill) => skill.name));
      const next = [
        ...new Set(input.enabledSkills.filter((name): name is string => available.has(name))),
      ];
      const current = this.enabledSkillsFor(profile);
      skillsChanged = next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledSkills = next;
    }

    let connectorsChanged = false;
    if (input.enabledConnectors !== undefined) {
      if (
        !Array.isArray(input.enabledConnectors) ||
        input.enabledConnectors.some((id) => typeof id !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledConnectors must be a string array");
      }
      const available = new Set(this.connectorPackagesCache.map((pkg) => pkg.id));
      const next = [
        ...new Set(
          input.enabledConnectors.filter((id): id is string => available.has(id)),
        ),
      ];
      const current = this.enabledConnectorsFor(profile);
      connectorsChanged = next.length !== current.length || next.some((id) => !current.includes(id));
      profile.enabledConnectors = next;
    }

    let codeAgentChanged = false;
    if (input.codeAgent !== undefined) {
      if (input.codeAgent === null) {
        codeAgentChanged = profile.codeAgent !== undefined;
        delete profile.codeAgent;
      } else {
        const raw = input.codeAgent as Record<string, unknown>;
        if (!raw || typeof raw !== "object") {
          throw new HttpError(422, "INVALID_INPUT", "codeAgent must be an object or null");
        }
        const provider = raw.provider;
        const adapter = typeof provider === "string" ? adapterFor(provider) : undefined;
        if (!adapter || !isProvider(provider)) {
          throw new HttpError(422, "INVALID_INPUT", "codeAgent.provider 未注册");
        }
        const permission =
          raw.permission === undefined ? "workspace-write" : raw.permission;
        if (permission !== "read-only" && permission !== "workspace-write") {
          throw new HttpError(
            422,
            "INVALID_INPUT",
            "codeAgent.permission 只能是 read-only 或 workspace-write",
          );
        }
        if (permission === "read-only" && !adapter.supportsReadOnly) {
          throw new HttpError(422, "INVALID_INPUT", `${adapter.label} 不支持只读模式`);
        }
        const view = this.codeAgentViews.find((entry) => entry.provider === provider);
        if (view && view.status === "not-installed") {
          throw new HttpError(422, "CODE_AGENT_NOT_INSTALLED", `${adapter.label} 尚未安装`);
        }
        const model =
          typeof raw.model === "string" && raw.model.trim()
            ? raw.model.trim().slice(0, 120)
            : undefined;
        const next: CodeAgentSettings = {
          provider: adapter.provider,
          permission,
          ...(model ? { model } : {}),
          ...(raw.codeOnly === true ? { codeOnly: true } : {}),
        };
        codeAgentChanged = JSON.stringify(profile.codeAgent ?? null) !== JSON.stringify(next);
        profile.codeAgent = next;
      }
    }

    let mcpChanged = false;
    if (input.enabledMcpServers !== undefined) {
      if (
        !Array.isArray(input.enabledMcpServers) ||
        input.enabledMcpServers.some((name) => typeof name !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledMcpServers must be a string array");
      }
      const available = new Set(this.mcpServerNames());
      const next = [
        ...new Set(input.enabledMcpServers.filter((name): name is string => available.has(name))),
      ];
      const current = this.enabledMcpServersFor(profile);
      mcpChanged = next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledMcpServers = next;
    }

    if (input.enabledMcpTools !== undefined) {
      if (
        !Array.isArray(input.enabledMcpTools) ||
        input.enabledMcpTools.some((name) => typeof name !== "string")
      ) {
        throw new HttpError(422, "INVALID_INPUT", "enabledMcpTools must be a string array");
      }
      const available = new Set(
        this.mcp.toolSummaries().map((tool) => tool.name),
      );
      const next = [
        ...new Set(input.enabledMcpTools.filter((name): name is string => available.has(name))),
      ];
      const current = this.enabledMcpToolsFor(profile);
      mcpChanged = mcpChanged || next.length !== current.length || next.some((name) => !current.includes(name));
      profile.enabledMcpTools = next;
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

    // 挂了执行手的 workspace 一律由 git 管理；不是仓库就自动 init，不再要求用户手动处理。
    if (profile.codeAgent && !(await ensureGitRepo(profile.workspace))) {
      throw new HttpError(
        422,
        "GIT_INIT_FAILED",
        `无法在 workspace 初始化 git：${profile.workspace}`,
      );
    }

    const nameChanged = profile.name !== state.profile.name;
    if (nameChanged) {
      // 委派 / @提及按 registry 的名字解析；设置改名必须写回，否则只能用 id 命中
      await this.registry.upsert({ id: botId, name: profile.name });
    }
    const modelChanged = profile.model !== state.profile.model;
    state.profile = profile;
    // 预算变化只改 runtime 上限，不重建 runtime，避免打断正在进行的 Turn
    if (contextChanged) state.runtime.setContextChars(profile.contextChars);
    if (workspaceChanged || soulChanged || limitsChanged || toolsChanged || skillsChanged || mcpChanged || connectorsChanged || modelChanged || codeAgentChanged) {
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
        this.reasoningEffortFor(profile),
        profile.contextChars,
        this.enabledSkillsFor(profile),
        this.enabledMcpServersFor(profile),
        this.enabledMcpToolsFor(profile),
        this.enabledConnectorsFor(profile),
        profile.codeAgent,
      );
      state.runtime.restoreMessages(messages);
      this.refreshRuntimeContext(state);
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
    this.broadcastHost({ type: "bot.changed", id: botId, action: "updated" });
    return this.botSettingsView(botId);
  }

  // —— 连接器（可安装包） ——

  /** botCount 必须按 Bot 实际启用的连接器统计；包库自身无法知道 Bot 配置。 */
  private async withConnectorBotCounts(views: ConnectorView[]): Promise<ConnectorView[]> {
    const available = new Set(this.connectorPackagesCache.map((pkg) => pkg.id));
    const counts = new Map<string, number>();
    for (const definition of await this.registry.list()) {
      const profile = await new BotSettingsStore(this.store.root, definition.id).load({
        schemaVersion: 1,
        name: definition.name,
        workspace: this.defaults.workspace,
        model: this.model,
        maxSteps: this.defaults.maxSteps,
        maxToolCalls: this.defaults.maxToolCalls,
        contextChars: this.maxContextChars,
        reasoningEffort: "auto",
      });
      const enabled =
        profile.enabledConnectors === undefined
          ? available
          : new Set(profile.enabledConnectors.filter((id) => available.has(id)));
      for (const id of enabled) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return views.map((view) => ({ ...view, botCount: counts.get(view.id) ?? 0 }));
  }

  async connectorView(includeToken = false): Promise<ConnectorView[]> {
    return await this.withConnectorBotCounts(await this.connectors.view({ includeToken }));
  }

  async connectorLocalDirs(): Promise<string[]> {
    return await this.connectors.localDirs();
  }

  async connectorInstall(input: {
    url: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
  }): Promise<{
    connectors: ConnectorView[];
    warnings: string[];
    skipped?: Array<{ id: string; reason: string }>;
  }> {
    const result = await this.connectors.install(input);
    if (input.confirm) await this.refreshConnectorPackages();
    return { ...result, connectors: await this.withConnectorBotCounts(result.connectors) };
  }

  async connectorAddLocalDir(dir: string): Promise<ConnectorView[]> {
    const views = await this.connectors.addLocalDir(dir);
    await this.refreshConnectorPackages();
    return await this.withConnectorBotCounts(views);
  }

  async connectorRemoveLocalDir(dir: string): Promise<ConnectorView[]> {
    const views = await this.connectors.removeLocalDir(dir);
    await this.refreshConnectorPackages();
    return await this.withConnectorBotCounts(views);
  }

  async connectorSetEnabled(id: string, enabled: boolean): Promise<ConnectorView[]> {
    const views = await this.connectors.setEnabled(id, enabled);
    await this.refreshConnectorPackages();
    this.rebuildAllRuntimes();
    return await this.withConnectorBotCounts(views);
  }

  async connectorSetTrusted(id: string, trusted: boolean): Promise<ConnectorView[]> {
    const views = await this.connectors.setTrusted(id, trusted);
    await this.refreshConnectorPackages();
    this.rebuildAllRuntimes();
    return await this.withConnectorBotCounts(views);
  }

  async connectorRotateToken(): Promise<ConnectorView[]> {
    await this.connectors.rotateToken();
    return await this.withConnectorBotCounts(await this.connectors.view({ includeToken: true }));
  }

  async connectorCheckUpdates(): Promise<ConnectorUpdateView[]> {
    return await this.connectors.checkUpdates();
  }

  async connectorUpdate(id: string, force = false): Promise<ConnectorView> {
    const view = await this.connectors.update(id, force);
    await this.refreshConnectorPackages();
    this.rebuildAllRuntimes();
    const [counted] = await this.withConnectorBotCounts([view]);
    return counted ?? view;
  }

  async connectorRollback(id: string): Promise<ConnectorView> {
    const view = await this.connectors.rollback(id);
    await this.refreshConnectorPackages();
    this.rebuildAllRuntimes();
    const [counted] = await this.withConnectorBotCounts([view]);
    return counted ?? view;
  }

  async connectorUninstall(id: string): Promise<void> {
    await this.connectors.uninstall(id);
    await this.refreshConnectorPackages();
    this.rebuildAllRuntimes();
  }

  connectorVerifyBridgeToken(header: string | undefined): boolean {
    return this.connectors.verifyBridgeToken(header);
  }

  connectorBridgeHello(machine?: string): { sessionId: string; connected: boolean } {
    return this.connectors.bridgeHello(machine);
  }

  async connectorBridgePoll(sessionId: string, timeoutMs?: number) {
    return await this.connectors.bridgePoll(sessionId, timeoutMs);
  }

  async connectorSendNotify(input: { title: string; message: string }) {
    return await this.connectors.sendNotify(input);
  }

  async vaultCreate(input: {
    kind?: unknown;
    title?: unknown;
    label?: unknown;
    fields?: unknown;
    tags?: unknown;
    ownerBotId?: unknown;
    allowedHosts?: unknown;
  }): Promise<VaultItemView> {
    try {
      const view = await this.vault.create({
        kind: typeof input.kind === "string" ? (input.kind as VaultKind) : undefined,
        title: typeof input.title === "string" ? input.title : "",
        fields: parseVaultFields(input.fields),
        tags: input.tags,
        ownerBotId: typeof input.ownerBotId === "string" ? input.ownerBotId : undefined,
        allowedHosts: input.allowedHosts,
        createdBy: "user",
      });
      this.broadcastHost({ type: "vault.changed", id: view.id, action: "created" });
      return view;
    } catch (error) {
      throw this.vaultHttpError(error);
    }
  }

  async vaultUpdate(
    id: string,
    input: {
      kind?: unknown;
      title?: unknown;
      fields?: unknown;
      removeFields?: unknown;
      tags?: unknown;
      ownerBotId?: unknown;
      allowedHosts?: unknown;
    },
  ): Promise<VaultItemView> {
    try {
      const view = await this.vault.update(id, {
        kind: typeof input.kind === "string" ? (input.kind as VaultKind) : undefined,
        title: typeof input.title === "string" ? input.title : undefined,
        fields: input.fields === undefined ? undefined : parseVaultFields(input.fields),
        removeFields: Array.isArray(input.removeFields)
          ? input.removeFields.filter((key): key is string => typeof key === "string")
          : undefined,
        tags: input.tags,
        ownerBotId: typeof input.ownerBotId === "string" ? input.ownerBotId : undefined,
        allowedHosts: input.allowedHosts,
        createdBy: "user",
      });
      if (!view) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
      this.broadcastHost({ type: "vault.changed", id: view.id, action: "updated" });
      return view;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw this.vaultHttpError(error);
    }
  }

  async vaultGet(id: string): Promise<VaultItemView> {
    const item = await this.vault.get(id);
    if (!item) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    return item;
  }

  async vaultList(): Promise<{ items: VaultItemView[] }> {
    return { items: await this.vault.list() };
  }

  /** 用户显式「显示」：返回明文，CredentialVault 内部已记审计 */
  async vaultReveal(
    id: string,
    keys?: string[],
  ): Promise<{ itemId: string; values: Record<string, string> }> {
    const values = await this.vault.reveal(id, keys);
    if (!values) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    return { itemId: id, values };
  }

  async vaultRemove(id: string): Promise<{ removed: true }> {
    const removed = await this.vault.remove(id);
    if (!removed) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    this.broadcastHost({ type: "vault.changed", id, action: "deleted" });
    return { removed: true };
  }

  async vaultProposals(): Promise<{ proposals: VaultProposalView[] }> {
    return { proposals: await this.vault.listProposals("pending") };
  }

  async vaultAcceptProposal(id: string): Promise<VaultItemView> {
    const item = await this.vault.acceptProposal(id);
    if (!item) throw new HttpError(404, "VAULT_PROPOSAL_NOT_FOUND", "vault proposal not found");
    this.broadcastHost({ type: "vault.changed", id: item.id, action: "accepted" });
    return item;
  }

  async vaultRejectProposal(id: string): Promise<{ rejected: true }> {
    const rejected = await this.vault.rejectProposal(id);
    if (!rejected) throw new HttpError(404, "VAULT_PROPOSAL_NOT_FOUND", "vault proposal not found");
    this.broadcastHost({ type: "vault.changed", action: "rejected" });
    return { rejected: true };
  }

  /** Bot 生成的待确认条目：只在用户接受后才落库 */
  async vaultPropose(input: {
    botId: string;
    turnId?: string;
    kind?: unknown;
    title?: unknown;
    fields?: unknown;
    tags?: unknown;
    allowedHosts?: unknown;
  }): Promise<VaultProposalView> {
    try {
      const proposal = await this.vault.propose({
        botId: input.botId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        kind: typeof input.kind === "string" ? (input.kind as VaultKind) : undefined,
        title: typeof input.title === "string" ? input.title : "",
        fields: parseVaultFields(input.fields),
        tags: input.tags,
        allowedHosts: input.allowedHosts,
      });
      this.broadcastHost({ type: "vault.changed", id: proposal.id, action: "proposed" });
      return proposal;
    } catch (error) {
      throw this.vaultHttpError(error);
    }
  }

  private vaultHttpError(error: unknown): HttpError {
    if (error instanceof HttpError) return error;
    return new HttpError(
      422,
      "VAULT_INVALID",
      error instanceof Error ? error.message : String(error),
    );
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
    if (!apiKey) {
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
    this.retrievalCache.invalidate();
    this.refreshRuntimeContext(state);
    await this.syncMemoryProjection(state);
  }

  /** 当前 MEMORY.md 文本：自动事实投影块由 facts 管理，不在手写视图里显示。 */
  async memoryContent(botId: string): Promise<string> {
    await this.ensureState(botId);
    const file = path.join(this.registry.memoryDir(botId), "MEMORY.md");
    const raw = await readFile(file, "utf8").catch(() => "# 核心记忆\n\n");
    return stripFactProjection(raw);
  }

  /** 保存 MEMORY.md 的手写部分；自动事实投影块由宿主重新拼接，不覆盖。 */
  async writeMemoryContent(botId: string, content: string): Promise<string> {
    await this.ensureState(botId);
    if (typeof content !== "string") {
      throw new HttpError(422, "INVALID_INPUT", "content must be a string");
    }
    if (content.length > 20_000) {
      throw new HttpError(413, "TOO_LARGE", "MEMORY.md content exceeds 20000 chars");
    }
    const state = this.states.get(botId);
    const facts = state?.facts ?? (await this.facts.active(botId));
    const handwritten = stripFactProjection(content).trimEnd();
    const next = applyFactProjection(handwritten, facts);
    await this.registry.writeMemory(botId, next);
    this.memoryCache.set(botId, next);
    await this.memory.commit(botId, "user edit MEMORY.md");
    this.rebuildAllRuntimes();
    return stripFactProjection(next);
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

  private knowledgeHttpError(error: unknown): HttpError {
    if (error instanceof SecretDetectedError) {
      return new HttpError(422, "SECRET_DETECTED", error.message);
    }
    if (error instanceof KnowledgeError) {
      const status =
        error.code === "NOT_FOUND"
          ? 404
          : error.code === "ALREADY_EXISTS" || error.code === "LOCKED" || error.code === "TYPE_MISMATCH"
            ? 409
            : error.code === "TOO_LARGE" || error.code === "TOO_MANY"
              ? 413
              : error.code === "SECRET_DETECTED"
                ? 422
                : 400;
      return new HttpError(status, error.code, error.message);
    }
    return new HttpError(500, "KNOWLEDGE_FAILED", error instanceof Error ? error.message : String(error));
  }

  async knowledgeView(botId: string) {
    await this.ensureState(botId);
    return await this.knowledge.view(botId);
  }

  async knowledgeRead(botId: string, id: string) {
    await this.ensureState(botId);
    const doc = await this.knowledge.read(botId, id);
    if (!doc) throw new HttpError(404, "NOT_FOUND", "knowledge document not found");
    return doc;
  }

  async knowledgeCreate(botId: string, body: Record<string, unknown>) {
    await this.ensureState(botId);
    try {
      const doc = await this.knowledge.write(botId, {
        id: typeof body.id === "string" ? body.id : undefined,
        title: typeof body.title === "string" ? body.title : "",
        type: body.type as never,
        tags: Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : [],
        body: typeof body.body === "string" ? body.body : "",
        mode: "create",
        actor: "user",
        status: body.status === "active" || body.status === "draft" ? body.status : "draft",
        confidence:
          body.confidence === "high" || body.confidence === "low" ? body.confidence : "medium",
      });
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeUpdate(botId: string, id: string, body: Record<string, unknown>) {
    await this.ensureState(botId);
    const existing = await this.knowledge.read(botId, id);
    if (!existing) throw new HttpError(404, "NOT_FOUND", "knowledge document not found");
    try {
      const doc = await this.knowledge.write(botId, {
        id,
        title: typeof body.title === "string" && body.title.trim() ? body.title : existing.title,
        type: (["pitfall", "runbook", "concept", "tool", "project"] as string[]).includes(
          String(body.type),
        )
          ? (body.type as never)
          : existing.type,
        tags: Array.isArray(body.tags)
          ? body.tags.filter((tag): tag is string => typeof tag === "string")
          : existing.tags,
        body: typeof body.body === "string" ? body.body : existing.body,
        mode: "replace",
        actor: "user",
        status:
          body.status === "active" || body.status === "draft" || body.status === "archived"
            ? body.status
            : existing.status,
        confidence:
          body.confidence === "high" || body.confidence === "medium" || body.confidence === "low"
            ? body.confidence
            : existing.confidence,
        lockedByUser:
          typeof body.lockedByUser === "boolean" ? body.lockedByUser : existing.lockedByUser,
      });
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeArchive(botId: string, id: string): Promise<boolean> {
    await this.ensureState(botId);
    const changed = await this.knowledge.archive(botId, id);
    if (changed) await this.refreshKnowledgeSummary(botId);
    return changed;
  }

  async knowledgeRestore(botId: string, id: string): Promise<boolean> {
    await this.ensureState(botId);
    const changed = await this.knowledge.restore(botId, id);
    if (changed) await this.refreshKnowledgeSummary(botId);
    return changed;
  }

  async knowledgeDelete(botId: string, id: string): Promise<boolean> {
    await this.ensureState(botId);
    const changed = await this.knowledge.delete(botId, id);
    if (changed) await this.refreshKnowledgeSummary(botId);
    return changed;
  }

  async knowledgeMoveDoc(botId: string, id: string, folder: string) {
    await this.ensureState(botId);
    try {
      const doc = await this.knowledge.moveDoc(botId, id, folder);
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeCreateFolder(botId: string, folderId: string) {
    await this.ensureState(botId);
    try {
      return await this.knowledge.createFolder(botId, folderId);
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeMoveFolder(
    botId: string,
    folderId: string,
    parent: string,
    name?: string,
  ) {
    await this.ensureState(botId);
    try {
      return await this.knowledge.moveFolder(botId, folderId, parent, name);
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeRenameDoc(botId: string, id: string, title: string) {
    await this.ensureState(botId);
    try {
      const doc = await this.knowledge.renameDoc(botId, id, title);
      await this.refreshKnowledgeSummary(botId);
      return doc;
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeDeleteFolder(botId: string, folderId: string): Promise<boolean> {
    await this.ensureState(botId);
    try {
      return await this.knowledge.deleteFolder(botId, folderId);
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeMaintenance(botId: string) {
    await this.ensureState(botId);
    return await this.knowledge.maintenance(botId);
  }

  async knowledgeApplySuggestion(
    botId: string,
    suggestionId: string,
    action: "merge" | "archive" | "delete",
  ) {
    await this.ensureState(botId);
    try {
      const result = await this.knowledge.applySuggestion(botId, suggestionId, action);
      await this.refreshKnowledgeSummary(botId);
      return result;
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeSearch(botId: string, query: string, options: Record<string, unknown> = {}) {
    await this.ensureState(botId);
    return await this.knowledge.search(botId, query, {
      type: typeof options.type === "string" ? (options.type as never) : undefined,
      tags: Array.isArray(options.tags)
        ? options.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined,
      limit: typeof options.limit === "number" ? options.limit : undefined,
    });
  }

  async knowledgeCommits(botId: string, id?: string) {
    await this.ensureState(botId);
    return await this.knowledge.commits(botId, id);
  }

  async knowledgeDiff(botId: string, hash: string): Promise<string> {
    await this.ensureState(botId);
    try {
      return await this.knowledge.diff(botId, hash);
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

  async knowledgeExport(
    botId: string,
    options: { format?: string; doc?: string; scope?: string },
  ) {
    await this.ensureState(botId);
    const format = options.format === "json" || options.format === "zip" ? options.format : "md";
    try {
      if (options.scope === "all") {
        const bots = await this.registry.list();
        return await this.knowledge.exportAll(format === "json" ? "json" : "zip", bots.map((bot) => bot.id));
      }
      return await this.knowledge.export(botId, format === "json" ? "json" : format === "zip" ? "zip" : "md", options.doc);
    } catch (error) {
      throw this.knowledgeHttpError(error);
    }
  }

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
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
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

  private scheduledHttpError(error: unknown): never {
    if (error instanceof ScheduledTaskError) {
      throw new HttpError(error.status, error.code, error.message);
    }
    throw error;
  }

  private async startScheduler(): Promise<void> {
    await this.scheduledTasks.list();
    this.schedulerTimer = setInterval(() => {
      void this.runSchedulerTick().catch((error) => {
        this.logger?.({
          event: "web.scheduled.tick.error",
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, 15_000);
    this.schedulerTimer.unref?.();
  }

  /** 公开给测试确定性触发；生产由 15s timer 调用 */
  async runSchedulerTick(now = Date.now()): Promise<void> {
    const tasks = await this.scheduledTasks.list();
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt <= 0 || task.nextRunAt > now) continue;
      const scheduledAt = task.nextRunAt;
      const next = nextRunAfter(task, scheduledAt + 1);
      await this.scheduledTasks.advance(task.id, scheduledAt, next, now);
      await this.executeScheduledTask(task, scheduledAt).catch((error) => {
        this.logger?.({
          event: "web.scheduled.execute.error",
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }

  async scheduledTaskBots(): Promise<BotOptionView[]> {
    const bots = await this.registry.list();
    return bots.map((definition) => {
      const state = this.states.get(definition.id);
      return {
        id: definition.id,
        name: state?.profile.name ?? definition.name,
        kind: definition.kind,
        ...(definition.group || state?.group ? { group: definition.group ?? state?.group } : {}),
        ...(definition.specialist ? { domain: definition.specialist.domain } : {}),
        status: definition.status,
        model: state?.profile.model ?? this.model,
      };
    });
  }

  async scheduledTasksView(): Promise<ScheduledTasksView> {
    const view = await this.scheduledTasks.view();
    return { ...view, bots: await this.scheduledTaskBots() };
  }

  async createScheduledTask(raw: unknown): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.create(raw);
      this.broadcastHost({ type: "scheduled.changed", id: view.id, action: "created" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  }

  async updateScheduledTask(id: string, patch: unknown): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.update(id, patch);
      this.broadcastHost({ type: "scheduled.changed", id, action: "updated" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  }

  async setScheduledTaskEnabled(id: string, enabled: boolean): Promise<ScheduledTaskView> {
    try {
      const view = await this.scheduledTasks.setEnabled(id, enabled);
      this.broadcastHost({ type: "scheduled.changed", id, action: "toggled" });
      return view;
    } catch (error) {
      this.scheduledHttpError(error);
    }
  }

  async deleteScheduledTask(id: string): Promise<void> {
    try {
      if (!(await this.scheduledTasks.remove(id))) {
        throw new HttpError(404, "SCHEDULE_NOT_FOUND", "scheduled task not found");
      }
      this.broadcastHost({ type: "scheduled.changed", id, action: "deleted" });
    } catch (error) {
      this.scheduledHttpError(error);
    }
  }

  async runScheduledTaskNow(id: string): Promise<ScheduledTaskRunView> {
    const task = await this.scheduledTasks.get(id);
    if (!task) throw new HttpError(404, "SCHEDULE_NOT_FOUND", "scheduled task not found");
    return await this.executeScheduledTask(task, Date.now());
  }

  private async executeScheduledTask(
    task: ScheduledTaskRecord,
    scheduledAt: number,
  ): Promise<ScheduledTaskRunView> {
    const run: ScheduledTaskRunView = {
      id: randomUUID(),
      taskId: task.id,
      taskName: task.name,
      botId: task.botId,
      scheduledAt,
      startedAt: Date.now(),
      status: "running",
    };
    let finalRun = run;
    await this.scheduledTasks.addRun(task.id, run);
    this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.started" });

    const finish = async (patch: Partial<ScheduledTaskRunView>): Promise<void> => {
      const patched = await this.scheduledTasks.patchRun(task.id, run.id, {
        ...patch,
        endedAt: Date.now(),
      });
      if (patched) finalRun = patched;
      this.broadcastHost({ type: "scheduled.changed", id: task.id, action: "run.finished" });
    };

    let definition = null;
    try {
      definition = await this.registry.get(task.botId);
    } catch {
      definition = null;
    }
    if (!definition || definition.status !== "active") {
      await finish({ status: "failed", error: "BOT_UNAVAILABLE" });
      return finalRun;
    }
    const state = this.states.get(task.botId);
    if (state?.record.turns.some((turn) => turn.status === "running")) {
      await finish({ status: "failed", error: "BOT_BUSY" });
      return finalRun;
    }

    let cleanup: () => void = () => undefined;
    if (definition.kind === "main") {
      let turnId = "";
      let endedEarly = false;
      let done = false;
      let unsubscribe: () => void = () => undefined;
      let timer: NodeJS.Timeout | null = null;
      cleanup = () => {
        unsubscribe();
        if (timer) clearTimeout(timer);
        this.scheduledCompletionCleanups.delete(cleanup);
      };
      const finalize = async (): Promise<void> => {
        if (done || !turnId) return;
        const target = this.states.get(task.botId);
        const turn = target?.record.turns.find((entry) => entry.id === turnId);
        if (!turn || turn.status === "running") return;
        done = true;
        const succeeded = turn.status === "done";
        await finish({
          status: succeeded ? "succeeded" : "failed",
          turnId,
          summary: (turn.assistant?.content ?? "").slice(0, 1_000) || undefined,
          ...(succeeded
            ? {}
            : { error: turn.errorCode ?? "TURN_FAILED" }),
        });
        cleanup();
      };
      unsubscribe = this.subscribeHostEvents((event) => {
        if (
          event.type === "bot.changed" &&
          event.id === task.botId &&
          event.action === "turn.ended"
        ) {
          if (!turnId) {
            endedEarly = true;
            return;
          }
          void finalize();
        }
      });
      this.scheduledCompletionCleanups.add(cleanup);
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        void finish({ status: "failed", error: "TIMEOUT" }).finally(cleanup);
      }, SCHEDULED_TIMEOUT_MS);
      timer.unref?.();
      try {
        const started = await this.startTurn(task.botId, task.prompt, "sched-" + randomUUID());
        turnId = started.turnId;
        if (endedEarly) await finalize();
      } catch (error) {
        cleanup();
        await finish({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return finalRun;
    }

    if (!definition.specialist) {
      await finish({ status: "failed", error: "SPECIALIST_PROFILE_MISSING" });
      return finalRun;
    }
    let taskRecordId = "";
    try {
      const specialistTask = await this.tasks.create({
        assigneeId: definition.id,
        domain: definition.specialist.domain,
        goal: task.prompt,
        acceptance: ["按指令完成任务并通过 task_report 回报结果"],
        memoryScope: this.taskMemoryScope(definition.specialist.memoryScope, undefined),
      });
      taskRecordId = specialistTask.brief.taskId;
      let done = false;
      let unsubscribe: () => void = () => undefined;
      let timer: NodeJS.Timeout | null = null;
      cleanup = () => {
        unsubscribe();
        if (timer) clearTimeout(timer);
        this.scheduledCompletionCleanups.delete(cleanup);
      };
      const finalize = async (): Promise<void> => {
        if (done) return;
        const record = await this.tasks.get(taskRecordId);
        const result = record?.result;
        if (!result) return;
        done = true;
        const needsUser = result.status === "needs_user";
        await finish({
          status: result.status === "succeeded" ? "succeeded" : "failed",
          taskRecordId,
          summary: result.summary.slice(0, 1_000) || undefined,
          ...(needsUser
            ? { error: "NEEDS_USER: " + (result.userDecisionsNeeded ?? []).join("; ") }
            : {}),
        });
        cleanup();
      };
      unsubscribe = this.subscribeHostEvents((event) => {
        if (
          event.type === "task.changed" &&
          event.id === taskRecordId &&
          event.action === "result"
        ) {
          void finalize();
        }
      });
      this.scheduledCompletionCleanups.add(cleanup);
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        void finish({ status: "failed", error: "TIMEOUT" }).finally(cleanup);
      }, SCHEDULED_TIMEOUT_MS);
      timer.unref?.();
      await this.startTurn(
        definition.id,
        this.renderTaskPrompt(specialistTask.brief),
        "sched-" + randomUUID(),
        { taskId: taskRecordId, internal: true },
      );
    } catch (error) {
      cleanup();
      if (taskRecordId) {
        await this.tasks.cancel(taskRecordId, "SCHEDULED_DISPATCH_FAILED").catch(() => undefined);
      }
      await finish({
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return finalRun;
  }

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
    const pending = this.pendingApprovals.get(id);
    if (!pending) throw new HttpError(404, "APPROVAL_NOT_FOUND", "approval not found");
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(id);
    pending.resolve(approved);
    this.broadcastHost({ type: "approval.resolved", id, approved });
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
    const note: MessageView = {
      id: "msg-" + randomUUID(),
      role: "user",
      content: eventContent,
      createdAt: Date.now(),
    };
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
  ): Promise<void> {
    let terminal = false;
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
function formatCoordinationRequestNote(request: CoordinationRequest): string {
  const lines = [
    "[协作请求] " + request.requestId,
    "来源 Bot：" + request.fromBotId + (request.sourceTaskId ? "（任务 " + request.sourceTaskId + "）" : ""),
    "需要领域：" + request.neededDomain,
    "原因：" + request.reason,
    "目标：" + request.goal,
    "紧急度：" + (request.urgency ?? "normal"),
  ];
  if (request.materials.length) {
    lines.push(
      "材料：",
      ...request.materials.map((item) => "- " + (item.label || item.kind || "材料") + (item.ref ? " → " + item.ref : "")),
    );
  }
  if (request.constraints.length) lines.push("约束：", ...request.constraints.map((item) => "- " + item));
  if (request.doNot.length) lines.push("禁止：", ...request.doNot.map((item) => "- " + item));
  lines.push("请用 task_specialists / task_assign 异步派发；不要等待本 Bot。");
  const text = lines.join("\n");
  return text.length > 8_000 ? text.slice(0, 8_000) + "\n[truncated]" : text;
}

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
