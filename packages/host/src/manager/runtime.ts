import type { Provider, ReasoningEffort, UsageCall } from "@hl/ai";
import { providerSupportsVideo } from "@hl/contracts";
import type { AgentRuntime, Tool } from "@hl/agent-core";
import { NodeExecutorClient, NodeExecutorWorkspaceFs } from "../node-executor.ts";
import {
  buildSystemPrompt,
  COMPUTER_SUBAGENT_MAX_STEPS,
  createBrowserRuntime,
  createBrowserUiTools,
  createComputerTaskTool,
  createComputerTools,
  createWebSearchTool,
  createRemoteLinuxBackend,
  createLinuxLocalBackend,
  createMacLocalBackend,
  createHarness,
  promptFingerprint,
  remoteFsFromResolver,
  resolveComputerVisualMode,
  runtimeWorkspace,
  wslDistro,
  type AppConfig,
  type BrowserControl,
  type BrowserRuntime,
  type ComputerToolsOptions,
  type ConnectorExecutor,
  type ConnectorPackageDefinition,
  type HarnessOptions,
  type DeferredToolGroup,
  type DelegateProgressUpdate,
  type SkillRegistry,
  type SkillAuthor,
} from "@hl/harness";
import {
  createCodeAgentTools,
  agentRuntimeEnv,
  resolveExecutorModel,
  type CodeAgentSessionStore,
} from "@hl/code-agents";
import type {
  CodeAgentProvider,
  ComputerUseMode,
  ComputerUseSettingsView,
  HostEvent,
  RuntimeSettings,
  WorkspaceEnvironment,
} from "@hl/contracts";
import { COMPUTER_TASK_TOOL_NAME, DELEGATE_TASK_TOOL_NAME, PLAN_TOOL_NAME } from "@hl/contracts";
import { collectCapabilities, aggregateCapabilities } from "@hl/capabilities";
import type { ConversationState, RuntimeOptions } from "../manager.ts";
import { codeAgentEnvForBot, planToolOffload } from "@hl/domain-bots";
import type { ModelEntry } from "@hl/domain-bots";
import { GATEWAY_FRIENDS_TOOL, GATEWAY_SEND_DM_TOOL } from "./tools/gateway-tools.ts";
import { MCP_MANAGEMENT_TOOL_NAMES } from "./tools/mcp-tools.ts";
import type { StablePromptCache } from "@hl/domain-memory";
import { generateSystemPrompt, type LibrarySpec } from "@openuidev/lang-core";
import openuiChatSpec from "../openui-chat.spec.json" with { type: "json" };

/**
 * 聊天场景高频组件白名单。前端仍注册官方全量库，模型输出白名单外的合法组件照样能渲染；
 * 这里只决定「模型知道哪些组件」，避免把 84 个组件的完整签名塞进每轮 system prompt。
 * 完整库文档约 24k 字符，裁剪后约 14k，覆盖表格 / 看板 / KPI / 常用图表 / 交互。
 */
const OPENUI_CHAT_COMPONENTS = new Set([
  // 内容
  "Card", "CardHeader", "TextContent", "Text", "BoldText", "InlineHeader",
  "Callout", "TextCallout", "MarkDownRenderer", "Separator", "CodeBlock", "Image",
  // 表格
  "Table", "Col", "Tag",
  // 图表
  "BarChart", "LineChart", "AreaChart", "PieChart", "Series",
  // KPI / 卡片
  "OverviewCardBlock", "OverviewCardItem", "MetricIndicatorInline", "EntityList",
  // 按钮 / 交互
  "Buttons", "Button", "Icon",
  // 列表 / 追问
  "ListBlock", "ListItem", "FollowUpBlock", "FollowUpItem",
  // 布局
  "Tabs", "TabItem", "Accordion", "AccordionItem", "Steps", "StepsItem",
  "SectionBlock", "SectionItem",
]);

const openuiChatPromptSpec = {
  ...openuiChatSpec,
  components: Object.fromEntries(
    Object.entries(openuiChatSpec.components).filter(([name]) => OPENUI_CHAT_COMPONENTS.has(name)),
  ),
  componentGroups: openuiChatSpec.componentGroups
    .map((group) => ({ ...group, components: group.components.filter((name) => OPENUI_CHAT_COMPONENTS.has(name)) }))
    .filter((group) => group.components.length > 0),
} as LibrarySpec;

const OPENUI_PROMPT = generateSystemPrompt({
  library: openuiChatPromptSpec,
  promptOptions: {
    inlineMode: true,
    preamble:
      "普通回答用简洁 Markdown；用户要求可视化、看板、图表、可交互表格或组件式界面时，输出 ```openui 代码块，代码块外最多一句引导语。",
    examples: [
      [
        "root = Card([title, tbl])",
        'title = CardHeader("样本文件", "共 2 条")',
        'tbl = Table([Col("文件", files), Col("状态", statuses)])',
        'files = ["http-sample.pcap", "mpls-sample.pcap"]',
        'statuses = [Tag("完整", null, "sm", "success"), Tag("完整", null, "sm", "success")]',
      ].join("\n"),
      [
        "root = Card([title, kpis])",
        'title = CardHeader("本周概览")',
        "kpis = OverviewCardBlock([kpi1, kpi2])",
        'kpi1 = OverviewCardItem("users", Text("text", "新增用户"), MetricIndicatorInline("1,284", "本周累计"))',
        'kpi2 = OverviewCardItem("rate", Text("text", "转化率"), MetricIndicatorInline("18.6%", "较上周", {direction: "up", value: 0.3}))',
      ].join("\n"),
    ],
    additionalRules: [
      "简单表格/清单直接用 GFM Markdown 表格（前端自动渲染成 OpenUI Table）；同一份数据不要同时写 Markdown 表格和 OpenUI 代码块。",
      "只有 Markdown 做不到的卡片、图表、表单、标签、交互或数值右对齐才用 ```openui 代码块；代码块必须闭合，前后不要重复源码或解释语法。",
      "KPI/指标卡片固定用 root=Card，KPI 区用 OverviewCardBlock([OverviewCardItem(id, Text(\"text\", 标签), MetricIndicatorInline(数值, 说明))])；聊天库没有 Stack，禁止用 Stack 或把 Card 当 Stack 子节点，否则组件会被丢弃。",
    ],
  },
});

