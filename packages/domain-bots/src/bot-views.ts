import { existsSync } from "node:fs";
import path from "node:path";
import type { Tool } from "@hl/agent-core";
import type { AppConfig, BrowserControl, BrowserRuntime } from "@hl/harness";
import { runtimeWorkspace } from "@hl/harness";
import {
  COMPUTER_TASK_TOOL_NAME,
  DEFAULT_BOT_CAPABILITY,
  providerDefaultVideoTransport,
  providerSupportsImages,
  providerSupportsVideo,
} from "@hl/contracts";
import type {
  BotCapabilityPack,
  BotDetail,
  BotLastTurn,
  BotPhase,
  BotSettingsView,
  BotSummary,
  CodeAgentProviderView,
  ComputerUseSettingsView,
  ConnectorView,
  RuntimeSettings,
  SettingsView,
  SkillSummaryView,
  TurnView,
  WebMeta,
  WorkspaceEnvironment,
} from "@hl/contracts";
import { DEFAULT_BOT_ID, effectiveCapabilityPack as effectiveCapabilityOf } from "./bots.ts";
import type { ConversationState } from "@hl/domain-bots";
import {
  availableWorkspaceEnv,
  runtimeSettingsView,
  type BotSettings,
  type ModelEntry,
} from "./settings.ts";
import { availableVoiceView } from "./voice-view.ts";
import { HttpError } from "@hl/contracts";

type ToolSummary = { name: string; risk: string; description: string };

/** 只读视图需要的 BotManager 能力；不包含任何写操作。 */
interface Ctx {
  config: AppConfig;
  states: Map<string, ConversationState>;
  registry: { list(): Promise<Array<{ id: string; purpose?: string; specialties?: string[]; capability?: Partial<BotCapabilityPack> }>> };
  botProfileOf?(botId: string): { purpose?: string; specialties?: string[]; capability?: BotCapabilityPack } | undefined;
  matterPulseOf?(botId: string): {
    needsYou: number;
    following: number;
    currentMatter?: { id: string; title: string; status: import("@hl/contracts").MatterStatus };
  };
  inboxUnread: Map<string, number>;
  defaults: {
    maxSteps: number;
    maxToolCalls: number;
    workspace: string;
    workspaceEnv: WorkspaceEnvironment;
    hostName: string;
    uiFontSize: "sm" | "md" | "lg";
    uiTheme: "light" | "dark" | "system";
  };
  model: string;
  models: ModelEntry[];
  fallbackModel: string;
  fastModel: string;
  runtimeSettings: RuntimeSettings;
  bashAvailable: boolean;
  maxContextChars: number;
  metaHarness: { registry: { list(): Tool[] } };
  browserControl?: BrowserControl;
  browserRuntime?: BrowserRuntime;
  /** 全局电脑操作设置：非 disabled 时 computer_task 才出现在可选工具里 */
  computerSettings: ComputerUseSettingsView;
  voiceSettings: import("@hl/contracts").VoiceSettings;
  skills: { wslSupported(): boolean };
  remoteRegistry(): import("./remote-registry.ts").RemoteRegistry;
  soulCache: Map<string, string>;
  connectorViewsCache: ConnectorView[];
  codeAgentViews: CodeAgentProviderView[];
  mcp: {
    status(): Array<{
      name: string;
      transport: "http" | "stdio";
      state: "connected" | "connecting" | "error";
      tools: unknown[];
    }>;
    toolSummaries(): Tool[];
  };
  allowBash: boolean;
  activeTurnOf(state: ConversationState): TurnView | null;
  modelEntry(name: string): ModelEntry;
  availableSkillsFor(botId: string, profile: BotSettings, env?: WorkspaceEnvironment): SkillSummaryView[];
  enabledSkillsFor(profile: BotSettings, env?: WorkspaceEnvironment, botId?: string): string[];
  enabledMcpServersFor(profile: BotSettings): string[];
  enabledMcpToolsFor(profile: BotSettings): string[];
  enabledConnectorsFor(profile: BotSettings): string[];
  connectorPackageDefinitions(): Array<{
    id: string;
    tools: Array<{ name: string; risk: string; description?: string }>;
  }>;
  buildDelegateTools(botId: string): Tool[];
  buildMatterTools(botId: string): Tool[];
  buildProfileTools?(botId: string): Tool[];
  buildNoteTools(botId: string): Tool[];
  buildHistoryTools(botId: string): Tool[];
  buildKnowledgeTools(botId: string): Tool[];
  buildAutomationTools(botId: string): Tool[];
  buildAdminTools(): Tool[];
  buildDiagnosticsTools(botId: string): Tool[];
  /** 该 Bot 是否为当前归属账号的主 Bot（Gateway 社交工具只给主 Bot） */
  isPrimaryBot(botId: string): boolean;
  buildGatewayTools(botId: string): Tool[];
}

