import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的bot 契约（纯类型/运行时值按域分组）。 */

import type { BOT_AVATAR_COLORS, BOT_AVATAR_SHAPES } from "./_runtime.ts";
import type { CurrentActivity } from "./_common.ts";
import type { WorkspaceEnvironment } from "./_workspace.ts";
import type { ReasoningEffortSetting } from "./_settings.ts";
import type { CodeAgentCapabilitySettings, CodeAgentProvider, CodeAgentProviderView, CodeAgentSettings, SkillSummaryView } from "./_capability.ts";
import type { ConnectorView } from "./_connector.ts";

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

export interface BotSummary {
  id: string;
  name: string;
  alias?: string;
  /** 自定义头像；旧 Bot 没有时前端按 id 哈希生成 */
  avatar?: BotAvatarStyle;
  purpose?: string;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
  status: BotStatus;
  runtime: BotRuntime;
  /** 当前活动态；done/blocked 不在这里，由客户端结合 lastTurn 展示 */
  phase: BotPhase;
  /** 最近一次已经结束的 Turn；用于完成/错误停止的展示 */
  lastTurn?: BotLastTurn;
  unread: number;
  currentActivity?: CurrentActivity;
  budgetUsage?: Usage;
  lastActiveAt: string;
  /** 调用 computer_* 时是否自动弹出远程桌面画面（只读观看） */
  autoOpenRemoteDesktop?: boolean;
}

export interface BotDetail extends BotSummary {
  model: string;
  workspace: string;
  configPath?: string | null;
  trust: "owner" | "trusted" | "known" | "external";
  tools: Array<{ name: string; risk: string; description?: string }>;
}

export interface BotSettingsView {
  botId: string;
  name: string;
  /** 生命周期状态：retired 的 Bot 不可对话、不参与调度 */
  status: BotStatus;
  /** 自定义头像；缺省时前端按 Bot id 生成 */
  avatar?: BotAvatarStyle;
  /** 侧栏展示分组；空表示未分组 */
  group?: string;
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
  /** auto 使用模型默认；off/low/medium/high 显式控制思考强度 */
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
}

export interface BotMcpServerView {
  name: string;
  transport: "stdio" | "http";
  state: "connected" | "connecting" | "error";
  toolCount: number;
}

/** 微信 iLink（个人微信私聊）通道状态 */
export interface BotOptionView {
  id: string;
  name: string;
  group?: string;
  status: "active" | "paused" | "retired";
  model: string;
}

