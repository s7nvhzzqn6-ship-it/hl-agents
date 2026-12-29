import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的bot 契约（纯类型/运行时值按域分组）。 */

import type { BOT_AVATAR_COLORS, BOT_AVATAR_SHAPES } from "./_runtime.ts";
import type { CurrentActivity } from "./_common.ts";
import type { WorkspaceEnvironment } from "./_workspace.ts";
import type { ReasoningEffortSetting } from "./_settings.ts";
import type { CodeAgentCapabilitySettings, CodeAgentProvider, CodeAgentProviderView, CodeAgentSettings, SkillSummaryView } from "./_capability.ts";
import type { ConnectorView } from "./_connector.ts";
import type { BotDeployment } from "./deployment.ts";

/**
 * Bot 类型：决定配置 Tab 集合与界面形态。缺省（旧 Bot）按 general 处理，显示全部能力，
 * 保证向后兼容。自定义 Bot 可用 custom 并配合 settingsTabs 精确裁剪。
 */
export type BotKind = "general" | "custom" | "code-agent" | (string & {});

/** Bot 的 UI 描述符：身份（图标/颜色）+ 配置形态。全部可选，旧 Bot 走默认。 */
export interface BotUiDescriptor {
  kind?: BotKind;
  /** 自定义图标名（对应前端图标集 key）；缺省按头像渲染 */
  icon?: string;
  /** 自定义身份色（hex），覆盖按 id 哈希的默认头像色 */
  color?: string;
  /** 允许出现的配置 Tab key；缺省显示全部 */
  settingsTabs?: string[];
}

/**
 * Bot 的电脑 视图：把现有 Computer Use 内核（本机/SSH 远端）与远端部署状态
 * 统一暴露给前端。前端据此呈现电脑运行位置与状态，屏蔽 backendForBot 细节。
 */
export interface BotComputerView {
  runningOn: "local" | "remote" | "node";
  locationName?: string;
  env: WorkspaceEnvironment;
  desktop: boolean;
  mode: string;
}

export type DeliveryStatus =
  | "streaming"
  | "provisional"
  | "pending"
  | "delivered"
  | "retrying"
  | "failed";

export type BotRuntime = "sleeping" | "running" | "waiting_input" | "error";
/** Bot 当前正在做的事；done/blocked 是完成展示态，由前端按 lastTurn 决定 */
export type BotPhase = "idle" | "thinking" | "working" | "waiting";
export type BotStatus = "active" | "paused" | "retired";
export type ConversationStatus = "idle" | "running" | "interrupted" | "failed";

export interface BotLastTurn {
  id: string;
  status: "done" | "failed" | "aborted" | "interrupted";
  endedAt: number;
  errorCode?: string;
}

export type BotAvatarShape = (typeof BOT_AVATAR_SHAPES)[number];

/** 头像可选颜色；创建 Bot 时从中选择，宿主侧同白名单校验 */
export type BotAvatarColor = (typeof BOT_AVATAR_COLORS)[number];

export interface BotAvatarStyle {
  shape: BotAvatarShape;
  color: BotAvatarColor;
}

/** 助理自主级别：standard = 低风险直接做/高风险先问；cautious = 所有副作用动作都先问 */
export type BotAutonomyLevel = "standard" | "cautious";

/** 能力包：描述“能帮什么、不擅长什么、主动性与边界”，用于助理卡片与主助理自动路由 */
export interface BotCapabilityPack {
  /** 3–5 个典型求助 */
  examples: string[];
  /** 不擅长或不接的事，供主助理在路由时避开 */
  notFor: string[];
  autonomy: BotAutonomyLevel;
  proactive: {
    /** 只读巡视，结果只进入建议/简报，不直接推送 */
    lookAround: boolean;
    /** 到期跟进进入“今天”和简报 */
    followUps: boolean;
  };
  /** 可读取的个人档案范围：basic=仅基础信息（默认）；full=含健康/财务等敏感分区 */
  profileAccess?: "basic" | "full";
}