/** 创建和按需重建 runtime 时从 BotManager 读到的那一小部分。 */
export interface RuntimeCtx {
  allowBash: boolean;
  requireToolApproval: boolean;
  browserControl?: BrowserControl;
  browserRuntime?: BrowserRuntime;
  /** 桌面端键鼠注入入口（Electron 主进程代理） */
  computerInputControl?: import("@hl/harness").ComputerInputControl;
  /** 全局电脑操作设置；mode=disabled 时不注册 computer_* 工具 */
  computerSettings: ComputerUseSettingsView;
  /** Bot 归属用户是否允许桌面控制（Gateway desktopControlUserId 约束） */
  desktopControlAllowedForBot(botId: string): boolean;
  /** 已通过 /computer 批准电脑操作的 Bot 集合 */
  computerApprovals: Set<string>;
  /** 模型通过 computer_set_mode 修改模式并持久化 */
  computerSetMode(mode: ComputerUseMode): Promise<void>;
  config: AppConfig;
  maxContextChars: number;
  fallbackModel: string;
  /** 运行环境与后台任务设置；搜索端点等由设置页控制，旧环境变量仅作缺省兜底 */
  runtimeSettings: RuntimeSettings;
  /** 快模型条目的名字；空表示复用当前模型并关闭思考 */
  fastModel: string;
  /**
   * 执行模型（全局 fastModel 条目）：配置且条目存在时启用思考/执行分工。
   * 未配置或条目已被删除时返回 undefined，回退为单模型行为。
   */
  executionModelFor?(
    primaryName?: string,
    sessionKey?: string,
  ):
    | {
        entry: ModelEntry;
        provider: Provider;
        model: string;
        name: string;
        fallback?: { provider: Provider; model: string; name: string };
        authFallbackProvider?: Provider;
      }
    | undefined;
  /** 快模型 provider/model；视觉定位要求快模型支持图片，否则回退主模型 */
  fastVisionFor(
    primaryName?: string,
    sessionKey?: string,
  ): { provider: Provider; model: string; name: string };
  codeAgentRevision: number;
  metaHarness: ReturnType<typeof createHarness>;
  states: Map<string, ConversationState>;
  providerCache: Map<string, Provider>;
  runtimeFingerprints: Map<string, string>;
  runtimeToolChars: WeakMap<AgentRuntime, number>;
  runtimePromptMeta: WeakMap<AgentRuntime, { system: string; tools: string; systemChars: number }>;
  soulCache: Map<string, string>;
  knowledgeSummaryCache: Map<string, string>;
  codeAgentSessions: CodeAgentSessionStore;
  codeAgentEnvByProvider: Record<string, Record<string, string>>;
  /** 执行手配置里真正填了 key 的 provider；没填的才用 Bot 模型条目的 key */
  codeAgentOwnKeyProviders: Set<CodeAgentProvider>;
  codeAgentOptionsByProvider: Record<string, Record<string, string>>;
  codeAgentModelsByProvider: Record<string, string>;
  codeAgentTimeoutsByProvider: Record<string, { taskTimeoutMs?: number; idleTimeoutMs?: number } | undefined>;
  skills: {
    registryForProfile(dirs: string[], env: WorkspaceEnvironment, connectionId?: string): SkillRegistry;
    registryFor(env: WorkspaceEnvironment, connectionId?: string): SkillRegistry;
  };
  connectors: { call: ConnectorExecutor };
  promptCache: StablePromptCache;
  logger?: (event: Record<string, unknown>) => void;
  modelEntry(name: string): ModelEntry;
  reasoningEffortFor(settings: ConversationState["profile"]): ReasoningEffort | undefined;
  enabledSkillsFor(profile: ConversationState["profile"], env?: WorkspaceEnvironment, botId?: string): string[];
  /** 自建技能写入能力；只有 Bot 自己能改自己的技能 */
  skillAuthorFor(botId: string): SkillAuthor;
  codeAgentCapabilitiesFor(profile: ConversationState["profile"], env: WorkspaceEnvironment): RuntimeOptions["codeAgentCapabilities"];
  remoteRegistry(): import("@hl/domain-bots").RemoteRegistry;
  /** 节点 Bot 子进程执行器配置；null 表示本机执行（阶段 2b） */
  nodeExecutorFor?(botId: string): Promise<import("../node-executor.ts").NodeExecutorOptions | null>;
  /** 同步查询节点 Bot 的远端工作区；null 表示本机执行 */
  nodeWorkspace?(botId: string): string | null;
  skillDirsFor(profile: ConversationState["profile"], env: WorkspaceEnvironment): string[];
  enabledMcpServersFor(profile: ConversationState["profile"]): string[];
  enabledMcpToolsFor(profile: ConversationState["profile"]): string[];
  enabledConnectorsFor(profile: ConversationState["profile"]): string[];
  buildMetaHarness(): ReturnType<typeof createHarness>;
  prepareBotSkillRegistry(profile: ConversationState["profile"], env: WorkspaceEnvironment): Promise<SkillRegistry>;
  refreshRuntimeContext(state: ConversationState, query?: string, extraSections?: string[]): void;
  /** 当前工作区 AGENTS.md/CLAUDE.md（若已加载） */
  workspaceInstructionsFor(
    workspace: string,
    env: WorkspaceEnvironment,
  ): { path: string; content: string } | undefined;
  replaceRuntime(state: ConversationState, options?: RuntimeOptions): void;
  fallbackFor(
    primaryName?: string,
    sessionKey?: string,
  ): { provider: Provider; model: string; name: string } | undefined;
  /** 同一模型 + vault 备用 key 的 provider；401 时由 runtime 切换 */
  authFallbackFor(entry: ModelEntry, sessionKey?: string): Provider | undefined;
  providerFor(entry: ModelEntry, sessionKey?: string): Provider;
  imageConfigFor(entry: ModelEntry): HarnessOptions["imageGenerate"];
  transcribeAudioFile?(audioPath: string, signal?: AbortSignal): Promise<string>;
  memoryPrompt(botId: string): { content: string; path: string };
  rolePromptFor(
    botId: string,
    codeAgent?: RuntimeOptions["codeAgent"],
    enabledTools?: string[],
  ): string;
  /** 动作门禁（L0–L3 / 待确认动作）；返回 null 放行，返回 ToolResult 拦截。 */
  toolGateForBot?(botId: string): (request: {
    tool: Tool;
    input: unknown;
    ctx: import("@hl/agent-core").ToolContext;
  }) => Promise<import("@hl/agent-core").ToolResult | null>;
  mcpToolsFor(botId: string, servers?: string[], tools?: string[]): Tool[];
  /** 该 Bot 可见的插件工具（P2） */
  pluginToolsFor(botId: string): Tool[];
  /** 该 Bot 可见的插件提示词片段（P2） */
  pluginPromptFor(botId: string): string;
  codeAgentLaunch(
    botId: string,
    settings: NonNullable<RuntimeOptions["codeAgent"]>,
    capabilities: RuntimeOptions["codeAgentCapabilities"],
    workspaceEnv: WorkspaceEnvironment,
    skillRegistry?: SkillRegistry,
    connectionId?: string,
  ): Promise<{ args?: string[]; env?: Record<string, string> }>;
  drainSteer(botId: string): string[];
  workspaceFileLinkTool(botId: string): Tool;
  collaborationToolsFor(botId: string): Tool[];
  isPrimaryBot(botId: string): boolean;
  mcpConfigAllowedForBot(botId: string): boolean;
  buildContextTool(botId: string): Tool;
  /** 任务模型上下文折叠工具（只修改投影，原文保留在事件日志/对象存储） */
  buildContextFoldTool?(botId: string): Tool;
  /** 解析只读上下文引用（obj:<hash> / ctx:<eventId>） */
  resolveContextRef?(botId: string, ref: string): Promise<string | null>;
  /** 每步请求前刷新上下文投影（事件日志同步 + fold 立即生效） */
  refreshRuntimeContextProjection?(
    botId: string,
    messages: readonly import("@hl/ai").Message[],
    meta?: { step: number },
  ): Promise<
    | readonly import("@hl/ai").Message[]
    | { messages?: readonly import("@hl/ai").Message[] | null; hint?: string }
    | null
  >;
  /** 工具入口归档到会话工具输出档案；返回 object ref（截断之前调用） */
  archiveToolOutputFor?(
    botId: string,
    event: {
      callId: string;
      name: string;
      arguments: string;
      content: string;
      ok: boolean;
      errorCode?: string;
    },
  ): Promise<string | undefined>;
  connectorPackageDefinitions(): ConnectorPackageDefinition[];
  resolveVaultForBot(
    botId: string,
    binding: { ref: string; env?: string; header?: string },
    context: { purpose: "bash" | "http" | "browser" | "browserUrl" | "mcp"; target: string },
  ): Promise<{ ok: true; value: string } | { ok: false; code: string; message: string }>;
  requestToolApproval(botId: string, name: string, risk: string, input: unknown): Promise<boolean>;
  /** 子代理实时步骤进度：更新当前回合工具卡片的 steps 并广播给前端 */
  publishToolProgress?(botId: string, update: DelegateProgressUpdate): void;
  /** 后台子任务完成通知：把结果写回 Bot 对话（空闲时唤醒） */
  deliverSubagentResult?(
    botId: string,
    result: import("@hl/harness").DelegateBackgroundResult,
  ): void | Promise<void>;
  /** 后台子任务用量记账（主回合可能已结束，不能只依赖当前回合的 external usage 收集器） */
  recordSubagentUsage?(botId: string, call: import("@hl/ai").UsageCall): void;
  /** 后台命令任务完成通知：把结果写回 Bot 对话（空闲时唤醒） */
  deliverBackgroundJobResult?(
    botId: string,
    info: import("@hl/harness").JobFinishedInfo,
  ): void | Promise<void>;
  /** 子代理写出的脚本候选：宿主累计并沉淀为可复用 helper 资产 */
  recordWorkerHelperAsset?(
    botId: string,
    asset: import("@hl/harness").DelegateHelperAsset,
  ): void | Promise<void>;
  /** 后台子代理启动/结束记录（宿主持久化，用于重启后补偿提示） */
  recordBackgroundWorkerStart?(
    botId: string,
    record: import("@hl/harness").DelegateBackgroundRecord,
  ): void | Promise<void>;
  recordBackgroundWorkerEnd?(
    botId: string,
    end: import("@hl/harness").DelegateBackgroundEnd,
  ): void | Promise<void>;
  /** 注册当前 runtime 的后台子任务取消入口（按 Bot） */
  registerDelegateCancel?(botId: string, cancel: (workerId: string) => boolean): void;
  /** 群聊等活跃回合可临时接管本 Bot 的工具审批路由 */
  toolApprovalHandlerFor?(botId: string): ((tool: string, risk: string, input: unknown) => Promise<boolean>) | undefined;
  /** 群聊回合只注入只读知识类协作工具，不含委派/自动化/管理/私有状态写入 */
  roomCollaborationToolsFor?(botId: string): Tool[];
  broadcastHost(event: HostEvent): void;
}