/** 侧栏头像只吃「现在在做什么」；完成/失败展示交给客户端结合 lastTurn 处理 */
function botPulse(active: TurnView | undefined): BotPhase {
  if (!active) return "idle";
  if (active.tools.some((tool) => tool.state === "running")) return "working";
  return "thinking";
}

function lastTurnOf(state: ConversationState): BotLastTurn | undefined {
  for (let index = state.record.turns.length - 1; index >= 0; index -= 1) {
    const turn = state.record.turns[index];
    if (!turn || turn.silent || turn.status === "running" || !turn.endedAt) continue;
    return {
      id: turn.id,
      status: turn.status,
      endedAt: turn.endedAt,
      ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
    };
  }
  return undefined;
}

/**
 * 该 Bot 可选的全部工具（含协作/管理工具）。
 * update_plan 由 runtime 白名单常驻启用、不提供开关，因此不列入这里。
 */
function availableToolsFor(ctx: Ctx, botId: string): ToolSummary[] {
  const core = [
    { name: "read", risk: "read", description: "读取文件" },
    { name: "write", risk: "write", description: "写入文件" },
    { name: "edit", risk: "write", description: "编辑文件（唯一 old_string）" },
    { name: "http_request", risk: "write", description: "受控 HTTP 请求，支持 vaultRefs" },
    { name: "browser", risk: "read", description: "读取网页标题与正文，支持 vaultRefs" },
    ...(ctx.browserControl || ctx.browserRuntime
      ? [
          { name: "browser_open", risk: "read", description: "在右侧浏览器打开网页并生成语义快照" },
          { name: "browser_snapshot", risk: "read", description: "读取当前页面的可交互元素与可见文本" },
          { name: "browser_screenshot", risk: "read", description: "截取页面图像并作为多模态输入查看" },
          { name: "browser_act", risk: "write", description: "按 ref 点击、填写、按键、滚动、选择或悬停" },
          { name: "browser_read", risk: "read", description: "读取右侧浏览器当前页面的文本" },
          { name: "browser_observe", risk: "read", description: "读取浏览器 console 与网络响应" },
          { name: "browser_wait", risk: "read", description: "等待页面、元素或文本出现后再继续" },
          { name: "browser_tabs", risk: "write", description: "列出、新建、切换和关闭共享浏览器标签页" },
          { name: "browser_handoff", risk: "write", description: "当自动化验证超过3次都无法成功之后，请求用户亲自操作共享浏览器，等待用户确认后继续。" },
          { name: "browser_script", risk: "write", description: "在共享浏览器中一次执行多步脚本；默认只能调用受控 helper，evaluate/cdp 需显式开启" },
          { name: "browser_space_create", risk: "write", description: "创建独立的浏览器任务 Space" },
          { name: "browser_space_list", risk: "read", description: "列出浏览器 Space 与运行状态" },
          { name: "browser_space_select", risk: "write", description: "切换当前操作的浏览器 Space" },
          { name: "browser_space_close", risk: "write", description: "关闭非默认浏览器 Space" },
          { name: "browser_space_control", risk: "write", description: "暂停、继续或请求人工接管 Space" },
        ]
      : []),
    { name: "web_search", risk: "read", description: "联网搜索，返回标题、链接与摘要" },
    { name: "workspace_search", risk: "read", description: "在工作区文件里按关键词定位代码与文档" },
    { name: "image_generate", risk: "write", description: "根据提示词生成图片并保存到工作区" },
    { name: "image_view", risk: "read", description: "查看工作区图片文件，把图片交给模型识别" },
    // 全局启用电脑操作（mode 非 disabled）时才列出；主模型只暴露 computer_task 一个委派工具
    ...(ctx.computerSettings.mode !== "disabled"
      ? [
          {
            name: COMPUTER_TASK_TOOL_NAME,
            risk: "write",
            description: "把桌面电脑操作委派给独立子代理执行，只返回最终结果",
          },
        ]
      : []),
    ...(ctx.allowBash
      ? [{ name: "bash", risk: "destructive", description: "在 workspace 内执行命令" }]
      : []),
  ];
  const profile = ctx.states.get(botId)?.profile;
  const codeOnly = profile?.codeAgent?.codeOnly === true;
  // 这些协作工具不在 Ctx 的 builder 集合里（或由其它域直接构造），但同样受 enabledTools 白名单控制；
  // 列出来才能让设置页如实展示并在保存时保留它们，避免显式白名单把它们静默关掉。
  const extraCollab: ToolSummary[] = [
    { name: "bot_notify_main", risk: "write", description: "向主 Bot 收件箱发布需要用户注意的通知" },
    { name: "memory_append", risk: "write", description: "把长期教训/偏好追加到本 Bot 的 MEMORY.md" },
    { name: "vault_list", risk: "read", description: "查看保管库条目与字段引用（不含明文）" },
    { name: "vault_propose", risk: "write", description: "提交待用户确认的保管库条目提案" },
    { name: "web_job_create", risk: "read", description: "创建带步骤与检查点的持久化网页任务" },
    { name: "web_job_update", risk: "write", description: "更新网页任务状态、步骤与检查点" },
    { name: "web_job_list", risk: "read", description: "列出本 Bot 的持久化网页任务" },
    { name: "web_job_cancel", risk: "write", description: "取消持久化网页任务" },
    { name: "site_playbook_list", risk: "read", description: "查看已保存的站点操作手册" },
    { name: "site_playbook_save", risk: "write", description: "保存站点登录方式与操作手册" },
    { name: "document_list", risk: "read", description: "搜索个人文档工作区" },
    { name: "document_read", risk: "read", description: "读取个人文档正文" },
    { name: "document_save", risk: "write", description: "在个人文档工作区创建文档" },
    { name: "document_update", risk: "write", description: "更新个人文档并保留旧版本" },
  ];
  const collaboration = [
    ...ctx.buildDelegateTools(botId),
    ...(ctx.buildMatterTools ? ctx.buildMatterTools(botId) : []),
    ...(ctx.buildProfileTools ? ctx.buildProfileTools(botId) : []),
    ...ctx.buildNoteTools(botId),
    ...ctx.buildHistoryTools(botId),
    ...ctx.buildKnowledgeTools(botId),
    ...ctx.buildAutomationTools(botId),
    ...(botId === DEFAULT_BOT_ID ? ctx.buildAdminTools() : []),
    ...(botId === DEFAULT_BOT_ID ? ctx.buildDiagnosticsTools(botId) : []),
    ...(ctx.isPrimaryBot(botId) ? ctx.buildGatewayTools(botId) : []),
  ];
  const extra = [
    ...collaboration.map((tool) => ({
      name: tool.name,
      risk: tool.risk,
      description: tool.description ?? "",
    })),
    ...extraCollab,
  ];
  return [
    ...core,
    ...extra,
    ...(codeOnly
      ? []
      : ctx.mcp.toolSummaries().map((tool) => ({
          name: tool.name,
          risk: tool.risk,
          description: tool.description ?? "",
        }))),
    ...(codeOnly
      ? []
      : ctx
          .connectorPackageDefinitions()
          .filter((pkg) => ctx.enabledConnectorsFor(profile ?? ({} as BotSettings)).includes(pkg.id))
          .flatMap((pkg) =>
            pkg.tools.map((tool) => ({
              name: tool.name,
              risk: tool.risk,
              description: tool.description ?? "",
            })),
          )),
    ...(ctx.states.get(botId)?.profile.codeAgent
      ? [
          { name: "code_task", risk: "destructive", description: "把编码任务派给挂载的执行手" },
          { name: "code_status", risk: "read", description: "查看执行手任务状态" },
          { name: "code_redirect", risk: "write", description: "运行中追加指令（当前不支持，需先取消再重派）" },
          { name: "code_cancel", risk: "write", description: "终止当前编码任务" },
        ]
      : []),
  ];
}