export const DEFAULT_BOT_CAPABILITY: BotCapabilityPack = {
  examples: [],
  notFor: [],
  autonomy: "standard",
  proactive: { lookAround: true, followUps: true },
  profileAccess: "basic",
};

export interface BotSummary {
  id: string;
  name: string;
  alias?: string;
  /** 自定义头像；旧 Bot 没有时前端按 id 哈希生成 */
  avatar?: BotAvatarStyle;
  purpose?: string;
  /** 专长标签：主 Bot 选人时参考的轻量能力描述 */
  specialties?: string[];
  /** 能力包（典型求助、边界、自主级别、主动性） */
  capability?: BotCapabilityPack;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  /** 是否为用户主 bot（侧栏独立置顶显示；缺省按 id==="main" 兼容） */
  primary?: boolean;
  status: BotStatus;
  runtime: BotRuntime;
  /** 当前活动态；done/blocked 不在这里，由客户端结合 lastTurn 展示 */
  phase: BotPhase;
  /** 最近一次已经结束的 Turn；用于完成/错误停止的展示 */
  lastTurn?: BotLastTurn;
  unread: number;
  /** 下需要用户拍板的事项数（与 unread 分开，用于“今天”与侧栏徽标） */
  needsYou?: number;
  /** 跟进中/等结果的事项数 */
  following?: number;
  /** 当前最需要展示的一件事项（按需/等结果优先） */
  currentMatter?: { id: string; title: string; status: import("./_matter.ts").MatterStatus };
  currentActivity?: CurrentActivity;
  /** 排队等待执行的任务数（阶段 4：侧栏展示） */
  queuedTasks?: number;
  /** 运行中任务数（含静默/后台） */
  activeTasks?: number;
  budgetUsage?: Usage;
  lastActiveAt: string;
  /** 当前模型与工作目录（团队名册卡片展示用） */
  model?: string;
  workspace?: string;
  /** 调用 computer_* 时是否自动弹出远程桌面画面（只读观看） */
  autoOpenRemoteDesktop?: boolean;
  /** UI 描述符（身份/配置形态）；缺省按 general Bot 处理 */
  ui?: BotUiDescriptor;
  /** 部署归属（远端节点预留）；缺省表示本机 */
  deployment?: BotDeployment;
}

export interface BotDetail extends BotSummary {
  model: string;
  workspace: string;
  configPath?: string | null;
  trust: "owner" | "trusted" | "known" | "external";
  tools: Array<{ name: string; risk: string; description?: string }>;
  /** 「它的电脑」状态（本机/SSH 远端/预留节点） */
  computer?: BotComputerView;
}