export function runtimeOptionsFor(ctx: RuntimeCtx, state: ConversationState): RuntimeOptions {
    const env = state.profile.workspaceEnv ?? "windows";
    return {
      botId: state.record.botId,
      workspace: state.profile.workspace,
      model: state.profile.model,
      ...(state.profile.computerModel ? { computerModel: state.profile.computerModel } : {}),
      maxSteps: state.profile.maxSteps,
      maxToolCalls: state.profile.maxToolCalls,
      enabledTools: state.profile.enabledTools,
      reasoningEffort: ctx.reasoningEffortFor(state.profile),
      adaptiveReasoning: state.profile.reasoningEffort === "adaptive",
      contextChars: state.profile.contextChars,
      enabledSkills: ctx.enabledSkillsFor(state.profile, env, state.record.botId),
      enabledMcpServers: ctx.enabledMcpServersFor(state.profile),
      enabledMcpTools: ctx.enabledMcpToolsFor(state.profile),
      enabledConnectors: ctx.enabledConnectorsFor(state.profile),
      codeAgent: state.profile.codeAgent,
      codeAgentCapabilities: ctx.codeAgentCapabilitiesFor(state.profile, env),
      workspaceEnv: env,
      workspaceConnectionId: state.profile.workspaceConnectionId,
      skillRegistry: ctx.skills.registryForProfile(
        ctx.skillDirsFor(state.profile, env),
        env,
        env === "remote" ? state.profile.workspaceConnectionId : undefined,
      ),
    };
  }

  /** 指纹只覆盖会影响 runtime 的输入；技能库等全局内容变化时由强制重建处理 */
export function runtimeFingerprint(ctx: RuntimeCtx, options: RuntimeOptions): string {
    const entry = ctx.modelEntry(options.model);
    return JSON.stringify({
      ...options,
      skillRegistry: undefined,
      // 节点工作区变化（部署/撤回/改工作区）必须重建 runtime，切换执行器后端
      nodeWorkspace: ctx.nodeWorkspace?.(options.botId) ?? null,
      modelEntry: {
        name: entry.name,
        provider: entry.provider,
        model: entry.model,
        baseUrl: entry.baseUrl,
        hasApiKey: Boolean(entry.apiKey),
        // 备用 key 引用变化要触发重建，否则新引用不会生效
        fallbackApiKeyRef: entry.fallbackApiKeyRef,
        // 图片/视频输入开关会改变 provider 行为，必须参与指纹，否则设置里打开后不会重建
        supportsImages: entry.supportsImages,
        supportsVideo: entry.supportsVideo,
        videoTransport: entry.videoTransport,
        videoMaxBytes: entry.videoMaxBytes,
        // 附加请求头改变 provider 行为（如 x-opencode-session），同样要重建
        headers: entry.headers,
      },
      ...(options.computerModel && options.computerModel.trim()
        ? {
            computerModelEntry: (() => {
              const computerEntry =
                options.computerModel !== options.model
                  ? ctx.modelEntry(options.computerModel)
                  : entry;
              return {
                name: computerEntry.name,
                provider: computerEntry.provider,
                model: computerEntry.model,
                baseUrl: computerEntry.baseUrl,
                hasApiKey: Boolean(computerEntry.apiKey),
                supportsImages: computerEntry.supportsImages,
              };
            })(),
          }
        : {}),
      fallbackModel: ctx.fallbackModel,
      fastModel: ctx.fastModel,
      // 执行模型条目内容变化（换模型/换地址/换 key/能力开关）必须重建主从分工的 runtime
      executionModel: (() => {
        const execution = ctx.executionModelFor?.(options.model, options.botId);
        if (!execution) return null;
        const ex = execution.entry;
        return {
          name: ex.name,
          provider: ex.provider,
          model: ex.model,
          baseUrl: ex.baseUrl,
          hasApiKey: Boolean(ex.apiKey),
          fallbackApiKeyRef: ex.fallbackApiKeyRef,
          supportsImages: ex.supportsImages,
          supportsVideo: ex.supportsVideo,
          videoTransport: ex.videoTransport,
          videoMaxBytes: ex.videoMaxBytes,
          headers: ex.headers,
        };
      })(),
      // 电脑操作的开关与分档决定工具注册与提示词走向，变更时需要重建运行时
      computer: ctx.computerSettings,
      // 这些内容不在 RuntimeOptions 里，但会进入 system prompt；纳入指纹避免设置变更时漏重建。
      contextIdentity: {
        soul: promptFingerprint(ctx.soulCache.get(options.botId) ?? ""),
        memory: promptFingerprint(ctx.memoryPrompt(options.botId).content),
        knowledge: promptFingerprint(ctx.knowledgeSummaryCache.get(options.botId) ?? ""),
        rolePrompt: promptFingerprint(
          ctx.rolePromptFor(options.botId, options.codeAgent, options.enabledTools),
        ),
      },
      ...(options.codeAgent
        ? {
            codeAgentRevision: ctx.codeAgentRevision,
            codeAgentModels: ctx.codeAgentModelsByProvider,
            codeAgentOwnKey: ctx.codeAgentOwnKeyProviders.has(options.codeAgent.provider),
            codeAgentTimeouts: ctx.codeAgentTimeoutsByProvider[options.codeAgent.provider] ?? {},
          }
        : {}),
    });
  }

/**
 * 本 Bot 自己正在执行的 Turn。@ 委托写在来源会话上的影子 Turn（forwardedTo）不算。
 * 与 BotManager.hasOwnRunningTurn 同一规则。
 */
export function hasOwnRunningTurn(state: ConversationState): boolean {
  return state.record.turns.some((turn) => turn.status === "running" && !turn.forwardedTo);
}

/** 本 Bot 自己的 Turn 尚未结束时，replaceRuntime 先把目标输入放在这里，避免换掉正在跑的实例。 */
const pendingRuntimeRebuilds = new WeakMap<ConversationState, RuntimeOptions>();

