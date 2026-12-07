import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { createProvider, ProviderError } from "@hl/ai";
import type { ImageInput, Message, Provider, ReasoningEffort } from "@hl/ai";
import type { AgentRuntime, RunEvent, Tool } from "@hl/agent-core";
import {
  buildSystemPrompt,
  connectorHintText,
  createConnectorTools,
  createHarness,
  createSkillTools,
  loadConfig,
  McpManager,
  promptFingerprint,
  redactSecrets,
  runtimeWorkspace,
  wslDistro,
} from "@hl/harness";
import {
  CodeAgentConfigStore,
  CodeAgentSessionStore,
  createCodeAgentTools,
  agentRuntimeEnv,
  ensurePiMcpAdapter,
  piMcpAdapterEntry,
  resolveAgentRuntimeEnv,
  resolveExecutorModel,
  runtimePath,
  toLinuxPath,
  wslHome,
  type AgentRuntimeEnv,
} from "@hl/code-agents";
import { existsSync } from "node:fs";
import { appendFile, chmod, copyFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { atomicWrite, type AppConfig, type HarnessOptions, type McpServerConfig, type SkillRegistry } from "@hl/harness";
import type {
  CodeAgentCapabilitySettings,
  CodeAgentProvider,
  CodeAgentProviderView,
  CodeAgentSettings,
  WorkspaceEnvironment,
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
  MessageView,
  NotificationChannel,
  NotificationDeliveryView,
  ScheduledTaskRunView,
  ServerEvent,
  SettingsView,
  SkillLibraryView,
  SkillSummaryView,
  StartTurnResult,
  TurnFileView,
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
import { searchHistory } from "./history.ts";
import { ConsolidationStore, type ConsolidationItem } from "./consolidation.ts";
import { CHECKPOINT_RATIOS, updateSessionState } from "./session-writer.ts";
import { BotRegistry, DEFAULT_BOT_ID, type BotDefinition } from "./bots.ts";
import { MemoryStore } from "./memory.ts";
import {
  availableWorkspaceEnv,
  BotSettingsStore,
  isModelProvider,
  normalizeAvatar,
  SettingsStore,
  type BotSettings,
} from "./settings.ts";
import type { ModelEntry } from "./settings.ts";
import {
  ConversationStore,
  InboxStore,
  trimConversationTurns,
  turnRetention,
  type ConversationRecord,
} from "./store.ts";
import { ScheduledTaskStore, type ScheduledTaskRecord } from "./scheduled-tasks.ts";
import { WorkflowStore } from "./workflows.ts";
import { FileTriggerWatcher } from "./triggers/file-watcher.ts";
import { NotificationDispatcher } from "./notifications.ts";
import { FactProposalStore } from "./fact-proposals.ts";
import { PrivateNotesStore } from "./notes.ts";
import { KnowledgeStore } from "./knowledge.ts";
import { CredentialVault, hostAllowed } from "./vault.ts";
import { SkillLibrary } from "./skills.ts";
import { McpServerStore } from "./mcp-servers.ts";
import { HttpError } from "./manager/errors.ts";
import type { ConnectorCallInput } from "./connector-library.ts";
import { knowledgeApi, type KnowledgeApi } from "./manager/knowledge-api.ts";
import { vaultApi, type VaultApi } from "./manager/vault-api.ts";
import { skillsApi, type SkillsApi } from "./manager/skills-api.ts";
import { mcpApi, hasRunningTurn as mcpHasRunningTurn, reloadMcp as mcpReload, type McpApi } from "./manager/mcp-api.ts";
import { collaborationTools, type CollaborationTools } from "./manager/tools/collaboration-tools.ts";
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
import { directoryApi, type DirectoryApi } from "./manager/directory-api.ts";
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
/** 全局同时运行的前台 Turn 上限；后台委派/内部任务不计入 */
const MAX_RUNNING_TURNS = 2;
/** 前台 Turn 等待名额的队列长度；满了才直接 429 */
const MAX_QUEUED_TURNS = 8;
/** 前台 Turn 排队最长时间；超时仍在排队则 429，避免请求无限悬挂 */
const TURN_QUEUE_TIMEOUT_MS = 30_000;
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

/** 创建 Bot runtime 所需的全部输入；集中成对象，避免长参数列表和调用点错位 */
export type RuntimeOptions = {
  botId: string;
  workspace: string;
  model: string;
  maxSteps: number;
  maxToolCalls: number;
  enabledTools?: string[];
  reasoningEffort?: ReasoningEffort;
  contextChars?: number;
  enabledSkills?: string[];
  enabledMcpServers?: string[];
  enabledMcpTools?: string[];
  enabledConnectors?: string[];
  codeAgent?: CodeAgentSettings;
  codeAgentCapabilities?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  workspaceEnv?: WorkspaceEnvironment;
  skillRegistry?: SkillRegistry;
};

/** @ 提及与 bot_delegate 共用的回填记录：目标 Turn 结束后统一写回来源对话 */
type DelegationBackfill = {
  kind: "mention" | "tool";
  fromBotId: string;
  targetId: string;
  targetName: string;
  task: string;
  startedAt: number;
  /** @ 提及在发起时就建好的影子 Turn；bot_delegate 在回填时新建结果 Turn */
  fromTurnId?: string;
  clientTurnId?: string;
  /** bot_delegate 专用：超时定时器与防环边 */
  timer?: NodeJS.Timeout;
  edge?: string;
};

export { HttpError } from "./manager/errors.ts";

interface ManagerOptions {
  config: AppConfig;
  provider: Provider;
  allowBash: boolean;
  /** 默认关闭 destructive 工具审批；仅显式传 true 时启用 */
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
  /** 测试可注入执行手探测快照；省略时启动时真实探测 */
  codeAgentViews?: CodeAgentProviderView[];
  /** 连接器包库；省略时按 dataDir 默认创建 */
  connectors?: ConnectorLibrary;
  epoch: string;
  logger?: (event: Record<string, unknown>) => void;
}

export interface ConversationState {
  record: ConversationRecord;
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
  /** 执行手会话与运行记录，落在 <home>/web/code-agents/<botId> */
  private codeAgentSessions = new CodeAgentSessionStore("");
  /** 执行手安装状态快照；由 refreshCodeAgentViews 刷新，视图读取缓存避免每次探测 */
  private codeAgentViews: CodeAgentProviderView[] = [];
  /** WSL 环境下的执行手探测快照 */
  private codeAgentViewsWsl: CodeAgentProviderView[] = [];
  /** 测试注入的探测快照；存在时跳过启动时的真实探测 */
  private readonly injectedCodeAgentViews?: CodeAgentProviderView[];
  /** 按 provider 注入执行手进程的环境（模型凭据 + 隔离的 pi 配置目录） */
  private codeAgentEnvByProvider: Record<string, Record<string, string>> = {};
  /** 按 provider 注入的会话级配置项（thinking / sandbox 等） */
  private codeAgentOptionsByProvider: Record<string, Record<string, string>> = {};
  /** 按 provider 的全局默认模型；Bot 端 codeAgent.model 优先 */
  private codeAgentModelsByProvider: Record<string, string> = {};
  /** 按 provider 的执行手超时（毫秒）；未配置时用执行手默认值 */
  private codeAgentTimeoutsByProvider: Record<
    string,
    { taskTimeoutMs?: number; idleTimeoutMs?: number }
  > = {};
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
  /** conversation.json 保留的完整 Turn 数；更早记录只在 log.jsonl */
  private readonly turnRetention = turnRetention();
  /** 每个 Bot 上次创建 runtime 时的输入指纹：设置变更时只重建真正受影响的 Bot */
  private readonly runtimeFingerprints = new Map<string, string>();
  /** 已占用前台名额的 Turn；用于幂等释放 */
  private readonly foregroundTurns = new Set<string>();
  /** 前台名额计数：包含刚准入、尚未写入 turns 的 Turn */
  private foregroundRunning = 0;
  /** 前台 Turn 准入队列：达到上限先排队，而不是直接 429 */
  private readonly turnQueue: Array<{
    resolve: () => void;
    reject: (error: HttpError) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private metaHarness: ReturnType<typeof createHarness>;
  private readonly hostSubscribers = new Set<(event: HostEvent) => void>();
  /** 每 Bot 未读 Inbox 计数缓存（botSummaries 同步返回） */
  private readonly inboxUnread = new Map<string, number>();
  /** SOUL/MEMORY 内容缓存（runtime 创建时注入 system prompt） */
  private readonly soulCache = new Map<string, string>();
  private readonly memoryCache = new Map<string, string>();
  private readonly knowledgeSummaryCache = new Map<string, string>();
  /** 进行中的跨 Bot 回填（@ 提及与 bot_delegate 共用）：目标 turnId → 来源与任务 */
  private readonly pendingBackfills = new Map<string, DelegationBackfill>();
  /** 工具发起的 Bot 间委派边（防 A→B→A 死锁） */
  private readonly activeDelegations = new Set<string>();
  /** destructive 工具待审批请求 */
  private readonly pendingApprovals = new Map<
    string,
    { resolve: (approved: boolean) => void; timer: NodeJS.Timeout; botId: string }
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
    workspaceEnv: WorkspaceEnvironment;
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
    this.injectedCodeAgentViews = options.codeAgentViews;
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
      workspaceEnv: "windows",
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

  /** MCP 工具集合变化后延迟重建 runtime，避免周期刷新抖动。只重建启用了 MCP 的 Bot。 */
  private scheduleMcpRebuild(): void {
    if (this.mcpRebuildTimer) return;
    this.mcpRebuildTimer = setTimeout(() => {
      this.mcpRebuildTimer = null;
      const affected = new Set(this.botsAffectedByMcp());
      if (affected.size > 0) {
        this.providerCache.clear();
        this.metaHarness = this.buildMetaHarness();
        for (const state of this.states.values()) {
          if (!affected.has(state.record.botId)) continue;
          this.replaceRuntime(state);
        }
      }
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
      // MCP 热重载只读 mcp.servers，不应被缺少 API Key 阻断（桌面端允许无 key 启动）。
      const loaded = await loadConfig({ path: file, allowMissingApiKey: true });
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
      workspaceEnv: saved.defaultWorkspaceEnv,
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
    if (this.injectedCodeAgentViews) {
      this.codeAgentViews = this.injectedCodeAgentViews;
      this.codeAgentViewsWsl = [];
    } else {
      await this.refreshCodeAgentViews().catch(() => undefined);
    }
    this.startConfigWatch();
    const bots = await this.registry.list();
    for (const bot of bots) {
      await this.ensureState(bot.id);
      await this.knowledge.ensure(bot.id);
      await this.refreshKnowledgeSummary(bot.id);
    }
    await this.startScheduler();
    for (const state of this.states.values()) {
      this.scheduleConsolidation(state);
    }
    await this.recomputeUnread();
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

  /** 由 Bot 当前设置生成 runtime 输入；创建与按需重建共用同一份来源 */
  private runtimeOptionsFor(state: ConversationState): RuntimeOptions {
    const env = state.profile.workspaceEnv ?? "windows";
    return {
      botId: state.record.botId,
      workspace: state.profile.workspace,
      model: state.profile.model,
      maxSteps: state.profile.maxSteps,
      maxToolCalls: state.profile.maxToolCalls,
      enabledTools: state.profile.enabledTools,
      reasoningEffort: this.reasoningEffortFor(state.profile),
      contextChars: state.profile.contextChars,
      enabledSkills: this.enabledSkillsFor(state.profile, env),
      enabledMcpServers: this.enabledMcpServersFor(state.profile),
      enabledMcpTools: this.enabledMcpToolsFor(state.profile),
      enabledConnectors: this.enabledConnectorsFor(state.profile),
      codeAgent: state.profile.codeAgent,
      codeAgentCapabilities: this.codeAgentCapabilitiesFor(state.profile, env),
      workspaceEnv: env,
      skillRegistry: this.skills.registryForProfile(this.skillDirsFor(state.profile, env), env),
    };
  }

  /** 指纹只覆盖会影响 runtime 的输入；技能库等全局内容变化时由强制重建处理 */
  private runtimeFingerprint(options: RuntimeOptions): string {
    const entry = this.modelEntry(options.model);
    return JSON.stringify({
      ...options,
      skillRegistry: undefined,
      modelEntry: {
        name: entry.name,
        provider: entry.provider,
        model: entry.model,
        baseUrl: entry.baseUrl,
        hasApiKey: Boolean(entry.apiKey),
      },
      fallbackModel: this.fallbackModel,
      ...(options.codeAgent
        ? {
            codeAgentRevision: this.codeAgentRevision,
            codeAgentModels: this.codeAgentModelsByProvider,
            codeAgentTimeouts: this.codeAgentTimeoutsByProvider[options.codeAgent.provider] ?? {},
          }
        : {}),
    });
  }

  /** 重建单个 Bot 的 runtime，并记录这次使用的输入指纹 */
  private replaceRuntime(state: ConversationState, options = this.runtimeOptionsFor(state)): void {
    const messages = state.record.messages;
    state.runtime = this.createRuntime(options);
    this.runtimeFingerprints.set(state.record.botId, this.runtimeFingerprint(options));
    state.runtime.restoreMessages(messages);
    this.refreshRuntimeContext(state);
  }

  /** 全局内容（MCP/连接器/技能库等）变化后重建所有 Bot 的 runtime */
  private rebuildAllRuntimes(): void {
    this.providerCache.clear();
    this.metaHarness = this.buildMetaHarness();
    for (const state of this.states.values()) {
      this.replaceRuntime(state);
    }
  }

  /**
   * 只重建指定 Bot 的 runtime。
   * 重建前按 Bot 自己的环境预热技能注册表，避免 WSL 专属目录在 createRuntime 里同步扫描。
   */
  private async rebuildRuntimesFor(botIds: Iterable<string>): Promise<void> {
    const ids = [...new Set(botIds)];
    if (ids.length === 0) return;
    this.providerCache.clear();
    this.metaHarness = this.buildMetaHarness();
    for (const botId of ids) {
      const state = this.states.get(botId);
      if (!state) continue;
      const env = state.profile.workspaceEnv ?? "windows";
      // 先刷新注册表，再计算 enabledSkills；否则 undefined 的 Bot 会拿到旧的默认技能列表。
      const skillRegistry = await this.prepareBotSkillRegistry(state.profile, env);
      const options = this.runtimeOptionsFor(state);
      options.skillRegistry = skillRegistry;
      this.replaceRuntime(state, options);
    }
  }

  /** 技能库变化后，找出启用了该技能的 Bot；name 省略表示该环境所有可见技能的 Bot */
  private botsAffectedBySkill(name?: string, env?: WorkspaceEnvironment): string[] {
    const ids: string[] = [];
    for (const state of this.states.values()) {
      const stateEnv = state.profile.workspaceEnv ?? "windows";
      if (env && stateEnv !== env) continue;
      const explicit = stateEnv === "wsl" ? state.profile.enabledSkillsWsl : state.profile.enabledSkills;
      if (name) {
        if (explicit === undefined || explicit.includes(name)) ids.push(state.record.botId);
      } else if (this.enabledSkillsFor(state.profile, stateEnv).length > 0) {
        ids.push(state.record.botId);
      }
    }
    return ids;
  }

  /** MCP server 变化后，找出启用了该 server 的 Bot；name 省略表示所有启用 MCP 的 Bot */
  private botsAffectedByMcp(name?: string): string[] {
    const ids: string[] = [];
    for (const state of this.states.values()) {
      const explicit = state.profile.enabledMcpServers;
      if (name) {
        if (explicit === undefined || explicit.includes(name)) ids.push(state.record.botId);
      } else if (this.enabledMcpServersFor(state.profile).length > 0) {
        ids.push(state.record.botId);
      }
    }
    return ids;
  }

  /** 连接器变化后，找出启用了该连接器的 Bot；id 省略表示所有启用连接器的 Bot */
  private botsAffectedByConnector(id?: string): string[] {
    const ids: string[] = [];
    for (const state of this.states.values()) {
      const explicit = state.profile.enabledConnectors;
      if (id) {
        if (explicit === undefined || explicit.includes(id)) ids.push(state.record.botId);
      } else if (this.enabledConnectorsFor(state.profile).length > 0) {
        ids.push(state.record.botId);
      }
    }
    return ids;
  }

  /** 设置变更后只重建输入真正变化的 Bot，避免「改一处、整表重建」 */
  private rebuildChangedRuntimes(): void {
    this.providerCache.clear();
    this.metaHarness = this.buildMetaHarness();
    for (const state of this.states.values()) {
      const options = this.runtimeOptionsFor(state);
      if (this.runtimeFingerprints.get(state.record.botId) === this.runtimeFingerprint(options)) {
        continue;
      }
      this.replaceRuntime(state, options);
    }
  }

  /** 执行手能力白名单按运行环境各存一份 */
  private codeAgentCapabilitiesFor(
    profile: BotSettings,
    env: WorkspaceEnvironment,
  ): Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>> | undefined {
    return env === "wsl" ? profile.codeAgentCapabilitiesWsl : profile.codeAgentCapabilities;
  }

  /** Bot 专属 skills 扫描目录按运行环境各存一份 */
  private skillDirsFor(profile: BotSettings, env: WorkspaceEnvironment): string[] {
    return env === "wsl" ? profile.skillDirsWsl ?? [] : profile.skillDirs ?? [];
  }

  /**
   * 构造并刷新该 Bot 在该环境下的 skills 注册表。
   * createRuntime 是同步的，所以所有调用点在构造 runtime 前先经过这里预热。
   */
  async prepareBotSkillRegistry(
    profile: BotSettings,
    env: WorkspaceEnvironment,
  ): Promise<SkillRegistry> {
    if (env === "wsl" && !this.skills.wslSupported()) return this.skills.wslRegistry;
    const dirs = this.skillDirsFor(profile, env);
    if (dirs.length === 0) return this.skills.registryFor(env);
    const registry = this.skills.registryForProfile(dirs, env);
    await registry.refresh();
    return registry;
  }

  /** 页面就绪后调用：先把请求返回，再在后台启动 WSL 并刷新 WSL 技能 */
  warmWsl(): void {
    setTimeout(() => {
      void this.skills.warmWsl().catch(() => undefined);
    }, 0).unref?.();
  }

  /** 重新扫描指定 Bot 在该环境下的 skills 目录，并返回最新设置视图 */
  async refreshBotSkills(
    botId: string,
    env: WorkspaceEnvironment = "windows",
  ): Promise<BotSettingsView> {
    const state = await this.ensureState(botId);
    if (env === "wsl" && !this.skills.wslSupported()) return this.botSettingsView(botId);
    // rebuildRuntimesFor 会先刷新该 Bot 的技能注册表，这里不再重复扫描。
    await this.rebuildRuntimesFor([botId]);
    this.broadcastHost({ type: "skill.changed", action: "refreshed" });
    return this.botSettingsView(botId);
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
    workspaceEnv: WorkspaceEnvironment = "windows",
    skillRegistry?: SkillRegistry,
  ): Promise<{ args?: string[]; env?: Record<string, string> }> {
    const root = path.join(this.store.root, "code-agents", "launch");
    const safeId = botId.replace(/[^A-Za-z0-9_-]/g, "_");
    const runtime: AgentRuntimeEnv = await resolveAgentRuntimeEnv(workspaceEnv);
    const isWsl = workspaceEnv === "wsl";
    // 宿主路径按运行环境转换成执行手可见的路径
    const agentPath = (value: string): string => runtimePath(value, runtime);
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
        args.push("--tools", value === "" && !isWsl && process.platform === "win32" ? '""' : value);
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
        // Windows 下 AcpTransport 走 shell:true，含空格的路径必须自带引号；WSL 下传 Linux 裸路径
        args.push(
          "--mcp-config",
          isWsl ? agentPath(file) : process.platform === "win32" ? `"${file}"` : file,
        );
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
        const realHome = path.join(isWsl ? wslHome(runtime) : os.homedir(), ".codebuddy");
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
          (skillRegistry ?? this.skills.registryFor(workspaceEnv))
            .list()
            .map((skill) => [skill.name, skill.dir] as const),
        );
        const chosen = skills
          .map((name) => dirs.get(name))
          .filter((dir): dir is string => Boolean(dir));
        env.CODEBUDDY_CONFIG_DIR = agentPath(home);
        env.CODEBUDDY_PROJECT_CONFIG_DIR = agentPath(project);
        env.CODEBUDDY_BUILTIN_SKILLS_DIR = agentPath(builtin);
        const skillDirs = chosen.map((dir) => agentPath(dir));
        // WSL 下 PATH 分隔符是 ":"，Windows 下是 ";"
        env.CODEBUDDY_SESSION_SKILL_DIRS = skillDirs.join(
          isWsl ? ":" : path.delimiter,
        );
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
          (skillRegistry ?? this.skills.registryFor(workspaceEnv))
            .list()
            .map((skill) => [skill.name, skill.dir] as const),
        );
        for (const name of skills) {
          const dir = dirs.get(name);
          // pi 的 --skill 实际按 markdown 文件加载；传目录会报
          // "skill path is not a markdown file" 并静默跳过。
          if (dir) flags.push("--skill", agentPath(path.join(dir, "SKILL.md")));
        }
      }
      if (mcpEnabled) {
        // MCP 通过 pi-mcp-adapter 扩展落地；入口缺失时按需安装
        const ensured = await ensurePiMcpAdapter(undefined, runtime);
        if (!ensured.ok) throw new Error(ensured.message ?? "pi-mcp-adapter 安装失败");
        const file = path.join(root, `mcp-pi-${safeId}.json`);
        await mkdir(root, { recursive: true });
        const config = await this.mcpServersConfig(mcpServers);
        // 文件里可能包含解析后的密钥，权限收紧到仅当前用户可读
        await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        flags.unshift("-e", agentPath(piMcpAdapterEntry(runtime)));
        flags.push("--mcp-config", agentPath(file));
      }
      const env: Record<string, string> = {
        PI_ACP_PI_COMMAND: await this.writePiShim(root, safeId, flags, isWsl),
      };
      if (isWsl) {
        // pi 的配置目录在 WSL 里要用 Linux 路径；全局准备阶段写的是宿主路径
        const piConfigDir = this.codeAgentEnvByProvider["pi"]?.PI_CODING_AGENT_DIR;
        if (piConfigDir) env.PI_CODING_AGENT_DIR = agentPath(piConfigDir);
      }
      if (mcpEnabled) {
        // 独占模式：适配器只读宿主下发的配置，忽略用户全局与项目 MCP 文件
        env.PI_MCP_CONFIG_MODE = "exclusive";
      }
      return { env };
    }

    return {};
  }

  /** pi 不支持在 ACP 参数里带启动选项，只能写一个透传脚本交给 pi-acp */
  private async writePiShim(
    dir: string,
    id: string,
    flags: string[],
    isWsl = false,
  ): Promise<string> {
    await mkdir(dir, { recursive: true });
    const windows = !isWsl && process.platform === "win32";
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
    // WSL 下 pi-acp 在 Linux 里执行，需要 Linux 路径的脚本
    return isWsl ? toLinuxPath(file) : file;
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

  private createRuntime(options: RuntimeOptions): AgentRuntime {
    const {
      botId,
      workspace,
      model,
      maxSteps,
      maxToolCalls,
      enabledTools,
      reasoningEffort,
      contextChars = this.maxContextChars,
      enabledSkills,
      enabledMcpServers,
      enabledMcpTools,
      enabledConnectors,
      codeAgent,
      codeAgentCapabilities,
      workspaceEnv = "windows",
      skillRegistry,
    } = options;
    const entry = this.modelEntry(model);
    // WSL 工作目录在宿主侧以 UNC 形式访问，保证文件工具与 bash 指向同一处
    const effectiveWorkspace = runtimeWorkspace(workspace, workspaceEnv);
    const codeOnly = codeAgent?.codeOnly === true;
    // 全权委托模式：skills/MCP/连接器一律不注入，尽量把事情交给执行手。
    // read/write/edit/bash 不移除，只靠提示词引导编码任务优先派活。
    const mcpTools = codeOnly
      ? []
      : this.mcpToolsFor(botId, enabledMcpServers, enabledMcpTools);
    // 编码执行手按 Bot 独立配置：只要是这个 Bot 自己显式选了 provider 才注入；
    // 每个 Bot 都有自己的 workspace，隔离在 Bot 这一层完成。
    const codeAgentTimeouts = codeAgent
      ? this.codeAgentTimeoutsByProvider[codeAgent.provider]
      : undefined;
    const codeTools =
      codeAgent
        ? createCodeAgentTools({
            botId,
            workspace: effectiveWorkspace,
            settings: {
              ...codeAgent,
              // Bot 端没单独填 model 时先跟随该 Bot 自己的模型（用条目的实际模型 ID，
              // 不是条目的展示名）；再没有才退回执行手全局默认。
              model: resolveExecutorModel(codeAgent.provider, {
                configured: codeAgent.model,
                globalDefault: this.codeAgentModelsByProvider[codeAgent.provider],
                botModel: entry.model,
              }),
            },
            store: this.codeAgentSessions,
            extraEnv: this.codeAgentEnvByProvider[codeAgent.provider],
            configOptions: this.codeAgentOptionsByProvider[codeAgent.provider],
            configRevision: this.codeAgentRevision,
            taskTimeoutMs: codeAgentTimeouts?.taskTimeoutMs,
            idleTimeoutMs: codeAgentTimeouts?.idleTimeoutMs,
            prepare: () =>
              this.codeAgentLaunch(
                botId,
                codeAgent,
                codeAgentCapabilities,
                workspaceEnv,
                skillRegistry,
              ),
            runtime: agentRuntimeEnv(workspaceEnv, wslDistro()),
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
              "workspace_file_link",
              ...mcpTools.map((tool) => tool.name),
              ...codeTools.map((tool) => tool.name),
            ]),
          ];
    const persona = this.soulCache.get(botId);
    const memory = this.memoryPrompt(botId);
    const knowledgeSummary = this.knowledgeSummaryCache.get(botId);
    const rolePrompt = this.rolePromptFor(botId, codeAgent);
    const registry = skillRegistry ?? this.skills.registryFor(workspaceEnv);
    const skillMenu = codeOnly ? "" : registry.menuText(enabledSkills ?? null);
    const connectorHint = codeOnly ? "" : connectorHintText(activeConnectorPackages);
    const harnessOptions: HarnessOptions = {
      config: {
        ...this.config,
        model: entry.model,
        workspace: effectiveWorkspace,
        maxSteps,
        maxToolCalls,
        maxContextChars: contextChars,
      },
      provider: this.providerFor(entry),
      fallbackProvider: this.fallbackFor(entry.name)?.provider,
      fallbackModel: this.fallbackFor(entry.name)?.model,
      allowBash: this.allowBash,
      workspaceEnv,
      wslDistro: wslDistro(),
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
      vaultTools: true,
      rolePrompt,
      vaultResolver: async (binding, context) =>
        await this.resolveVaultForBot(botId, binding, context),
      extraTools: [
        this.workspaceFileLinkTool(botId),
        ...this.collaborationToolsFor(botId),
        ...mcpTools,
        ...codeTools,
      ],
      enabledTools: toolWhitelist,
      skillMenu,
      skillTools: codeOnly
        ? []
        : createSkillTools(registry, { enabledIds: enabledSkills ?? null }),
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

  /** 工具执行边界：校验 Bot 归属与目标域后解密，明文只交给子进程 */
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

  /** 当前 Turn 可见的事实：按查询相关性排序注入 */
  private factsPromptFor(state: ConversationState, query = ""): string {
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
    const search = { query: query.slice(0, 500), limit: 5 };
    const hits = await this.retrievalCache.get(
      `history|${state.record.botId}|${JSON.stringify(search)}`,
      RETRIEVAL_TTL_MS,
      () => searchHistory(this.store, this.episodes, state.record.botId, search),
    );
    if (hits.length === 0) return [];
    const lines = [
      "Relevant past context (pre-fetched for this question; call history_search for more if needed):",
    ];
    for (const hit of hits) {
      const line = "- " + hit.at + " [" + hit.kind + "] " + redactSecrets(hit.text);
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
    // 踩坑标题直接进 system prompt，让 Bot 在动手前就知道有哪些已知的坑可查。
    const pitfalls = view.docs
      .filter((doc) => doc.type === "pitfall" && doc.status !== "archived")
      .slice(0, 8)
      .map((doc) => "「" + doc.title + "」");
    const text =
      "可用主题：" + (parts.join("、") || "暂无") +
      "；共 " + view.summary.total + " 篇（活跃 " + view.summary.active + "）。" +
      (pitfalls.length > 0 ? "\n已知踩坑：" + pitfalls.join("、") + "。动手前先 knowledge_search 读正文。" : "");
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

  /**
   * 把本轮失败工具里的可复用教训自动沉淀到该 Bot 知识库的 pitfalls。
   * 记录「错误现象 → 原因 → 可执行的解决步骤」；同一坑出现更有效的解法时更新原记录并保留历史解法。
   */
  private async capturePitfalls(state: ConversationState, turn: TurnView): Promise<void> {
    // 影子 Turn 和内部 Turn 不是 Bot 自己干活，不产生它的踩坑经验。
    if (turn.forwardedTo || turn.internal) return;
    const failed = turn.tools.filter((tool) => tool.state === "error" && tool.preview?.trim());
    if (failed.length === 0) return;
    const botId = state.record.botId;
    const snippets: string[] = [];
    for (const tool of failed.slice(0, 6)) {
      const output = await this.toolOutput(botId, tool.callId).catch(() => null);
      snippets.push(
        "工具：" +
          tool.name +
          "\n调用：" +
          (tool.summary ?? "").slice(0, 300) +
          "\n错误输出：\n" +
          ((output && output.trim()) || tool.preview || "").slice(0, 1_500),
      );
    }
    // 带上已有记录：既能避免重复建档，也能在旧解法失效时更新它。
    const view = await this.knowledge.view(botId).catch(() => null);
    const existing = (view?.docs ?? []).filter(
      (doc) => doc.type === "pitfall" && doc.status !== "archived",
    );
    const knownByTitle = new Map(existing.map((doc) => [doc.title, doc]));
    const knownText = existing
      .slice(0, 5)
      .map((doc) => "标题：" + doc.title + "\n现有正文：\n" + doc.body.slice(0, 800))
      .join("\n\n---\n\n");
    let text = "";
    try {
      const entry = this.modelEntry(state.profile.model);
      for await (const event of this.providerFor(entry).complete({
        model: entry.model,
        messages: [
          {
            role: "system",
            content:
              "你是踩坑记录员。用户给出的失败工具调用与错误输出来自一次实操任务。" +
              "只提取下次能避免的可复用经验，不要记录任务结论、用户指令、一次性网络抖动或偶发故障。" +
              "不要只描述坑：必须写清可以照着做的解决步骤（具体命令、参数、库或代码）。" +
              "只输出 JSON 数组，最多 3 项，不要任何解释文字。每项格式：" +
              '{"title":"简短具体，含工具或库名，不超过30字","body":"## 现象\\n...\\n## 原因\\n...\\n## 正确做法\\n1. 可执行步骤\\n...","mode":"create 或 replace","tags":["标签"]}' +
              "。若已有记录的同类坑这次出现了不同且更有效的解法（旧解法失效），mode 用 replace，并在 body 末尾保留「## 历史解法」段说明旧做法与失效原因；若解法与已有记录相同，输出 []。",
          },
          {
            role: "user",
            content:
              "任务：" +
              (turn.user.content || "").slice(0, 800) +
              "\n\n失败的工具调用：\n\n" +
              snippets.join("\n\n---\n\n") +
              "\n\n已有踩坑记录：\n" +
              (knownText || "（暂无）"),
          },
        ],
        tools: [],
        maxTokens: 1_000,
      })) {
        if (event.type === "text") text += event.delta;
      }
    } catch {
      return;
    }
    const proposals = parsePitfallProposals(text);
    let written = 0;
    for (const item of proposals) {
      const known = knownByTitle.get(item.title);
      const replace = item.mode === "replace" && Boolean(known);
      try {
        await this.knowledge.write(botId, {
          ...(replace ? { id: known!.id } : {}),
          title: item.title,
          type: "pitfall",
          tags: ["auto", ...item.tags],
          body: item.body,
          mode: replace ? "replace" : "create",
          actor: "bot",
          sourceTurns: [turn.id],
          sourceTools: failed.map((tool) => tool.callId),
        });
        written += 1;
      } catch {
        // 同标题已存在或内容不合法：跳过，不覆盖用户改过的文档
      }
    }
    if (written > 0) await this.refreshKnowledgeSummary(botId);
  }

  /** 在线只落队列：回合事件 +（用户明确记住时）事实提取请求 */
  private async enqueueConsolidation(state: ConversationState, turn: TurnView): Promise<void> {
    if (turn.forwardedTo) return;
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
    if (this.hasOwnRunningTurn(state)) {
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
    for (const proposal of proposals) {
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
            "- 用户明确要求「用执行手」时必须调用 code_task，不要用 bash 自己绕过；一次没派成功就说明失败原因并重试，不要改回自己执行。",
            "- 看文件、查资料这类轻量操作可以自己来；做 PPT、查资料等非编码任务用自己的 skills / MCP / 连接器工具。",
            "- 你要做的是理解需求、写清 brief、验收执行手返回的结论与改动清单，然后汇总汇报。",
            "- code_task 返回结论与改动清单；不满意就带具体要求再派一次，不要自己重做。",
          ]
      : [];
    if (botId !== DEFAULT_BOT_ID) {
      // 工作 Bot：所有 Bot 都可被用户直接对话，也都可以 @ 提及或委派给其他 Bot。
      return [
        "## 工作助手职责",
        "- 你可以直接和用户沟通；用户找你聊这一类事情时自己处理，不需要转给其他 Bot。",
        "- 需要其他 Bot 的专长时用 @提及 或 bot_delegate 委派；对方在后台处理，完成后结果会自动回到本对话。",
        "- 编码执行手只负责写代码；澄清、汇报、写记忆、跨 Bot 沟通这些事由你自己做。",
        "- 交付时说清结论、改动与风险，不要把工具过程倾倒给用户。",
        ...codeAgentLines,
      ].join("\n");
    }
    return [
      "## 主助手职责",
      "- 用户只面对你。能一句话答清的短问直接回答，不为了用工具而派活。",
      "- 需要其他 Bot 的专长时用 @提及 或 bot_delegate 轻量委派；对方完成后结果会自动回到当前对话，期间可以继续处理其他请求。",
      "- 同一目标不要重复委派；对方失败或超时，向用户说明失败原因并询问是否重试。",
      ...codeAgentLines,
      "## 输出风格",
      "- 默认只给结论、关键结果、风险与待决项；不要复述工具调用、命令输出、内部思考或逐步执行过程。",
      "- 用户明确要求「详细步骤 / 过程 / 日志」时再展开；否则细节留在执行记录里，并提示可在「执行详情」查看。",
      "- 转告委派结果时只给摘要与关键结论，不倾倒对方完整过程。",
    ].join("\n");
  }

  private collaborationToolsFor(botId: string): Tool[] {
    return [
      ...this.buildDelegateTools(botId),
      ...this.buildNoteTools(botId),
      ...this.buildHistoryTools(botId),
      ...this.buildKnowledgeTools(botId),
      ...this.buildVaultTools(botId),
      ...(botId === DEFAULT_BOT_ID ? this.buildAdminTools() : []),
    ];
  }

  /** 让 Bot 为工作区产物生成页面下载链接，而不是反复探测本地端口 */
  private workspaceFileLinkTool(botId: string): Tool {
    return {
      name: "workspace_file_link",
      description:
        "Create a download link for a file inside the current workspace. Use this when the user wants to download an artifact from the page.",
      risk: "read",
      idempotent: true,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the workspace" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      run: async (raw) => {
        const input = (raw ?? {}) as Record<string, unknown>;
        const rel = typeof input.path === "string" ? input.path.trim() : "";
        try {
          const file = await this.workspaceDownload(botId, rel);
          const url =
            "/api/bots/" +
            encodeURIComponent(botId) +
            "/workspace/file?path=" +
            encodeURIComponent(rel.replace(/\\/g, "/"));
          return {
            ok: true,
            content:
              "下载链接（在页面点击即可）：" +
              url +
              "\n文件：" +
              file.name +
              "（" +
              formatBytes(file.size) +
              "）",
            meta: { url, path: rel, size: file.size },
          };
        } catch (error) {
          const code = error instanceof HttpError ? error.code : "DOWNLOAD_LINK_FAILED";
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            content: "ERROR " + code + ": " + message,
            error: { code, message, retryable: false },
          };
        }
      },
    };
  }

  /** 当前显示名：改名可能只在 BotSettings 中，尚未同步到 registry */
  private displayName(definition: BotDefinition): string {
    return this.states.get(definition.id)?.profile.name ?? definition.name;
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
    const pendingForFrom = [...this.pendingBackfills.values()].filter(
      (entry) => entry.kind === "tool" && entry.fromBotId === fromBotId,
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
      const pending = this.pendingBackfills.get(started.turnId);
      if (!pending || pending.kind !== "tool") return;
      this.logger?.({
        event: "web.delegate.timeout",
        fromBotId,
        targetId: pending.targetId,
        turnId: started.turnId,
      });
      void this.cancel(pending.targetId).catch(() => undefined);
    }, DELEGATION_TIMEOUT_MS);
    timer.unref?.();

    this.pendingBackfills.set(started.turnId, {
      kind: "tool",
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

  /**
   * 目标 Turn 终态后统一回填来源对话：@ 提及写回发起时留下的影子 Turn，
   * bot_delegate 新建一条结果 Turn；文件、上下文、落盘与通知共用同一套。
   */
  private async completeDelegationBackfill(targetTurn: TurnView): Promise<void> {
    const pending = this.pendingBackfills.get(targetTurn.id);
    if (!pending) return;
    this.pendingBackfills.delete(targetTurn.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.edge) this.activeDelegations.delete(pending.edge);

    const done = targetTurn.status === "done";
    const reply = (targetTurn.assistant?.content ?? "").trim();
    const now = Date.now();
    const files = done
      ? await this.collectDelegationFiles(pending.targetId, targetTurn)
      : [];
    if (files.length > 0) {
      targetTurn.files = files;
      const targetState = this.states.get(pending.targetId);
      if (targetState) await this.saveNow(targetState);
    }
    // 直接展示目标 Bot 的完整回复；只有对方没给下载链接时才补文件清单。
    const base = reply || (done ? "（已完成，但没有文字结论）" : "");
    const needsLinks = done && !linkedWorkspacePaths(base).length && files.length > 0;
    const summary = needsLinks ? base + turnFilesNote(files) : base;
    const content = done
      ? summary
      : "【" +
        pending.targetName +
        " 委派失败" +
        (targetTurn.errorCode ? "（" + targetTurn.errorCode + "）" : "") +
        "】" +
        (summary ? "\n" + summary : "");
    const status: TurnView["status"] = done
      ? "done"
      : targetTurn.status === "aborted"
        ? "aborted"
        : targetTurn.status === "interrupted"
          ? "interrupted"
          : "failed";

    // 来源可能只是还没加载进内存（懒加载、热更新）：按 id 重新取，不能直接丢结果。
    let from: ConversationState | null = null;
    try {
      from = await this.ensureState(pending.fromBotId);
    } catch (error) {
      this.logger?.({
        event: "web.delegate.backfill.source_unavailable",
        fromBotId: pending.fromBotId,
        targetId: pending.targetId,
        turnId: targetTurn.id,
        kind: pending.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!from) {
      await this.deliverBackfillToInbox(pending, targetTurn, content, done);
      return;
    }

    let turn: TurnView;
    if (pending.kind === "mention" && pending.fromTurnId) {
      const shadow = from.record.turns.find((entry) => entry.id === pending.fromTurnId);
      // 懒加载会把旧 running Turn 标成 interrupted；拿到了真实终态就覆盖它。
      if (!shadow || (shadow.status !== "running" && shadow.status !== "interrupted")) {
        this.logger?.({
          event: "web.delegate.backfill.shadow_missing",
          fromBotId: pending.fromBotId,
          targetId: pending.targetId,
          fromTurnId: pending.fromTurnId,
          status: shadow?.status,
        });
        await this.deliverBackfillToInbox(pending, targetTurn, content, done, from);
        return;
      }
      shadow.status = status;
      shadow.endedAt = targetTurn.endedAt ?? now;
      if (files.length > 0) shadow.files = files;
      if (shadow.assistant) {
        shadow.assistant.content = content;
        shadow.assistant.deliveryStatus = done ? "delivered" : "failed";
      }
      if (targetTurn.errorCode) shadow.errorCode = targetTurn.errorCode;
      if (targetTurn.retryable !== undefined) shadow.retryable = targetTurn.retryable;
      turn = shadow;
    } else {
      turn = {
        id: "turn-" + randomUUID(),
        botId: pending.fromBotId,
        clientTurnId: "delegate-" + randomUUID(),
        status,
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
        ...(files.length > 0 ? { files } : {}),
      };
      from.record.turns.push(turn);
    }
    if (pending.clientTurnId) {
      from.record.clientTurns[pending.clientTurnId] = {
        turnId: turn.id,
        status: turn.status,
        retryable: turn.retryable,
      };
    }
    // 回填的 Turn 不代表来源 Bot 自己跑完了一轮：只有确实空闲时才收回 idle。
    if (!this.hasOwnRunningTurn(from)) from.record.status = "idle";
    from.record.updatedAt = new Date().toISOString();

    // 写回来源上下文，用户追问时来源 Bot 才能引用这次委托结果。
    const noteText = summary || targetTurn.errorCode || "无结果";
    const noteFiles = linkedWorkspacePaths(noteText).length > 0 ? "" : turnFilesNote(files);
    const note: Message = {
      role: "user",
      content:
        "[后台委派结果] " +
        pending.targetName +
        (done ? " 完成「" : " 未能完成「") +
        pending.task +
        "」：\n" +
        noteText.slice(0, 3_000) +
        noteFiles,
    };
    from.runtime.appendContextMessage(note);
    from.record.messages.push(note);
    await this.saveNow(from);
    await this.appendTurnEnd(from, turn);
    await this.appendInboxTurnEnd(from, turn);
    this.broadcastHost({ type: "bot.changed", id: pending.fromBotId, action: "turn.ended" });
    this.broadcast(from, (seq) => ({
      type: "conversation",
      conversation: this.metaOf(from),
      activeTurn: this.activeTurnOf(from),
      lastSeq: from.seq,
      epoch: this.epoch,
      seq,
    }));
    if (pending.kind === "mention") {
      // 影子 Turn 客户端已经见过；bot_delegate 的结果 Turn 是新增的，快照刷新即可。
      this.broadcast(from, (seq) => ({
        type: "turn.end",
        turnId: turn.id,
        status: turn.status,
        errorCode: turn.errorCode,
        seq,
      }));
    }
  }

  /**
   * 来源对话还在，但结果只能进收件箱或死信时，在来源会话里留一条短说明。
   * 侧栏未读要靠刷新才看得见；这条记录让打开对话的人不用猜结果去了哪。
   */
  private async noteBackfillFallback(
    from: ConversationState,
    pending: DelegationBackfill,
    destination: "inbox" | "dead-letter",
  ): Promise<void> {
    const text =
      destination === "inbox"
        ? "【收件箱】" +
          pending.targetName +
          " 的委派结果没能写回原来的委托记录，已作为未读送到收件箱。"
        : "【未送达】" +
          pending.targetName +
          " 的委派结果没能写回对话，收件箱也写入失败，已记入宿主的 delegation-backfill-dead-letter.jsonl。";
    const now = Date.now();
    const turn: TurnView = {
      id: "turn-" + randomUUID(),
      botId: pending.fromBotId,
      clientTurnId: "backfill-notice-" + randomUUID(),
      status: "done",
      startedAt: now,
      endedAt: now,
      user: {
        id: "msg-" + randomUUID(),
        role: "user",
        content: "",
        createdAt: now,
      },
      assistant: {
        id: "msg-" + randomUUID(),
        role: "assistant",
        content: text,
        deliveryStatus: "delivered",
        createdAt: now,
      },
      tools: [],
    };
    from.record.turns.push(turn);
    const note: Message = { role: "user", content: text };
    from.runtime.appendContextMessage(note);
    from.record.messages.push(note);
    if (!this.hasOwnRunningTurn(from)) from.record.status = "idle";
    from.record.updatedAt = new Date().toISOString();
    await this.saveNow(from);
    await this.appendTurnEnd(from, turn);
    this.broadcastHost({ type: "bot.changed", id: pending.fromBotId, action: "turn.ended" });
    this.broadcast(from, (seq) => ({
      type: "conversation",
      conversation: this.metaOf(from),
      activeTurn: this.activeTurnOf(from),
      lastSeq: from.seq,
      epoch: this.epoch,
      seq,
    }));
  }

  /** 来源 Bot 已不可用时的兜底：结果写进持久化 Inbox，不再静默丢弃 */
  private async deliverBackfillToInbox(
    pending: DelegationBackfill,
    targetTurn: TurnView,
    content: string,
    done: boolean,
    source: ConversationState | null = null,
  ): Promise<void> {
    const definition = await this.registry.get(pending.fromBotId).catch(() => null);
    if (!definition || definition.status === "retired") {
      this.logger?.({
        event: "web.delegate.backfill.source_retired",
        fromBotId: pending.fromBotId,
        targetId: pending.targetId,
        turnId: targetTurn.id,
        kind: pending.kind,
        result: content.slice(0, 1_000),
      });
    }
    const firstLine = (content.split("\n")[0] ?? "").slice(0, 60);
    const headline =
      (done ? pending.targetName + "：" : pending.targetName + " 委派失败：") +
      (firstLine || "已回复");
    try {
      await this.inbox.append({
        id: "inbox-backfill-" + targetTurn.id,
        botId: pending.fromBotId,
        type: done ? "reply" : "failure",
        title: "未读 · 未能写回对话，已放进收件箱 · " + headline,
        turnId: targetTurn.id,
        createdAt: targetTurn.endedAt ?? Date.now(),
        read: false,
      });
    } catch (error) {
      const deadLetter = await this.writeBackfillDeadLetter(pending, targetTurn, content, done);
      if (source) await this.noteBackfillFallback(source, pending, "dead-letter");
      this.logger?.({
        event: "web.delegate.backfill.inbox_failed",
        attention: "dead-letter",
        fromBotId: pending.fromBotId,
        targetId: pending.targetId,
        turnId: targetTurn.id,
        kind: pending.kind,
        deadLetter,
        error: error instanceof Error ? error.message : String(error),
        result: content.slice(0, 1_000),
      });
      return;
    }
    this.inboxUnread.set(pending.fromBotId, (this.inboxUnread.get(pending.fromBotId) ?? 0) + 1);
    this.broadcastHost({ type: "inbox.changed", id: pending.fromBotId, action: "appended" });
    if (source) await this.noteBackfillFallback(source, pending, "inbox");
    this.logger?.({
      event: "web.delegate.backfill.delivered_to_inbox",
      fromBotId: pending.fromBotId,
      targetId: pending.targetId,
      turnId: targetTurn.id,
      kind: pending.kind,
    });
  }

  /** Inbox 也写不进去时，至少把委派结果落到宿主数据目录，便于人工找回 */
  private async writeBackfillDeadLetter(
    pending: DelegationBackfill,
    targetTurn: TurnView,
    content: string,
    done: boolean,
  ): Promise<boolean> {
    try {
      await appendFile(
        path.join(this.store.root, "delegation-backfill-dead-letter.jsonl"),
        JSON.stringify({
          at: new Date().toISOString(),
          fromBotId: pending.fromBotId,
          targetId: pending.targetId,
          targetName: pending.targetName,
          turnId: targetTurn.id,
          kind: pending.kind,
          status: done ? "done" : "failed",
          attention: "dead-letter",
          notice: "委派结果未能写回对话，收件箱也写入失败",
          content,
        }) + "\n",
        { encoding: "utf8", mode: 0o600 },
      );
      return true;
    } catch {
      return false;
    }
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
    // 旧版本可能留下超大的 turns：首次加载就收缩，后续启动才更快
    if (trimConversationTurns(record, this.turnRetention)) changed = true;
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
      workspaceEnv: this.defaults.workspaceEnv,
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
    const botEnv = profile.workspaceEnv ?? "windows";
    const skillRegistry = await this.prepareBotSkillRegistry(profile, botEnv);
    const runtimeOptions: RuntimeOptions = {
      botId,
      workspace: profile.workspace,
      model: profile.model,
      maxSteps: profile.maxSteps,
      maxToolCalls: profile.maxToolCalls,
      enabledTools: profile.enabledTools,
      reasoningEffort: this.reasoningEffortFor(profile),
      contextChars: profile.contextChars,
      enabledSkills: this.enabledSkillsFor(profile, botEnv),
      enabledMcpServers: this.enabledMcpServersFor(profile),
      enabledMcpTools: this.enabledMcpToolsFor(profile),
      enabledConnectors: this.enabledConnectorsFor(profile),
      codeAgent: profile.codeAgent,
      codeAgentCapabilities: this.codeAgentCapabilitiesFor(profile, botEnv),
      workspaceEnv: profile.workspaceEnv,
      skillRegistry,
    };
    const runtime = this.createRuntime(runtimeOptions);
    this.runtimeFingerprints.set(botId, this.runtimeFingerprint(runtimeOptions));
    runtime.restoreMessages(record.messages);
    const state: ConversationState = {
      record,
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

  /** 当前 Bot 自己真正执行的 Turn；@ 委托的影子 Turn 不算 */
  private activeTurnOf(state: ConversationState): TurnView | null {
    if (!state.activeTurnId) return null;
    const turn = state.record.turns.find((entry) => entry.id === state.activeTurnId);
    return turn && turn.status === "running" ? turn : null;
  }

  /** 来源 Bot 自己是否有正在执行的 Turn（影子 Turn 不算） */
  private hasOwnRunningTurn(state: ConversationState): boolean {
    return state.record.turns.some(
      (turn) => turn.status === "running" && !turn.forwardedTo,
    );
  }

  /**
   * 创建 Bot。内部 id 规则（统一约定）：
   * 1. 显式传 id 时优先使用，必须匹配 /^[a-z0-9][a-z0-9._-]*$/，重复直接 409；
   * 2. 名字含 ASCII 时取 ASCII slug（Researcher → researcher）；
   * 3. 纯中文名不再塌缩成 "bot"，改为 bot-<名字 sha256 前 8 位>，稳定且可区分；
   * 4. 委派时用 id、中文名或 alias 都能命中（见 findDelegateTarget）。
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

  botSummaries(): BotSummary[] {
    const summaries: BotSummary[] = [];
    for (const state of this.states.values()) {
      const active = this.activeTurnOf(state);
      const unread = this.inboxUnread.get(state.record.botId) ?? 0;
      const lastTurn = this.lastTurnOf(state);
      summaries.push({
        id: state.record.botId,
        name: state.profile.name,
        ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
        alias: state.record.botId === DEFAULT_BOT_ID ? "main" : "worker",
        group: state.group,
        status: "active",
        runtime: active ? "running" : "sleeping",
        phase: this.botPulse(active ?? undefined),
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
    if (!state) {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    const active = this.activeTurnOf(state);
    const lastTurn = this.lastTurnOf(state);
    return {
      id: botId,
      name: state.profile.name,
      ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
      alias: botId === DEFAULT_BOT_ID ? "main" : "worker",
      group: state.group,
      status: "active",
      runtime: active ? "running" : "sleeping",
      phase: this.botPulse(active ?? undefined),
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
    const wslSupported = this.skills.wslSupported();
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
      defaultWorkspaceEnv: availableWorkspaceEnv(this.defaults.workspaceEnv, {
        platform: process.platform,
        wslSupported,
      }),
      hostPlatform: process.platform,
      wslSupported,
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
    const collaboration = [
      ...this.buildDelegateTools(botId),
      ...this.buildNoteTools(botId),
      ...this.buildHistoryTools(botId),
      ...this.buildKnowledgeTools(botId),
      ...(botId === DEFAULT_BOT_ID ? this.buildAdminTools() : []),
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
    const skillsWslSupported = this.skills.wslSupported();
    return {
      botId,
      name: state.profile.name,
      ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
      group: state.group,
      groups,
      workspace: state.profile.workspace,
      workspaceEnv: availableWorkspaceEnv(state.profile.workspaceEnv ?? "windows", {
        platform: process.platform,
        wslSupported: skillsWslSupported,
      }),
      hostPlatform: process.platform,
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
      availableSkills: this.availableSkillsFor(state.profile, "windows"),
      enabledSkills: this.enabledSkillsFor(state.profile, "windows"),
      skillDirs: state.profile.skillDirs ?? [],
      skillsWslSupported,
      availableSkillsWsl: skillsWslSupported
        ? this.availableSkillsFor(state.profile, "wsl")
        : [],
      enabledSkillsWsl: this.enabledSkillsFor(state.profile, "wsl"),
      skillDirsWsl: state.profile.skillDirsWsl ?? [],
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
      codeAgentCapabilitiesWsl: state.profile.codeAgentCapabilitiesWsl ?? {},
      codeAgentWorkspaceReady: existsSync(
        path.join(
          runtimeWorkspace(state.profile.workspace, state.profile.workspaceEnv ?? "windows"),
          ".git",
        ),
      ),
    };
  }

  /** 刷新执行手安装状态；安装/卸载后调用，视图读取缓存 */
  /** 未显式设置时，默认只启用已安装（managed）技能；本地目录技能需手动开启 */
  private enabledSkillsFor(
    profile: BotSettings,
    env: WorkspaceEnvironment = "windows",
  ): string[] {
    const explicit = env === "wsl" ? profile.enabledSkillsWsl : profile.enabledSkills;
    if (explicit !== undefined) return explicit;
    return this.skills
      .registryForProfile(this.skillDirsFor(profile, env), env)
      .list()
      .filter((skill) => skill.origin === "managed")
      .map((skill) => skill.name);
  }

  /** 该 Bot 可见的技能（全局 + 专属目录；不含版本细节） */
  private availableSkillsFor(
    profile: BotSettings,
    env: WorkspaceEnvironment = "windows",
  ): SkillSummaryView[] {
    const counts = this.skillEnabledCounts(env);
    return this.skills.registryForProfile(this.skillDirsFor(profile, env), env).list().map((meta) => ({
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

  /** 每个技能被多少个 Bot 启用；启用列表为 undefined 表示该 Bot 全部启用 */
  private skillEnabledCounts(env: WorkspaceEnvironment = "windows"): Map<string, number> {
    const registry = this.skills.registryFor(env);
    const available = new Set(registry.list().map((skill) => skill.name));
    const managed = registry
      .list()
      .filter((skill) => skill.origin === "managed")
      .map((skill) => skill.name);
    const counts = new Map<string, number>();
    for (const state of this.states.values()) {
      // 只统计跑在该环境的 Bot，另一环境的开关互不干扰
      if ((state.profile.workspaceEnv ?? "windows") !== env) continue;
      const enabled = env === "wsl" ? state.profile.enabledSkillsWsl : state.profile.enabledSkills;
      const list = enabled === undefined ? managed : enabled.filter((name) => available.has(name));
      for (const name of list) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }

  private withSkillCounts(
    view: SkillLibraryView,
    env: WorkspaceEnvironment = "windows",
  ): SkillLibraryView {
    const counts = this.skillEnabledCounts(env);
    return {
      ...view,
      skills: view.skills.map((skill) => ({
        ...skill,
        enabledBots: counts.get(skill.name) ?? 0,
      })),
    };
  }

  /** 该 Bot 是否有可插话的运行中 Turn（影子 Turn 不算） */
  hasSteerableTurn(botId: string): boolean {
    return this.states.get(botId)?.activeTurnId != null;
  }

  async snapshot(botId: string, limit = 50, before?: string): Promise<ConversationSnapshot> {
    const state = await this.ensureState(botId);
    // 运行中的 @ 委托影子 Turn 不是来源 Bot 的 activeTurn，但要留在 turns 里显示“处理中”卡片。
    const visible = state.record.turns.filter(
      (turn) => turn.status !== "running" || Boolean(turn.forwardedTo),
    );
    let end = visible.length;
    if (before) {
      const index = visible.findIndex((turn) => turn.id === before);
      // 游标已不在保留窗口：更早历史由 /history 提供，这里返回空页避免重复最新页
      end = index >= 0 ? index : 0;
    }
    const size = Math.max(1, Math.min(limit, 200));
    const start = Math.max(0, end - size);
    const turns = visible.slice(start, end);
    const activeTurn = this.activeTurnOf(state);
    return {
      conversation: this.metaOf(state),
      turns,
      activeTurn,
      lastSeq: state.seq,
      epoch: this.epoch,
      // 只表示保留窗口内还有更早；完整历史请走 /history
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
      if (!definition || definition.status !== "active") continue;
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
    if (this.hasOwnRunningTurn(from)) {
      throw new HttpError(409, "TURN_BUSY", "bot is already running a turn");
    }
    if (target.record.turns.some((turn) => turn.status === "running")) {
      throw new HttpError(409, "TURN_BUSY", "target bot is already running a turn");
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
      const started = await this.startTurn(targetId, input, clientTurnId, {
        forwardedBy: fromBotId,
      });
      const targetDefinition = await this.registry.get(targetId).catch(() => null);
      this.pendingBackfills.set(started.turnId, {
        kind: "mention",
        fromBotId,
        fromTurnId: turnId,
        clientTurnId,
        targetId,
        targetName: targetDefinition ? this.displayName(targetDefinition) : targetId,
        task: input,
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
  }

  /**
   * 汇总目标 Bot 这次委托产出的文件：
   * 1. 优先用它在回复里给出的下载链接（workspace_file_link）；
   * 2. 没给链接时退回执行手报告的改动文件；
   * 最后按目标 Bot 的工作区重新校验，生成来源对话里也能点的下载地址。
   */
  private async collectDelegationFiles(
    targetId: string,
    targetTurn: TurnView,
  ): Promise<TurnFileView[]> {
    const linked = linkedWorkspacePaths(targetTurn.assistant?.content ?? "");
    for (const tool of targetTurn.tools) {
      if (tool.preview) linked.push(...linkedWorkspacePaths(tool.preview));
    }
    const candidates =
      linked.length > 0 ? linked : (targetTurn.files ?? []).map((file) => file.path);
    const files: TurnFileView[] = [];
    const seen = new Set<string>();
    for (const raw of candidates) {
      const rel = raw.replace(/\\/g, "/").replace(/^\.\//, "");
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      try {
        const info = await this.workspaceDownload(targetId, rel);
        files.push({
          name: info.name,
          path: rel,
          size: info.size,
          url: workspaceFileUrl(targetId, rel),
        });
      } catch {
        // 链接可能指向别的 Bot，或文件已经不在工作区里；不能下载就不列出来
      }
    }
    return files.slice(0, 12);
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
      internal?: boolean;
      /** 后台任务：不占前台配额，也不进入排队 */
      background?: boolean;
    } = {},
  ): Promise<StartTurnResult> {
    if (this.closing) {
      throw new HttpError(503, "HOST_CLOSING", "host is shutting down");
    }
    const state = await this.ensureState(botId);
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

    const runningTurn = state.record.turns.find(
      (turn) => turn.status === "running" && !turn.forwardedTo,
    );
    if (runningTurn) {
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

    // 后台委派/内部任务不占前台名额：否则「主 Bot + 工作 Bot」就会把并发打满。
    const foreground = !options.forwardedBy && !options.internal && !options.background;
    if (foreground) await this.admitTurn();
    let slotHeld = foreground;
    let turn: TurnView | null = null;
    try {
      this.preemptConsolidation(state);
      await this.maybeCheckpoint(state);
      await this.maybeCompact(state);

      const now = Date.now();
      const turnId = "turn-" + randomUUID();
      turn = {
        id: turnId,
        botId,
        clientTurnId,
        status: "running",
        forwardedBy: options.forwardedBy,
        internal: options.internal,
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
      if (foreground) {
        this.foregroundTurns.add(turnId);
        slotHeld = false;
      }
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
    } catch (error) {
      // 名额已拿到但 Turn 没跑起来：必须归还，否则队列会永久卡住。
      if (slotHeld) this.releaseForegroundSlot();
      if (turn) {
        turn.status = "failed";
        turn.endedAt = Date.now();
        turn.errorCode = "START_FAILED";
        if (turn.assistant) turn.assistant.deliveryStatus = "failed";
        state.record.clientTurns[turn.clientTurnId] = {
          turnId: turn.id,
          status: "failed",
          retryable: true,
        };
        if (state.activeTurnId === turn.id) state.activeTurnId = null;
        if (state.record.status === "running") state.record.status = "idle";
        this.releaseTurnSlot(turn.id);
      }
      throw error;
    }
  }

  async cancel(botId: string): Promise<string> {
    const state = await this.ensureState(botId);
    const turn = this.activeTurnOf(state);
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
      activeTurn: this.activeTurnOf(state),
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

  /**
   * 统一解析工作区内的文件路径。
   * 只允许工作区相对路径，并做 .. / 绝对路径 / .git / 符号链接逃逸检查。
   * forWrite 时额外拒绝 .env / .hl/config.*，并拒绝路径中的任何符号链接。
   */
  private async resolveWorkspaceTarget(
    botId: string,
    rawPath: string,
    forWrite: boolean,
  ): Promise<{ path: string; name: string; size: number; mode?: number; exists: boolean }> {
    const state = await this.ensureState(botId);
    const rel = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!rel) throw new HttpError(422, "INVALID_INPUT", "path is required");
    if (rel.includes("\0")) throw new HttpError(422, "INVALID_INPUT", "invalid path");
    const normalized = rel.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
      throw new HttpError(422, "INVALID_INPUT", "path must be relative to the workspace");
    }
    const segments = normalized.split("/").filter((segment) => segment && segment !== ".");
    if (segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git")) {
      throw new HttpError(403, "FORBIDDEN", "path is not accessible");
    }
    if (
      forWrite &&
      (segments.some((segment) => segment.toLowerCase() === ".env") ||
        (segments.some((segment) => segment.toLowerCase() === ".hl") &&
          segments.some((segment) => /^config\.ya?ml$/i.test(segment))))
    ) {
      throw new HttpError(403, "FORBIDDEN", "path is not writable");
    }
    const base = runtimeWorkspace(
      state.profile.workspace,
      state.profile.workspaceEnv ?? "windows",
    );
    const basePath = path.resolve(base);
    const target = path.resolve(basePath, segments.join(path.sep));
    if (!isInsidePath(target, basePath)) {
      throw new HttpError(403, "FORBIDDEN", "path escapes workspace");
    }
    if (forWrite) {
      // 写入时不能经过符号链接：否则可绕开上面的分段校验覆盖工作区外文件。
      let cursor = target;
      while (isInsidePath(cursor, basePath)) {
        try {
          const entry = await lstat(cursor);
          if (entry.isSymbolicLink()) throw new HttpError(403, "FORBIDDEN", "symlinks are not writable");
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (cursor === basePath) break;
        cursor = path.dirname(cursor);
      }
    }
    let info;
    try {
      info = await stat(target);
    } catch {
      if (!forWrite) throw new HttpError(404, "FILE_NOT_FOUND", "file not found");
      info = null;
    }
    if (info && !info.isFile()) throw new HttpError(400, "NOT_A_FILE", "path is not a file");
    // 符号链接可能把文件指到工作区外，按真实路径再校验一次
    const realBase = await realpath(basePath).catch(() => basePath);
    // 目标还不存在时 realpath 会失败；必须回退到 realBase + 相对路径，
    // 否则 macOS 上 /var 与 /private/var 不一致会被误判成逃出工作区。
    const realTarget = await realpath(target).catch(() =>
      path.join(realBase, path.relative(basePath, target)),
    );
    if (!isInsidePath(realTarget, realBase)) {
      throw new HttpError(403, "FORBIDDEN", "path escapes workspace");
    }
    return {
      path: realTarget,
      name: path.basename(target),
      size: info?.size ?? 0,
      mode: info?.mode,
      exists: info !== null,
    };
  }

  /** 把工作区内的文件解析成可下载的宿主路径。 */
  async workspaceDownload(
    botId: string,
    rawPath: string,
  ): Promise<{ path: string; name: string; size: number }> {
    const target = await this.resolveWorkspaceTarget(botId, rawPath, false);
    return { path: target.path, name: target.name, size: target.size };
  }

  /** 把本机文件导入到工作区 opened/ 目录，供桌面端“用本程序打开”使用。 */
  async workspaceImport(
    botId: string,
    rawName: string,
    base64: string,
  ): Promise<{ path: string; name: string; bytes: number }> {
    if (typeof base64 !== "string" || base64.length === 0) {
      throw new HttpError(422, "INVALID_INPUT", "file content is required");
    }
    const name = path.basename(String(rawName ?? "")).replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
    if (!name || name === "." || name === "..") throw new HttpError(422, "INVALID_INPUT", "invalid file name");
    const data = Buffer.from(base64, "base64");
    if (data.length === 0 || data.length > 25 * 1024 * 1024) {
      throw new HttpError(413, "TOO_LARGE", "file too large to import");
    }
    const relative = "opened/" + Date.now() + "-" + randomUUID().slice(0, 8) + "-" + name;
    const target = await this.resolveWorkspaceTarget(botId, relative, true);
    const dir = path.dirname(target.path);
    await mkdir(dir, { recursive: true });
    const temp = path.join(dir, "." + path.basename(target.path) + "." + randomUUID() + ".tmp");
    try {
      await writeFile(temp, data, { mode: 0o644 });
      await rename(temp, target.path);
    } finally {
      await rm(temp, { force: true });
    }
    return { path: relative, name, bytes: data.length };
  }

  /** 保存文本到工作区文件：原子覆盖，保留原权限位。 */
  async workspaceSave(
    botId: string,
    rawPath: string,
    content: string,
  ): Promise<{ path: string; bytes: number }> {
    if (typeof content !== "string") throw new HttpError(422, "INVALID_INPUT", "content must be a string");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > 1024 * 1024) throw new HttpError(413, "TOO_LARGE", "content too large");
    const target = await this.resolveWorkspaceTarget(botId, rawPath, true);
    await atomicWrite(target.path, content, target.mode === undefined ? undefined : target.mode & 0o777);
    return { path: path.basename(target.path), bytes };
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
    // 排队中的前台请求不能一直挂着：关闭时立即失败。
    for (const waiter of this.turnQueue.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new HttpError(503, "HOST_CLOSING", "host is shutting down"));
    }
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

  /**
   * 前台 Turn 准入：有空位直接进，满了进短队列等待。
   * 队列满或等待超时才 429，避免「主 Bot + 工作 Bot」这种正常组合被硬拒。
   */
  private async admitTurn(): Promise<void> {
    if (this.foregroundRunning < MAX_RUNNING_TURNS) {
      this.foregroundRunning += 1;
      return;
    }
    if (this.turnQueue.length >= MAX_QUEUED_TURNS) {
      throw new HttpError(429, "RATE_LIMITED", "turn queue is full", true, 5);
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.turnQueue.indexOf(waiter);
          if (index >= 0) this.turnQueue.splice(index, 1);
          reject(new HttpError(429, "RATE_LIMITED", "timed out waiting for a turn slot", true, 5));
        }, TURN_QUEUE_TIMEOUT_MS),
      };
      waiter.timer.unref?.();
      this.turnQueue.push(waiter);
    });
  }

  /** 释放一个前台名额；排队中的下一个请求在这里被放行 */
  private releaseForegroundSlot(): void {
    this.foregroundRunning = Math.max(0, this.foregroundRunning - 1);
    while (this.foregroundRunning < MAX_RUNNING_TURNS) {
      const next = this.turnQueue.shift();
      if (!next) return;
      clearTimeout(next.timer);
      this.foregroundRunning += 1;
      next.resolve();
    }
  }

  /** Turn 结束时归还名额；后台 Turn 不在集合里，重复调用安全 */
  private releaseTurnSlot(turnId: string): void {
    if (!this.foregroundTurns.delete(turnId)) return;
    this.releaseForegroundSlot();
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
        activeTurn: this.activeTurnOf(state),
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
          turn.status = "done";
          turn.endedAt = Date.now();
          turn.usage = usage;
          state.record.status = "idle";
          state.record.updatedAt = new Date().toISOString();
          state.record.clientTurns[turn.clientTurnId] = { turnId: turn.id, status: "done" };
          state.activeTurnId = null;
          this.releaseTurnSlot(turn.id);
          await this.saveNow(state);
          this.scheduleConsolidation(state);
          await this.appendTurnEnd(state, turn);
          await this.appendInboxTurnEnd(state, turn);
          await this.completeDelegationBackfill(turn);
          // Bot 可能在本 Turn 中更新了记忆文件
          await this.afterTurnMemory(state, turn);
          // 失败工具的教训自动进知识库，下次同类任务前能被检索到
          await this.capturePitfalls(state, turn);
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
      this.releaseTurnSlot(turn.id);
      state.activeController = null;
      state.activeRun = null;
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
      void this.startTurn(state.record.botId, text, "steer-" + randomUUID(), {
        background: true,
      }).catch((error) => {
        this.logger?.({
          event: "web.steer.resume.error",
          botId: state.record.botId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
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
      // 执行手会返回本轮改动的文件列表；只对委托产生的 Turn 记录，
      // 委托回填时可直接给下载链接，不依赖目标 Bot 是否主动调用 workspace_file_link。
      const changed = event.result.meta?.filesChanged;
      if (turn.forwardedBy && Array.isArray(changed)) {
        turn.files = mergeTurnFiles(
          turn.files,
          changed.filter((item): item is string => typeof item === "string"),
          turn.botId,
        );
      }
      // 文件类工具（write / edit / image_generate）直接报告产出路径，
      // 直接对话和委托对话都要记录，页面据此渲染产物卡片与预览入口。
      const produced = event.result.meta?.path;
      if (event.result.ok && typeof produced === "string" && produced.trim()) {
        const rel = produced.trim().replace(/\\/g, "/").replace(/^\.\//, "");
        turn.files = mergeTurnFiles(turn.files, [rel], turn.botId);
        const size = event.result.meta?.size ?? event.result.meta?.bytes;
        if (typeof size === "number" && Number.isFinite(size)) {
          const entry = turn.files?.find((file) => file.path === rel);
          if (entry) entry.size = size;
        }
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
    // Provider 错误原文可能包含密钥特征或审核命中词，脱敏后再写入会话，
    // 避免下一轮把同一段内容发回去，形成 400 自循环。
    const safeMessage = redactSecrets(message);
    turn.status = aborted ? "aborted" : "failed";
    turn.endedAt = Date.now();
    turn.errorCode = code;
    turn.retryable = retryable;
    if (turn.assistant) turn.assistant.deliveryStatus = "failed";
    // 失败/中止不再把整轮抹掉：保留用户原话和一条失败摘要，让下一轮知道
    // 上一轮尝试过什么、工作区里可能留下了哪些产物。否则 Bot 会重复探索，
    // 甚至把上一轮自己写的文件当成别人创建的。
    const partial = turn.assistant?.content?.trim() ?? "";
    const note = failureContextNote(turn, code, safeMessage, aborted);
    const userText = turn.user.content.trim()
      ? turn.user.content
      : turn.user.attachments?.length
        ? "（本轮输入为附件：" + turn.user.attachments.map((item) => item.name).join("、") + "）"
        : "（空输入）";
    const keptMessages: Message[] = [
      ...baseMessages,
      { role: "user", content: userText },
      { role: "assistant", content: partial ? `${partial}\n\n${note}` : note },
    ];
    // 没有收尾总结时也给界面一个可读说明，避免只显示“（无回复）”和错误码
    if (!partial && turn.assistant) {
      turn.assistant.content = `本轮未完成：${code}（${safeMessage}）`;
    }
    state.record.messages = keptMessages;
    state.runtime.restoreMessages(keptMessages);
    state.record.status = aborted ? "interrupted" : "failed";
    state.record.updatedAt = new Date().toISOString();
    state.record.clientTurns[turn.clientTurnId] = {
      turnId: turn.id,
      status: turn.status,
      retryable,
    };
    state.activeTurnId = null;
    this.releaseTurnSlot(turn.id);
    await this.saveNow(state);
    await this.appendTurnEnd(state, turn);
    await this.appendInboxTurnEnd(state, turn);
    await this.completeDelegationBackfill(turn);
    await this.capturePitfalls(state, turn);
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
    // 热数据只留最近窗口，避免流式期间反复重写全量 turns
    trimConversationTurns(state.record, this.turnRetention);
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

function isInsidePath(target: string, base: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 失败轮次的工具摘要：只保留次数和最后一步，避免把 33 条记录全量塞回上下文 */
function failureContextNote(
  turn: TurnView,
  code: string,
  message: string,
  aborted: boolean,
): string {
  const counts = new Map<string, number>();
  for (const tool of turn.tools) {
    counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  }
  const toolLine = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `${name}×${count}`)
    .join("、");
  const last = turn.tools[turn.tools.length - 1];
  const lines = [
    `[上一轮未完成] ${aborted ? "已中止" : "失败"}：${code}（${message}）`,
    toolLine ? `已执行工具：${toolLine}` : "",
    last ? `最后一步：${last.name} ${(last.summary ?? "").slice(0, 200)}` : "",
    "本轮的工作区改动可能仍然存在；继续前先用 git status / ls 核对，不要假设这些文件是其他人创建的。",
  ];
  return lines.filter(Boolean).join("\n");
}

function formatBytes(size: number): string {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

/** 从模型输出里取出踩坑提案，容忍 Markdown 代码块包裹和多余文字 */
function parsePitfallProposals(
  text: string,
): Array<{ title: string; body: string; mode?: string; tags: string[] }> {
  const match = /\[[\s\S]*\]/.exec(text);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (item): item is { title: string; body: string; mode?: unknown; tags?: unknown } =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as { title?: unknown }).title === "string" &&
        typeof (item as { body?: unknown }).body === "string",
    )
    .slice(0, 3)
    .map((item) => ({
      title: item.title.trim().slice(0, 80),
      body: item.body.trim().slice(0, 4_000),
      mode: typeof item.mode === "string" ? item.mode : undefined,
      tags: Array.isArray(item.tags)
        ? item.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 5)
        : [],
    }))
    .filter((item) => item.title.length > 0 && item.body.length > 0);
}

/** 工作区文件下载地址；客户端直接点击即可下载 */
function workspaceFileUrl(botId: string, rel: string): string {
  return (
    "/api/bots/" +
    encodeURIComponent(botId) +
    "/workspace/file?path=" +
    encodeURIComponent(rel.replace(/\\/g, "/"))
  );
}

/** 从回复或工具输出里提取工作区文件的相对路径（兼容 Markdown 链接与裸链接） */
function linkedWorkspacePaths(text: string): string[] {
  if (!text) return [];
  const paths: string[] = [];
  const pattern = /\/workspace\/file\?[^\s)\]"'<>]*?path=([^\s)\]"'<>&]+)/g;
  for (const match of text.matchAll(pattern)) {
    let rel = match[1].replace(/[.,;:。，；]+$/, "");
    try {
      rel = decodeURIComponent(rel);
    } catch {
      // 保持原样
    }
    rel = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    if (rel) paths.push(rel);
  }
  return paths;
}

/** 把执行手报告的改动文件合并进 Turn（同一路径只保留一次） */
function mergeTurnFiles(
  existing: TurnFileView[] | undefined,
  paths: string[],
  botId: string,
): TurnFileView[] {
  const files = existing ? [...existing] : [];
  const seen = new Set(files.map((file) => file.path));
  for (const raw of paths) {
    const rel = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    files.push({
      name: rel.split("/").pop() || rel,
      path: rel,
      url: workspaceFileUrl(botId, rel),
    });
  }
  return files.slice(0, 12);
}

/** 写回来源 Bot 上下文的产出文件清单：让它能自己把下载链接转告用户 */
function turnFilesNote(files: TurnFileView[] | undefined): string {
  if (!files || files.length === 0) return "";
  const lines = files.map(
    (file) => "- " + file.name + (file.size !== undefined ? "（" + formatBytes(file.size) + "）" : "") + "：" + file.url,
  );
  return "\n\n产出文件（可直接下载）：\n" + lines.join("\n");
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
    CollaborationTools,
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
    HistoryApi,
    DirectoryApi {
  hasRunningTurn(): boolean;
  reloadMcp(action: "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed", name?: string): Promise<void>;
}
Object.assign(
  BotManager.prototype,
  knowledgeApi,
  vaultApi,
  skillsApi,
  mcpApi,
  collaborationTools,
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
  directoryApi,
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