export interface BotSettingsView {
  botId: string;
  name: string;
  /** 生命周期状态：retired 的 Bot 不可对话、不参与调度 */
  status: BotStatus;
  /** 自定义头像；缺省时前端按 Bot id 生成 */
  avatar?: BotAvatarStyle;
  /** UI 描述符（身份色/图标/配置 Tab 形态） */
  ui?: BotUiDescriptor;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  /** 一句职责说明，供主 Bot 团队名册选择助理时参考 */
  purpose?: string;
  /** 专长标签（个人助理团队分工） */
  specialties?: string[];
  /** 能力包（典型求助、边界、自主级别、主动性） */
  capability: BotCapabilityPack;
  /** 现有分组，供选择或补全 */
  groups: string[];
  workspace: string;
  /** 该 Bot 工作目录的运行环境 */
  workspaceEnv: WorkspaceEnvironment;
  /** 宿主操作系统（process.platform）：win32 / darwin / linux */
  hostPlatform: string;
  model: string;
  models: string[];
  /** computer_task 子代理单独使用的模型条目名；缺省沿用主模型 */
  computerModel?: string;
  maxSteps: number;
  maxToolCalls: number;
  /** 自动摘要阈值（字符）；每 Bot 可调 */
  contextChars: number;
  /** auto 使用模型默认；adaptive 按步骤自动切换 high/low；off/low/medium/high 显式控制思考强度 */
  reasoningEffort: ReasoningEffortSetting;
  context: "auto-summary";
  /** SOUL.md 人格内容 */
  soul: string;
  /** 该 Bot 可用的工具 */
  availableTools: Array<{ name: string; risk: string; description: string }>;
  /** 已启用工具名 */
  enabledTools: string[];
  /** 技能库里的全部技能，用于每 Bot 开关列表（Windows 环境） */
  availableSkills: SkillSummaryView[];
  /** 已启用技能名；空数组表示全部关闭（Windows 环境） */
  enabledSkills: string[];
  /** 该 Bot 专属 skills 扫描目录（Windows 环境） */
  skillDirs: string[];
  /** 宿主是否支持 WSL 技能扫描 */
  skillsWslSupported: boolean;
  /** WSL 环境可用技能；宿主没有 WSL 时为空数组 */
  availableSkillsWsl: SkillSummaryView[];
  /** WSL 环境已启用技能名；空数组表示全部关闭 */
  enabledSkillsWsl: string[];
  /** 该 Bot 专属 skills 扫描目录（WSL 环境） */
  skillDirsWsl: string[];
  /** 是否可用远端（remote）工作区环境 */
  remoteSupported: boolean;
  /** remote 环境可用技能；未选连接或无远端连接时为空视图 */
  availableSkillsRemote: SkillSummaryView[];
  /** remote 环境已启用技能名 */
  enabledSkillsRemote: string[];
  /** remote 环境专属 skills 扫描目录（远端绝对路径） */
  skillDirsRemote: string[];
  /** 全局已启用的 MCP server，用于每 Bot 选择 */
  availableMcpServers: BotMcpServerView[];
  /** 该 Bot 启用的 MCP server 名；空数组表示全部关闭 */
  enabledMcpServers: string[];
  /** 已启用的 MCP 工具名（含 server 前缀）；空数组表示全部关闭 */
  enabledMcpTools: string[];
  /** 全局可用的连接器 */
  availableConnectors: ConnectorView[];
  /** 该 Bot 启用的连接器 id；空数组表示全部关闭 */
  enabledConnectors: string[];
  /** 可用的编码执行手（只有已实现的 provider） */
  availableCodeAgents: CodeAgentProviderView[];
  /** 该 Bot 挂载的编码执行手；缺省表示自己干 */
  codeAgent: CodeAgentSettings | null;
  /** 每个执行手各自的能力配置，切换 provider 不会互相覆盖（Windows 环境） */
  codeAgentCapabilities: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** WSL 环境下每个执行手的能力配置 */
  codeAgentCapabilitiesWsl: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** remote 环境下每个执行手的能力配置 */
  codeAgentCapabilitiesRemote: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  /** remote 环境使用的远端连接 id；workspaceEnv=remote 时必填 */
  workspaceConnectionId?: string;
  /** workspace 是否已由 git 管理（挂载时会自动 init，仅用于展示） */
  codeAgentWorkspaceReady: boolean;
  /** 调用 computer_* 时是否自动弹出远程桌面画面（只读观看，不接管） */
  autoOpenRemoteDesktop: boolean;
  /** 是否允许从被委派任务中沉淀学习/知识/技能（默认 true） */
  learnFromDelegation?: boolean;
}

export interface BotMcpServerView {
  name: string;
  transport: "stdio" | "http";
  state: "connected" | "connecting" | "error";
  toolCount: number;
}

/** 每 Bot 可选择的模型/分组选项 */
/** 主助理提出的“新增一位专长助理”建议；用户接受后才会创建。 */
export interface BotProposalView {
  id: string;
  proposerBotId: string;
  proposerName?: string;
  ownerUserId?: string;
  name: string;
  purpose: string;
  reason?: string;
  examples: string[];
  notFor: string[];
  autonomy: BotAutonomyLevel;
  proactive: { lookAround: boolean; followUps: boolean };
  status: "pending" | "accepted" | "declined";
  createdAt: number;
  decidedAt?: number;
  createdBotId?: string;
  importMode?: "manual" | "proposal";
}

export interface BotOptionView {
  id: string;
  name: string;
  group?: string;
  specialties?: string[];
  status: "active" | "paused" | "retired";
  model: string;
}