function installRuntime(ctx: RuntimeCtx, state: ConversationState, options: RuntimeOptions): void {
  const messages = state.record.messages;
  // 重建 runtime 往往伴随模型/工具/schema 变化：旧前缀缓存不再保证可用，允许下次软压缩。
  state.contextCacheWarm = false;
  state.contextCacheModel = undefined;
  state.runtime = createRuntime(ctx, options);
  ctx.runtimeFingerprints.set(state.record.botId, runtimeFingerprint(ctx, options));
  state.runtime.restoreMessages(messages);
  ctx.refreshRuntimeContext(state);
}

/**
 * 重建单个 Bot 的 runtime，并记录这次使用的输入指纹。
 * 本 Bot 自己的 Turn 进行中时不换实例：runTurn 还绑在旧 runtime 上，
 * 本轮消息只存在那里，record.messages 要等 Turn 结束才写回。
 * 立刻换成从 record.messages 恢复的新实例，结束时再 snapshot 就会丢掉这一轮。
 * 多次重建只保留最后一次输入，等 Turn 结束后由 flushPendingRuntime 应用。
 */
export function replaceRuntime(ctx: RuntimeCtx, state: ConversationState, options = runtimeOptionsFor(ctx, state)): void {
  if (hasOwnRunningTurn(state)) {
    pendingRuntimeRebuilds.set(state, options);
    return;
  }
  pendingRuntimeRebuilds.delete(state);
  installRuntime(ctx, state, options);
}

/**
 * 自己的 Turn 已经结束后，用实际跑完的那份 runtime 的消息重建。
 * 调用时 state.runtime 必须仍是跑完这一轮的实例。
 * 若自己的 Turn 还在（例如又开了一轮），继续挂起。
 */
export function flushPendingRuntime(ctx: RuntimeCtx, state: ConversationState): void {
  const pending = pendingRuntimeRebuilds.get(state);
  if (!pending || hasOwnRunningTurn(state)) return;
  state.record.messages = state.runtime.snapshotMessages();
  installRuntime(ctx, state, pending);
  pendingRuntimeRebuilds.delete(state);
}

  /** 全局内容（MCP/连接器/技能库等）变化后重建所有 Bot 的 runtime */
export function rebuildAllRuntimes(ctx: RuntimeCtx): void {
    ctx.providerCache.clear();
    ctx.metaHarness = ctx.buildMetaHarness();
    for (const state of ctx.states.values()) {
      ctx.replaceRuntime(state);
    }
  }

  /**
   * 只重建指定 Bot 的 runtime。
   * 重建前按 Bot 自己的环境预热技能注册表，避免 WSL 专属目录在 createRuntime 里同步扫描。
   */
export async function rebuildRuntimesFor(ctx: RuntimeCtx, botIds: Iterable<string>): Promise<void> {
    const ids = [...new Set(botIds)];
    if (ids.length === 0) return;
    ctx.providerCache.clear();
    ctx.metaHarness = ctx.buildMetaHarness();
    for (const botId of ids) {
      const state = ctx.states.get(botId);
      if (!state) continue;
      const env = state.profile.workspaceEnv ?? "windows";
      // 先刷新注册表，再计算 enabledSkills；否则 undefined 的 Bot 会拿到旧的默认技能列表。
      const skillRegistry = await ctx.prepareBotSkillRegistry(state.profile, env);
      const options = runtimeOptionsFor(ctx, state);
      options.skillRegistry = skillRegistry;
      ctx.replaceRuntime(state, options);
    }
  }

  /** 技能库变化后，找出启用了该技能的 Bot；name 省略表示该环境所有可见技能的 Bot */
export function botsAffectedBySkill(ctx: RuntimeCtx, name?: string, env?: WorkspaceEnvironment): string[] {
    const ids: string[] = [];
    for (const state of ctx.states.values()) {
      const stateEnv = state.profile.workspaceEnv ?? "windows";
      if (env && stateEnv !== env) continue;
      const explicit = stateEnv === "wsl" ? state.profile.enabledSkillsWsl : state.profile.enabledSkills;
      if (name) {
        const authoredBy = ctx.skills
          .registryFor(
            stateEnv,
            stateEnv === "remote" ? state.profile.workspaceConnectionId : undefined,
          )
          .list()
          .find((skill) => skill.name === name)?.authoredBy;
        // 自建技能默认只重建作者；其他 Bot 只有在显式启用时才需要重建。
        if (authoredBy && authoredBy !== state.record.botId && !explicit?.includes(name)) continue;
        if (explicit === undefined || explicit.includes(name) || authoredBy === state.record.botId) {
          ids.push(state.record.botId);
        }
      } else if (ctx.enabledSkillsFor(state.profile, stateEnv, state.record.botId).length > 0) {
        ids.push(state.record.botId);
      }
    }
    return ids;
  }

  /** MCP server 变化后，找出启用了该 server 的 Bot；name 省略表示所有启用 MCP 的 Bot */
export function botsAffectedByMcp(ctx: RuntimeCtx, name?: string): string[] {
    const ids: string[] = [];
    for (const state of ctx.states.values()) {
      const explicit = state.profile.enabledMcpServers;
      if (name) {
        if (explicit === undefined || explicit.includes(name)) ids.push(state.record.botId);
      } else if (ctx.enabledMcpServersFor(state.profile).length > 0) {
        ids.push(state.record.botId);
      }
    }
    return ids;
  }

  /** 连接器变化后，找出启用了该连接器的 Bot；id 省略表示所有启用连接器的 Bot */
export function botsAffectedByConnector(ctx: RuntimeCtx, id?: string): string[] {
    const ids: string[] = [];
    for (const state of ctx.states.values()) {
      const explicit = state.profile.enabledConnectors;
      if (id) {
        if (explicit === undefined || explicit.includes(id)) ids.push(state.record.botId);
      } else if (ctx.enabledConnectorsFor(state.profile).length > 0) {
        ids.push(state.record.botId);
      }
    }
    return ids;
  }

  /** 设置变更后只重建输入真正变化的 Bot，避免「改一处、整表重建」 */
export function rebuildChangedRuntimes(ctx: RuntimeCtx): void {
    ctx.providerCache.clear();
    ctx.metaHarness = ctx.buildMetaHarness();
    for (const state of ctx.states.values()) {
      const options = runtimeOptionsFor(ctx, state);
      if (ctx.runtimeFingerprints.get(state.record.botId) === runtimeFingerprint(ctx, options)) {
        continue;
      }
      ctx.replaceRuntime(state, options);
    }
  }