/** bot_list 的能力行：让主 Bot 不必再逐个派人做自我说明 */
export interface BotCapabilityRow {
  id: string;
  name: string;
  purpose: string;
  specialties?: string[];
  status: string;
  runtime: "running" | "sleeping";
  model: string;
  workspace: string;
  workspaceEnv: string;
  skills: string[];
  unread?: number;
  needsYou?: number;
  following?: number;
  examples?: string[];
  notFor?: string[];
  autonomy?: "standard" | "cautious";
  currentActivity?: string;
  /** 最近活跃时间（ISO 时间）；便于判断信息是否为旧快照 */
  lastActiveAt?: string;
}

export const botViews = {
  botSummaries(this: Ctx): BotSummary[] {
    const summaries: BotSummary[] = [];
    for (const state of this.states.values()) {
      const active = this.activeTurnOf(state);
      const unread = this.inboxUnread.get(state.record.botId) ?? 0;
      const lastTurn = lastTurnOf(state);
      summaries.push({
        id: state.record.botId,
        name: state.profile.name,
        ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
        alias: state.record.botId === DEFAULT_BOT_ID ? "main" : "worker",
        ...(this.botProfileOf?.(state.record.botId)?.purpose
          ? { purpose: this.botProfileOf(state.record.botId)!.purpose }
          : {}),
        group: state.group,
        status: state.status,
        runtime: active ? "running" : "sleeping",
        phase: botPulse(active ?? undefined),
        ...(lastTurn ? { lastTurn } : {}),
        ...(this.botProfileOf?.(state.record.botId)?.specialties?.length
          ? { specialties: this.botProfileOf(state.record.botId)!.specialties }
          : {}),
        capability: effectiveCapabilityOf(this.botProfileOf?.(state.record.botId)?.capability),
        unread,
        ...(this.matterPulseOf
          ? (() => {
              const pulse = this.matterPulseOf!(state.record.botId);
              return {
                needsYou: pulse.needsYou,
                following: pulse.following,
                ...(pulse.currentMatter ? { currentMatter: pulse.currentMatter } : {}),
              };
            })()
          : {}),
        currentActivity: active
          ? {
              kind: "turn",
              id: active.id,
              title:
                active.displayInput ||
                active.forwardedTask ||
                active.user.content.slice(0, 80) ||
                active.user.attachments?.[0]?.name,
            }
          : undefined,
        queuedTasks: (state.queuedTurns ?? []).length,
        activeTasks: state.record.turns.filter((t) => t.status === "running" && !t.queued).length,
        lastActiveAt: state.record.updatedAt,
        model: state.profile.model,
        workspace: state.profile.workspace,
        autoOpenRemoteDesktop: state.profile.autoOpenRemoteDesktop ?? false,
        ...(state.profile.ui ? { ui: state.profile.ui } : {}),
      });
    }
    summaries.sort((a, b) =>
      a.id === DEFAULT_BOT_ID ? -1 : b.id === DEFAULT_BOT_ID ? 1 : a.id.localeCompare(b.id),
    );
    return summaries;
  },

  /**
   * 能力清单：purpose、工作区、当前模型与已启用技能。
   * 供 bot_list 一次问清，避免为同一件事让多个 Bot 分别自我说明。
   */
  async botCapabilities(this: Ctx): Promise<BotCapabilityRow[]> {
    const definitions = await this.registry.list().catch(() => []);
    const purposes = new Map(definitions.map((entry) => [entry.id, entry.purpose ?? ""]));
    const rows: BotCapabilityRow[] = [];
    for (const state of this.states.values()) {
      const active = this.activeTurnOf(state);
      const env = state.profile.workspaceEnv ?? "windows";
      const def = definitions.find((entry) => entry.id === state.record.botId);
      rows.push({
        id: state.record.botId,
        name: state.profile.name,
        purpose: purposes.get(state.record.botId) ?? "",
        ...(def?.specialties?.length ? { specialties: def.specialties } : {}),
        status: state.status,
        runtime: active ? "running" : "sleeping",
        model: state.profile.model,
        workspace: state.profile.workspace,
        workspaceEnv: env,
        skills: this.enabledSkillsFor(state.profile, env, state.record.botId),
        unread: this.inboxUnread.get(state.record.botId) ?? 0,
        ...(this.matterPulseOf
          ? { needsYou: this.matterPulseOf(state.record.botId).needsYou, following: this.matterPulseOf(state.record.botId).following }
          : {}),
        ...(def?.capability?.examples?.length ? { examples: def.capability.examples } : {}),
        ...(def?.capability?.notFor?.length ? { notFor: def.capability.notFor } : {}),
        ...(def?.capability?.autonomy ? { autonomy: def.capability.autonomy } : {}),
        lastActiveAt: state.record.updatedAt,
        ...(active
          ? {
              currentActivity:
                active.displayInput ||
                active.forwardedTask ||
                active.user.content.slice(0, 80) ||
                active.user.attachments?.[0]?.name,
            }
          : {}),
      });
    }
    rows.sort((a, b) =>
      a.id === DEFAULT_BOT_ID ? -1 : b.id === DEFAULT_BOT_ID ? 1 : a.id.localeCompare(b.id),
    );
    return rows;
  },

  botDetail(this: Ctx, botId: string): BotDetail {
    const state = this.states.get(botId);
    if (!state) {
      throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    }
    const active = this.activeTurnOf(state);
    const lastTurn = lastTurnOf(state);
    return {
      id: botId,
      name: state.profile.name,
      ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
      alias: botId === DEFAULT_BOT_ID ? "main" : "worker",
      ...(this.botProfileOf?.(botId)?.purpose ? { purpose: this.botProfileOf(botId)!.purpose } : {}),
      ...(this.botProfileOf?.(botId)?.specialties?.length
        ? { specialties: this.botProfileOf(botId)!.specialties }
        : {}),
      capability: effectiveCapabilityOf(this.botProfileOf?.(botId)?.capability),
      group: state.group,
      status: state.status,
      runtime: active ? "running" : "sleeping",
      phase: botPulse(active ?? undefined),
      ...(lastTurn ? { lastTurn } : {}),
      unread: this.inboxUnread.get(botId) ?? 0,
      ...(this.matterPulseOf
        ? (() => {
            const pulse = this.matterPulseOf!(botId);
            return {
              needsYou: pulse.needsYou,
              following: pulse.following,
              ...(pulse.currentMatter ? { currentMatter: pulse.currentMatter } : {}),
            };
          })()
        : {}),
      currentActivity: active
        ? {
            kind: "turn",
            id: active.id,
            title:
              active.displayInput ||
                active.forwardedTask ||
                active.user.content.slice(0, 80) ||
              active.user.attachments?.[0]?.name,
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
      ...(state.profile.ui ? { ui: state.profile.ui } : {}),
      computer: {
        runningOn: state.profile.workspaceEnv === "remote" ? "remote" : "local",
        env: state.profile.workspaceEnv ?? "windows",
        desktop: true,
        mode: "auto",
      },
    };
  },

  meta(this: Ctx): WebMeta {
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
  },

  /** 全局设置视图（左下角入口）：模型条目 + 通用默认值 */
  settingsView(this: Ctx): SettingsView {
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
        ...(model.fallbackApiKeyRef ? { fallbackApiKeyRef: model.fallbackApiKeyRef } : {}),
        ...(model.headers ? { headers: model.headers } : {}),
        supportsImages: model.supportsImages ?? providerSupportsImages(model.provider, model.model),
        supportsVideo: model.supportsVideo ?? providerSupportsVideo(model.provider, model.model),
        videoTransport: model.videoTransport ?? providerDefaultVideoTransport(model.provider),
        ...(model.videoMaxBytes ? { videoMaxBytes: model.videoMaxBytes } : {}),
        ...(model.pricing ? { pricing: model.pricing } : {}),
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
      remoteSupported: true,
      remoteConnections: this.remoteRegistry().views(),
      hostName: this.defaults.hostName,
      fallbackModel: this.fallbackModel,
      fastModel: this.fastModel,
      uiFontSize: this.defaults.uiFontSize,
      uiTheme: this.defaults.uiTheme,
      computer: { ...this.computerSettings },
      voice: availableVoiceView(this.voiceSettings),
      runtime: runtimeSettingsView(this.runtimeSettings, this.bashAvailable),
      context: "auto-summary",
    };
  },

  /** 该 Bot 可选工具；设置 API 过滤无效工具时复用。 */
  availableToolsFor(
    this: Ctx,
    botId: string,
  ): Array<{ name: string; risk: string; description: string }> {
    return availableToolsFor(this, botId);
  },

  /** 每 Bot 设置视图（右键 Bot 卡片） */
  botSettingsView(this: Ctx, botId: string): BotSettingsView {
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
      status: state.status,
      ...(state.profile.avatar ? { avatar: state.profile.avatar } : {}),
      ...(state.profile.ui ? { ui: state.profile.ui } : {}),
      ...(this.botProfileOf?.(botId)?.purpose
        ? { purpose: this.botProfileOf(botId)!.purpose }
        : {}),
      ...(this.botProfileOf?.(botId)?.specialties?.length
        ? { specialties: this.botProfileOf(botId)!.specialties }
        : {}),
      capability: this.botProfileOf?.(botId)?.capability ?? { ...DEFAULT_BOT_CAPABILITY, proactive: { ...DEFAULT_BOT_CAPABILITY.proactive } },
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
      ...(state.profile.computerModel ? { computerModel: state.profile.computerModel } : {}),
      maxSteps: state.profile.maxSteps,
      maxToolCalls: state.profile.maxToolCalls,
      contextChars: state.profile.contextChars,
      reasoningEffort: state.profile.reasoningEffort,
      context: "auto-summary",
      soul: this.soulCache.get(botId) ?? "",
      availableTools: availableToolsFor(this, botId),
      enabledTools: state.profile.enabledTools ?? availableToolsFor(this, botId).map((t) => t.name),
      availableSkills: this.availableSkillsFor(botId, state.profile, "windows"),
      enabledSkills: this.enabledSkillsFor(state.profile, "windows", botId),
      skillDirs: state.profile.skillDirs ?? [],
      skillsWslSupported,
      availableSkillsWsl: skillsWslSupported
        ? this.availableSkillsFor(botId, state.profile, "wsl")
        : [],
      enabledSkillsWsl: this.enabledSkillsFor(state.profile, "wsl", botId),
      skillDirsWsl: state.profile.skillDirsWsl ?? [],
      remoteSupported: true,
      availableSkillsRemote: this.availableSkillsFor(botId, state.profile, "remote"),
      enabledSkillsRemote: this.enabledSkillsFor(state.profile, "remote", botId),
      skillDirsRemote: state.profile.skillDirsRemote ?? [],
      workspaceConnectionId: state.profile.workspaceConnectionId,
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
      codeAgentCapabilitiesRemote: state.profile.codeAgentCapabilitiesRemote ?? {},
      autoOpenRemoteDesktop: state.profile.autoOpenRemoteDesktop ?? false,
      learnFromDelegation: state.profile.learnFromDelegation ?? true,
      codeAgentWorkspaceReady: existsSync(
        path.join(
          runtimeWorkspace(state.profile.workspace, state.profile.workspaceEnv ?? "windows"),
          ".git",
        ),
      ),
    };
  },
};

export type BotViews = {
  [K in keyof typeof botViews]: (
    ...args: Parameters<(typeof botViews)[K]>
  ) => ReturnType<(typeof botViews)[K]>;
};