export function createRuntime(ctx: RuntimeCtx, options: RuntimeOptions): AgentRuntime {
    const {
      botId,
      workspace,
      model,
      maxSteps,
      maxToolCalls,
      enabledTools,
      reasoningEffort,
      adaptiveReasoning,
      contextChars = ctx.maxContextChars,
      enabledSkills,
      enabledMcpServers,
      enabledMcpTools,
      enabledConnectors,
      codeAgent,
      codeAgentCapabilities,
      workspaceEnv = "windows",
      workspaceConnectionId,
      skillRegistry,
      roomMode = false,
    } = options;
    const entry = ctx.modelEntry(model);
    // 执行模型：全局 fastModel 条目配置且存在时启用思考/执行分工；缺失则保持单模型行为。
    const execution = ctx.executionModelFor?.(model, botId);
    const splitEnabled = Boolean(execution);
    // 主 runtime 在 harness 创建后才拿到实例；子代理/快模型的用量回调经它并入当前轮。
    let mainRuntime: AgentRuntime | undefined;
    const reportExternalUsage = (call: UsageCall): void => {
      mainRuntime?.recordExternalUsage(call);
    };
    // 电脑操作子代理可单独指定模型（computerModel）：默认沿用主模型；配置了就解析该条目，
    // 让子代理用更擅长多步 GUI 操作的模型，而主对话仍保持用户选的模型。
    const computerEntry =
      options.computerModel && options.computerModel.trim() && options.computerModel !== model
        ? ctx.modelEntry(options.computerModel)
        : entry;
    // WSL 工作目录在宿主侧以 UNC 形式访问，保证文件工具与 bash 指向同一处。
    // remote 环境保留远端绝对路径（文件工具改走 SFTP）。
    // 阶段 2b：部署到节点的 Bot，AgentRuntime 留在控制面，工具/FS 路由到节点子进程执行器。
    // 同步判定避免把 createRuntime 改异步；节点地址经 nodeExecutorFor 在工具运行时按需解析。
    const nodeWorkspace = ctx.nodeWorkspace?.(botId) ?? null;
    const isNodeBot = Boolean(nodeWorkspace && ctx.nodeExecutorFor);
    const actualEnv: WorkspaceEnvironment = isNodeBot ? "remote" : workspaceEnv;
    const actualWorkspace = isNodeBot ? nodeWorkspace! : workspace;
    const nodeClient = isNodeBot
      ? async () => {
          const options = await ctx.nodeExecutorFor!(botId);
          if (!options) throw new Error("node executor unavailable for " + botId);
          return new NodeExecutorClient(options);
        }
      : null;
    const effectiveWorkspace = runtimeWorkspace(actualWorkspace, actualEnv);
    // 远端连接的按需解析器：凭证只在首次使用时从 vault 解析，明文不进 runtime 快照。
    const resolveRemote =
      actualEnv === "remote" && workspaceConnectionId
        ? () => ctx.remoteRegistry().resolve(workspaceConnectionId)
        : undefined;
    // 节点执行器：bash 命令经节点 /exec 执行；文件工具经 NodeExecutorWorkspaceFs。
    const execRemote = nodeClient && isNodeBot
      ? async (command: string, execOpts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }) => {
          const client = await nodeClient();
          const result = await client.exec(command, execOpts.cwd ?? actualWorkspace, execOpts.timeoutMs ?? 30_000, execOpts.env);
          return {
            code: result.code, stdout: result.stdout, stderr: result.stderr,
            timedOut: Boolean(result.timedOut), signal: result.timedOut ? "TIMEOUT" : undefined,
          };
        }
      : undefined;
    const nodeFs = nodeClient && isNodeBot
      ? new NodeExecutorWorkspaceFs(nodeClient, actualWorkspace)
      : undefined;
    // 远端工作区的 Bot 操作远端 Linux 桌面（经同一 SSH 连接执行 helper）；
    // 本地工作区的 Bot 继续使用本机 Windows 后端。配置异常时返回明确错误，不要误操作宿主桌面。
    const computerBackend =
      actualEnv === "remote"
        ? createRemoteLinuxBackend({
            resolve: resolveRemote ?? (async () => undefined),
            connectionId: workspaceConnectionId ?? "remote",
          })
        : process.platform === "darwin"
          ? createMacLocalBackend({ inputInjector: ctx.computerInputControl?.invoke.bind(ctx.computerInputControl) })
          : process.platform === "linux"
            ? createLinuxLocalBackend()
            : undefined;
    const codeOnly = codeAgent?.codeOnly === true;
    // 全权委托模式：skills/MCP/连接器一律不注入，尽量把事情交给执行手。
    // read/write/edit/bash 不移除，只靠提示词引导编码任务优先派活。
    const mcpTools = codeOnly
      ? []
      : ctx.mcpToolsFor(botId, enabledMcpServers, enabledMcpTools);
    // 编码执行手按 Bot 独立配置：只要是这个 Bot 自己显式选了 provider 才注入；
    // 每个 Bot 都有自己的 workspace，隔离在 Bot 这一层完成。
    const codeAgentTimeouts = codeAgent
      ? ctx.codeAgentTimeoutsByProvider[codeAgent.provider]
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
                globalDefault: ctx.codeAgentModelsByProvider[codeAgent.provider],
                botModel: entry.model,
              }),
            },
            store: ctx.codeAgentSessions,
            extraEnv: codeAgentEnvForBot(
              codeAgent.provider,
              entry,
              ctx.codeAgentEnvByProvider[codeAgent.provider],
              ctx.codeAgentOwnKeyProviders.has(codeAgent.provider),
            ),
            configOptions: ctx.codeAgentOptionsByProvider[codeAgent.provider],
            configRevision: ctx.codeAgentRevision,
            taskTimeoutMs: codeAgentTimeouts?.taskTimeoutMs,
            idleTimeoutMs: codeAgentTimeouts?.idleTimeoutMs,
            prepare: () =>
              ctx.codeAgentLaunch(
                botId,
                codeAgent,
                codeAgentCapabilities,
                workspaceEnv,
                skillRegistry,
                workspaceConnectionId,
              ),
            runtime: agentRuntimeEnv(workspaceEnv, wslDistro()),
            ...(resolveRemote
              ? {
                  resolveRuntime: async () => {
                    const remote = await resolveRemote();
                    return remote ? agentRuntimeEnv("remote", "", remote) : undefined;
                  },
                }
              : {}),
            onEvent: (event) =>
              ctx.broadcastHost({
                type: "code_agent.update",
                botId,
                taskId: String(event.taskId ?? ""),
                update: (event.update ?? {}) as Record<string, unknown>,
              }),
          })
        : [];
    // 优先使用注入的 BrowserRuntime；仅桌面壳时从 browserControl 适配出一个 runtime。
    const browserRuntime =
      ctx.browserRuntime ??
      (ctx.browserControl ? createBrowserRuntime(ctx.browserControl) : undefined);
    const desktopAllowed = ctx.desktopControlAllowedForBot(botId);
    const browserTools = browserRuntime && desktopAllowed
      ? createBrowserUiTools(browserRuntime, {
          resolveVault: (binding, context) => ctx.resolveVaultForBot(botId, binding, context),
        })
      : [];
    // 电脑操作默认禁用：只有全局模式不是 disabled 时才向主模型提供 computer_task 委派工具。
    // 真正的 computer_* 工具只在子代理内部注册；主 runtime 里的 computer_* 全部隐藏，
    // 仅用于用户直接在对话里输入桌面行命令时本地执行。
    // 是否对某个 Bot 生效仍受每 Bot 的 enabledTools 白名单约束（Bot 设置里可单独勾选）。
    const computerSettings = ctx.computerSettings;
    const computerEnabled = desktopAllowed && computerSettings.mode !== "disabled";
    const computerOptions: ComputerToolsOptions | undefined = computerEnabled
      ? {
          botId,
          getConfig: () => ctx.computerSettings,
          isApproved: () => ctx.computerApprovals.has(botId),
          setMode: (mode) => ctx.computerSetMode(mode),
          ...(computerBackend ? { backend: computerBackend } : {}),
          screenshotInWorkspace: workspaceEnv !== "remote",
          // 快模型视觉定位：远端桌面截图在远端落盘，暂不注入；本机 Windows/macOS/Linux 可用
          ...(workspaceEnv !== "remote"
            ? { fastVision: { ...ctx.fastVisionFor(model, botId), onUsage: reportExternalUsage } }
            : {}),
        }
      : undefined;
    const computerTools = computerOptions ? createComputerTools(computerOptions) : [];
    // 历史 Bot 保存的显式白名单里可能是旧的 computer_* 工具名，任一命中即视为开启电脑操作
    const computerTaskAllowed =
      computerEnabled &&
      (enabledTools === undefined ||
        enabledTools.includes(COMPUTER_TASK_TOOL_NAME) ||
        enabledTools.some((name) => name.startsWith("computer_")));
    const connectorPackages = ctx.connectorPackageDefinitions();
    // 插件工具与提示词（v1 工具级插件）：与 MCP/连接器一样按 Bot 开关过滤。
    const pluginTools = codeOnly ? [] : ctx.pluginToolsFor(botId);
    const pluginPrompt = codeOnly ? "" : ctx.pluginPromptFor(botId);
    // enabledTools 只约束内置/协作工具；MCP/执行手/browser 的显式关闭通过各自清单验证，
    // 但不再无条件绕过白名单追加（否则用户在设置里关掉 browser/code 系工具无效）；
    // MCP 沿用独立开关语义（历史 Bot 的 enabledTools 白名单不含 mcp.* 时不挡住 MCP）。
    // 群聊回合：使用独立会话与受限工具集，只保留只读知识类协作工具。
    const collaborationTools = roomMode
      ? (ctx.roomCollaborationToolsFor?.(botId) ?? [])
      : ctx.collaborationToolsFor(botId);
    const toolWhitelist =
      enabledTools === undefined
        ? undefined
        : [
            ...new Set([
              ...enabledTools,
              "workspace_file_link",
              "context_fold",
              // 视频理解/重新附加属于只读基础能力，避免历史 enabledTools 白名单把它静默挡掉
              "video_probe",
              "video_frames",
              "video_open",
              "video_transcribe",
              // 后台命令任务与 bash 同属执行基础设施，避免历史 enabledTools 白名单把它静默挡掉
              "job_start",
              "job_status",
              "job_output",
              "job_wait",
              "job_stop",
              "job_list",
              // 思考/执行分工时委派工具常驻，避免历史 enabledTools 白名单把它挡掉
              ...(splitEnabled ? [DELEGATE_TASK_TOOL_NAME] : []),
              // 计划工具是复杂任务的执行基础设施，与 workspace_file_link 一样常驻，
              // 避免历史 Bot 保存的显式白名单把它静默挡掉（设置页可开关其余工具）。
              PLAN_TOOL_NAME,
              // 事项/待跟进是个人助理的基础协作设施，与历史 enabledTools 白名单兼容，常驻启用。
              "matter_create",
              "matter_list",
              "matter_get",
              "matter_update",
              "matter_comment",
              "matter_ask",
              "profile_read",
              "profile_propose",
              "profile_update",
              // 主 Bot 的 Gateway 社交工具常驻，避免历史白名单把新工具静默挡掉
              ...(ctx.isPrimaryBot(botId) ? [GATEWAY_FRIENDS_TOOL, GATEWAY_SEND_DM_TOOL] : []),
              ...(ctx.mcpConfigAllowedForBot(botId) ? [...MCP_MANAGEMENT_TOOL_NAMES] : []),
              ...(computerTaskAllowed ? [COMPUTER_TASK_TOOL_NAME] : []),
              ...(computerTaskAllowed ? computerTools.map((tool) => tool.name) : []),
              ...mcpTools.map((tool) => tool.name),
            ]),
          ];
    const persona = ctx.soulCache.get(botId);
    const memory = ctx.memoryPrompt(botId);
    const rolePrompt = ctx.rolePromptFor(botId, codeAgent, enabledTools);
    // OpenUI 规范不再无条件占用 system prompt：作为延迟提示词组按需加载。
    const uiPrompt = undefined;
    const registry =
      skillRegistry ??
      ctx.skills.registryFor(
        workspaceEnv,
        workspaceEnv === "remote" ? workspaceConnectionId : undefined,
      );
    // options 里没给显式列表时，按作者过滤自建技能，避免其他 Bot 继承别人的人格化流程。
    const effectiveSkills =
      enabledSkills ??
      registry
        .list()
        .filter((skill) => !skill.authoredBy || skill.authoredBy === botId)
        .map((skill) => skill.name);
    // 三套能力 + 插件统一收集为贡献，再按注册通道聚合。
    // 提示词仍按原通道分发（skillMenu 独立段；connectorHint 含插件提示），
    // 保证 system prompt 结构与缓存键行为不变。
    const contributions = collectCapabilities({
      botId,
      codeOnly,
      mcpTools,
      skillRegistry: registry,
      effectiveSkills,
      skillAuthor: ctx.skillAuthorFor(botId),
      connectorPackages,
      connectorCall: async (input) => await ctx.connectors.call(input),
      enabledConnectors,
      pluginTools,
      pluginPrompt,
    });
    const aggregated = aggregateCapabilities(contributions);
    const skillMenu = contributions.find((c) => c.id === "skills")?.promptSection ?? "";
    const connectorHint = contributions.find((c) => c.id === "connectors")?.promptSection ?? "";
    const pluginPromptFromCaps = contributions.find((c) => c.id === "plugin")?.promptSection ?? "";
    // 视觉输入按模型能力选择：优先连续视频流，模型不支持时回退离散截图 + 行式流式动作。
    // 当前项目没有供应商提供实时视频 token 流，统一走 frames；未来接入 Realtime 供应商后改这里。
    const computerVisualMode = resolveComputerVisualMode({
      providerId: computerEntry.provider,
      model: computerEntry.model,
      supportsImages: [
        "deepseek",
        "openai",
        "opencode-go",
        "claude",
        "google",
        "qwen",
        "kimi",
        "mimo",
      ].includes(computerEntry.provider),
      videoStream: false,
    });
    const primaryProvider = ctx.providerFor(entry, botId);
    const computerProvider =
      computerEntry === entry ? primaryProvider : ctx.providerFor(computerEntry, botId);
    const fallback = ctx.fallbackFor(entry.name, botId);
    const authFallbackProvider = ctx.authFallbackFor(entry, botId);
    const computerUserInterrupt = computerBackend
      ? async () =>
          computerBackend.userInterrupt
            ? await computerBackend.userInterrupt()
            : await computerBackend.isStopped()
      : undefined;
    // 电脑操作子代理：主 Bot 只拿到一个 computer_task 工具；每次调用在隔离 runtime 里
    // 自行使用 computer_* 工具，只返回最终文本结果与精简步骤，中间交互不进入 Bot 历史。
    const computerTaskTool =
      computerTaskAllowed && computerOptions
        ? createComputerTaskTool({
            computer: computerOptions,
            provider: computerProvider,
            model: computerEntry.model,
            modelName: computerEntry.name,
            fallbackProvider: fallback?.provider,
            fallbackModel: fallback?.model,
            ...(fallback ? { fallbackModelName: fallback.name } : {}),
            onUsage: reportExternalUsage,
            authFallbackProvider,
            workspace: effectiveWorkspace,
            // 子代理独立完成桌面任务：步数/工具调用至少给到常用下限，配置更高时沿用 Bot 配置
            // 主 Bot 的步数上限可能很大（999），不能原样给子代理：无进展时靠上限兜底
            maxSteps: Math.min(Math.max(maxSteps ?? 0, 12), COMPUTER_SUBAGENT_MAX_STEPS),
            maxToolCalls: Math.max(maxToolCalls ?? 0, 24),
            maxContextChars: contextChars,
            temperature: ctx.config.temperature,
            maxTokens: Math.max(ctx.config.maxOutputTokens ?? 0, 4096),
            // 电脑操作子代理必须关闭思考：公司 DeepSeek 网关默认开启 reasoning，
            // 面对截图时 reasoning_content 会吃掉全部 token 预算，content（可执行的动作行）
            // 为空，子代理就卡在"只思考不动作"的转圈里。实测传 reasoningEffort=off
            // （DeepSeekProvider 发 thinking:{type:"disabled"}）后 content 立即正常输出。
            reasoningEffort: "off",
            logger: ctx.logger ? (event) => ctx.logger?.({ ...event, botId }) : undefined,
            visualMode: computerVisualMode,
            target: workspaceEnv === "remote" ? "remote-linux" : "local",
            userInterrupt: computerUserInterrupt,
            // 子代理没有检索能力时只能靠截图现场摸索；把主 Bot 的只读知识检索与联网搜索带进去，
            // 遇到不认识的应用可以让它自己查用法（受主 Bot 工具白名单约束）。
            researchTools: [
              ...collaborationTools.filter(
                (tool) =>
                  ["knowledge_search", "knowledge_read", "knowledge_list"].includes(tool.name) &&
                  (toolWhitelist === undefined || toolWhitelist.includes(tool.name)),
              ),
              ...(toolWhitelist === undefined || toolWhitelist.includes("web_search")
                ? [
                    createWebSearchTool({
                      baseUrl: ctx.runtimeSettings.searchBaseUrl || undefined,
                      allowPrivateNetwork: ctx.runtimeSettings.searchAllowPrivate,
                    }),
                  ]
                : []),
            ],
          })
        : undefined;
    const imageGenerate = ctx.imageConfigFor(entry);
    const workspaceInstructions = ctx.workspaceInstructionsFor(effectiveWorkspace, actualEnv);
    const modelLabel = `${entry.provider} ${entry.model}`.toLowerCase();
    const modelProfile = modelLabel.includes("claude")
      ? "claude"
      : modelLabel.includes("deepseek")
        ? "deepseek"
        : modelLabel.includes("gpt") || /\bo[13]\b/.test(modelLabel)
          ? "openai"
          : modelLabel.includes("gemini")
            ? "gemini"
            : modelLabel.includes("qwen") || modelLabel.includes("kimi")
              ? "qwen-kimi"
              : "default";
    const deferredToolGroups: DeferredToolGroup[] = [];
    // 延迟工具组同样受每 Bot 的 enabledTools 白名单约束：关掉的工具不能继续在
    // system prompt 里宣传对应的工具组（否则模型会尝试 tool_load 一个空组）。
    const allowedTool = (name: string): boolean =>
      toolWhitelist === undefined || toolWhitelist.includes(name);
    const allowedNames = (tools: Tool[]): string[] =>
      tools.filter((tool) => allowedTool(tool.name)).map((tool) => tool.name);
    if (!codeOnly) {
      const browserNames = allowedNames(browserTools);
      if (browserNames.length > 0) {
        deferredToolGroups.push({
          id: "browser",
          description: "浏览器标签页、打开网页、截图、点击/输入、浏览器脚本（需要网页操作时加载）",
          tools: browserNames,
          keywords: ["浏览器", "网页", "打开页面", "标签页", "browser", "screenshot", "url", "网站"],
        });
      }
      const pluginNames = allowedNames(pluginTools);
      if (pluginNames.length > 0) {
        deferredToolGroups.push({
          id: "plugins",
          description: "插件提供的工具（需要时加载）",
          tools: pluginNames,
        });
      }
      if (imageGenerate && allowedTool("image_generate")) {
        deferredToolGroups.push({
          id: "image",
          description: "生成图片（image_generate）",
          tools: ["image_generate"],
          keywords: ["生成图片", "画图", "配图", "插图", "画一张", "image_generate"],
        });
      }
      // 视频工具 schema 较大且低频：默认延迟加载，输入命中视频关键词或显式 tool_load 后再出现。
      const videoNames = ["video_probe", "video_frames", "video_open", "video_transcribe"].filter(
        (name) => allowedTool(name),
      );
      if (videoNames.length > 0) {
        deferredToolGroups.push({
          id: "video",
          description: "视频探测/抽帧/转码/音频转写（需要处理本地视频或视频附件时加载）",
          tools: videoNames,
          keywords: ["视频", "video", "录屏", "抽帧", "视频帧", "mp4"],
        });
      }
      deferredToolGroups.push({
        id: "openui",
        description: "图表/看板/卡片/可交互组件化回复的 OpenUI 规范（普通回答不需要）",
        keywords: ["可视化", "看板", "图表", "卡片", "组件", "可交互", "openui", "dashboard", "chart"],
        prompt: OPENUI_PROMPT,
      });
    }
    if (computerTaskTool && allowedTool(computerTaskTool.name)) {
      deferredToolGroups.push({
        id: "computer",
        description: "桌面电脑操作（computer_task 委派给子代理）",
        tools: [computerTaskTool.name],
        keywords: ["桌面", "屏幕", "鼠标", "键盘", "窗口", "点击", "截图", "打开应用", "电脑操作", "computer", "desktop", "excel", "word"],
      });
    }
    const codeNames = allowedNames(codeTools);
    if (codeNames.length > 0) {
      deferredToolGroups.push({
        id: "code",
        description: "编码执行手（code_task / code_status）",
        tools: codeNames,
        keywords: ["代码", "编码", "重构", "实现", "修复", "bug", "测试", "构建", "编译", "code_task"],
      });
    }
    const harnessOptions: HarnessOptions = {
      config: {
        ...ctx.config,
        model: entry.model,
        workspace: effectiveWorkspace,
        maxSteps,
        maxToolCalls,
        maxContextChars: contextChars,
      },
      provider: primaryProvider,
      modelName: entry.name,
      fallbackProvider: fallback?.provider,
      fallbackModel: fallback?.model,
      ...(fallback ? { fallbackModelName: fallback.name } : {}),
      authFallbackProvider,
      ...(splitEnabled && execution
        ? {
            // 自适应分工：主模型保留自己的工具，简单任务直接做；复杂任务才 delegate_task 委派给执行子代理。
            delegate: {
              execution: {
                provider: execution.provider,
                model: execution.model,
                modelName: execution.name,
                ...(execution.fallback
                  ? {
                      fallbackProvider: execution.fallback.provider,
                      fallbackModel: execution.fallback.model,
                      fallbackModelName: execution.fallback.name,
                    }
                  : {}),
                ...(execution.authFallbackProvider
                  ? { authFallbackProvider: execution.authFallbackProvider }
                  : {}),
              },
              strong: {
                provider: primaryProvider,
                model: entry.model,
                modelName: entry.name,
                ...(fallback
                  ? {
                      fallbackProvider: fallback.provider,
                      fallbackModel: fallback.model,
                      fallbackModelName: fallback.name,
                    }
                  : {}),
                ...(authFallbackProvider ? { authFallbackProvider } : {}),
              },
              onUsage: reportExternalUsage,
              ...(ctx.deliverSubagentResult
                ? {
                    onBackgroundResult: (result: import("@hl/harness").DelegateBackgroundResult) => {
                      void ctx.deliverSubagentResult?.(botId, result);
                    },
                  }
                : {}),
              ...(ctx.recordSubagentUsage
                ? {
                    onBackgroundUsage: (call: import("@hl/ai").UsageCall) => {
                      ctx.recordSubagentUsage?.(botId, call);
                    },
                  }
                : {}),
              ...(ctx.publishToolProgress
                ? {
                    onProgress: (update: DelegateProgressUpdate) => {
                      ctx.publishToolProgress?.(botId, update);
                    },
                  }
                : {}),
              ...(ctx.recordWorkerHelperAsset
                ? {
                    onHelperAsset: (asset) => {
                      void ctx.recordWorkerHelperAsset?.(botId, asset);
                    },
                  }
                : {}),
              ...(ctx.recordBackgroundWorkerStart
                ? {
                    onBackgroundStart: (record) => {
                      void ctx.recordBackgroundWorkerStart?.(botId, record);
                    },
                  }
                : {}),
              ...(ctx.recordBackgroundWorkerEnd
                ? {
                    onBackgroundEnd: (end) => {
                      void ctx.recordBackgroundWorkerEnd?.(botId, end);
                    },
                  }
                : {}),
              maxContextChars: contextChars,
            },
          }
        : {}),
      allowBash: ctx.allowBash,
      workspaceEnv: actualEnv,
      wslDistro: wslDistro(),
      ...(ctx.deliverBackgroundJobResult
        ? {
            onJobFinished: (info: import("@hl/harness").JobFinishedInfo) => {
              void ctx.deliverBackgroundJobResult?.(botId, info);
            },
          }
        : {}),
      ...(nodeFs && execRemote
        ? {
            workspaceFs: nodeFs,
            resolveRemote,
            execRemote,
          }
        : resolveRemote
          ? {
              workspaceFs: remoteFsFromResolver(resolveRemote),
              resolveRemote,
            }
          : {}),
      webSearchBaseUrl: ctx.runtimeSettings.searchBaseUrl || undefined,
      webSearchAllowPrivate: ctx.runtimeSettings.searchAllowPrivate,
      imageGenerate,
      video: {
        nativeInput:
          entry.supportsVideo ?? providerSupportsVideo(entry.provider, entry.model),
        ...(ctx.runtimeSettings.ffmpegPath ? { ffmpegPath: ctx.runtimeSettings.ffmpegPath } : {}),
        ...(ctx.runtimeSettings.ffprobePath ? { ffprobePath: ctx.runtimeSettings.ffprobePath } : {}),
        ...((entry.supportsVideo ?? providerSupportsVideo(entry.provider, entry.model))
          ? { maxBytes: entry.videoMaxBytes ?? 20 * 1024 * 1024 }
          : entry.videoMaxBytes !== undefined
            ? { maxBytes: entry.videoMaxBytes }
            : {}),
        ...(ctx.transcribeAudioFile
          ? { transcribe: (audioPath: string, signal?: AbortSignal) => ctx.transcribeAudioFile!(audioPath, signal) }
          : {}),
      },
      // 群聊回合有独立的房间审批作用域，必须继续走 requestToolApproval 的阻塞审批；
      // 私聊在存在 toolGate 时改为持久化 ActionRequest，不再注入旧的 approveTool。
      ...(ctx.requireToolApproval && (roomMode || !ctx.toolGateForBot)
        ? {
            approveTool: (request: {
              tool: { name: string; risk: string };
              input: unknown;
            }) =>
              ctx.requestToolApproval(botId, request.tool.name, request.tool.risk, request.input),
          }
        : {}),
      logger: ctx.logger
        ? (event) => ctx.logger?.({ ...event, botId })
        : undefined,
      persona,
      // 记忆/知识库摘要属于每轮可变上下文，由 refreshRuntimeContext 注入当前 user 消息，
      // 不进入 system prompt，避免学习写回后 system 前缀变化导致整段缓存失效。
      memory: { content: "", path: memory.path },
      knowledgeSummary: "",
      vaultTools: allowedTool("vault_list") || allowedTool("vault_propose"),
      ...(ctx.toolGateForBot && !roomMode ? { toolGate: ctx.toolGateForBot(botId) } : {}),
      rolePrompt,
      uiPrompt,
      workspaceInstructions,
      modelProfile,
      deferredToolGroups,
      ...(ctx.archiveToolOutputFor
        ? {
            archiveToolOutput: (event: {
              callId: string;
              name: string;
              arguments: string;
              content: string;
              ok: boolean;
              errorCode?: string;
            }) => ctx.archiveToolOutputFor!(botId, event),
          }
        : {}),
      ...(ctx.resolveContextRef
        ? { resolveReadRef: (ref: string) => ctx.resolveContextRef!(botId, ref) }
        : {}),
      ...(ctx.refreshRuntimeContextProjection
        ? {
            refreshContext: (
              messages: readonly import("@hl/ai").Message[],
              meta: { step: number },
            ) => ctx.refreshRuntimeContextProjection!(botId, messages, meta),
          }
        : {}),
      planToolOutput: (event: { toolName: string; content: string; ok: boolean }) => {
        const plan = planToolOffload(event);
        return { offload: plan.offload, preview: plan.preview, reason: plan.reason };
      },
      vaultResolver: async (binding, context) =>
        await ctx.resolveVaultForBot(botId, binding, context),
      ...(computerTaskTool
        ? {
            computerUse: {
              mode: computerSettings.mode,
              stopHotkey: computerSettings.stopHotkey,
              target: workspaceEnv === "remote" ? "remote-linux" : "local",
              visualMode: computerVisualMode,
              localCommands: true,
              ...(computerUserInterrupt ? { userInterrupt: computerUserInterrupt } : {}),
            },
          }
        : {}),
      extraTools: [
        ctx.workspaceFileLinkTool(botId),
        ...(ctx.buildContextFoldTool ? [ctx.buildContextFoldTool(botId)] : []),
        ...collaborationTools,
        ...(contributions.find((c) => c.id === "mcp")?.tools.extra ?? []),
        ...codeTools,
        ...browserTools,
        ...(computerTaskTool ? [computerTaskTool] : []),
        // 内部 computer_* 工具对主模型完全隐藏，只给本地行命令（用户手动输入）保留执行入口
        ...(computerTaskTool ? computerTools.map((tool) => ({ ...tool, hidden: true })) : []),
        ...(contributions.find((c) => c.id === "plugin")?.tools.extra ?? []),
      ],
      enabledTools: toolWhitelist,
      ...(roomMode
        ? {
            disabledTools: [
              "skill_author",
              "bot_delegate",
              "bot_notify_main",
              "history_search",
              "knowledge_write",
              "knowledge_maintenance",
              "memory_append",
              "note_write",
              "vault_propose",
              "mcp_save",
              "mcp_control",
              "mcp_test",
              "bot_create",
              "bot_configure",
            ],
          }
        : {}),
      skillMenu,
      skillRegistry: registry,
      enabledSkills: effectiveSkills,
      skillAuthoring: !codeOnly && !roomMode,
      skillTools: aggregated.skill,
      connectorTools: aggregated.connector,
      connectorHint: [connectorHint, pluginPromptFromCaps].filter(Boolean).join("\n"),
      historySearch: !roomMode && allowedTool("history_search"),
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
        memory: { content: "", path: memory.path },
        knowledgeSummary: "",
        rolePrompt,
        uiPrompt,
        modelProfile,
        workspaceInstructions: workspaceInstructions?.path ?? null,
        workspaceInstructionsChars: workspaceInstructions?.content.length ?? 0,
        deferredTools: deferredToolGroups
          .map((group) => `${group.id}:${(group.tools ?? []).join(",")}:${group.prompt?.length ?? 0}`)
          .join("|"),
        skillMenu,
        skillAuthoring: !codeOnly,
        connectorHint: [connectorHint, pluginPromptFromCaps].filter(Boolean).join("\n"),
        enabledTools: toolWhitelist,
        enabledSkills: effectiveSkills,
        enabledMcpServers,
        enabledMcpTools,
        enabledConnectors,
        codeAgent: codeAgent ?? null,
        codeAgentRevision: ctx.codeAgentRevision,
        split: splitEnabled ? (execution?.name ?? true) : null,
        computer: computerTaskTool
          ? {
              mode: computerSettings.mode,
              stopHotkey: computerSettings.stopHotkey,
              target: workspaceEnv === "remote" ? "remote-linux" : "local",
            }
          : null,
      }),
    );
    const systemPrompt = ctx.promptCache.get(promptKey, () => buildSystemPrompt(harnessOptions));
    const harness = createHarness({ ...harnessOptions, systemPromptOverride: systemPrompt });
    if (!roomMode && harness.cancelDelegateWorker) {
      ctx.registerDelegateCancel?.(botId, harness.cancelDelegateWorker);
    }
    mainRuntime = harness.runtime;
    harness.runtime.setModel(entry.model);
    harness.runtime.setReasoningEffort(reasoningEffort);
    harness.runtime.setAdaptiveReasoning(adaptiveReasoning === true);
    if (!roomMode) harness.runtime.setUserMessageSource(() => ctx.drainSteer(botId));
    const toolChars = harness.registry
      .schemas()
      .reduce((sum, schema) => sum + JSON.stringify(schema).length + 16, 0);
    ctx.runtimeToolChars.set(harness.runtime, toolChars);
    ctx.runtimePromptMeta.set(harness.runtime, {
      system: promptFingerprint(harness.systemPrompt),
      tools: harness.registry.schemaFingerprint(),
      systemChars: harness.systemPrompt.length,
    });
    return harness.runtime;
  }
