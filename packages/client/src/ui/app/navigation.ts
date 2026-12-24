/**
 * 七区导航与各分区侧栏配置。
 *
 * 旧的「能力页」仍以 page hash 深链访问（#?p=skills 等），
 * 新壳只负责把它们归入 Hermes 式的一级导航与分组侧栏。
 */
import type { PageKey } from "./chunk-preload.ts";
import type { SettingsSection } from "../global-settings-dialog.tsx";

export type NavDestination =
  | "chats"
  | "agents"
  | "connections"
  | "capabilities"
  | "library"
  | "routines"
  | "settings";

export interface NavDestinationMeta {
  id: NavDestination;
  label: string;
  description: string;
}

export const NAV_DESTINATIONS: readonly NavDestinationMeta[] = [
  { id: "chats", label: "对话", description: "当前 Bot 的工作台" },
  { id: "agents", label: "智能体", description: "所有 Bot、概览与配置" },
  { id: "connections", label: "连接", description: "Gateway、好友、微信与远端" },
  { id: "capabilities", label: "能力", description: "技能、MCP、连接器与插件" },
  { id: "library", label: "资源库", description: "知识、记忆、保管库与产物" },
  { id: "routines", label: "例行任务", description: "定时任务、工作流与任务中心" },
  { id: "settings", label: "设置", description: "外观、模型、系统与数据" },
];

export const DESTINATION_LABEL: Record<NavDestination, string> = Object.fromEntries(
  NAV_DESTINATIONS.map((entry) => [entry.id, entry.label]),
) as Record<NavDestination, string>;

export function destinationOfPage(page: PageKey | null): NavDestination {
  if (!page) return "chats";
  if (page === "agents" || page === "agent" || page === "agentSettings") return "agents";
  if (page === "connections") return "connections";
  if (page === "skills" || page === "mcp" || page === "connectors" || page === "plugins" || page === "capabilities") {
    return "capabilities";
  }
  if (page === "knowledge" || page === "memory" || page === "vault" || page === "library") {
    return "library";
  }
  if (page === "scheduled" || page === "workflows" || page === "routines") return "routines";
  if (page === "settings") return "settings";
  return "chats";
}

export interface ContextNavItem {
  id: string;
  label: string;
  description?: string;
  /** 打开已有能力页 */
  page?: PageKey;
  /** 打开全局设置分区 */
  settingsSection?: SettingsSection;
  /** 特殊动作：打开右侧工作区 */
  action?: "workspace";
  /** 是否是该分区的总览入口 */
  overview?: boolean;
}

export interface ContextNavGroup {
  label?: string;
  items: ContextNavItem[];
}

const CONNECTION_SETTINGS: ContextNavGroup = {
  label: "连接配置",
  items: [
    { id: "gateway", label: "Gateway 账号", description: "地址、证书与 Host 绑定", settingsSection: "gateway" },
    { id: "wechat", label: "个人微信", description: "iLink 通道与消息通知", settingsSection: "wechat" },
    { id: "remote", label: "远程连接", description: "云端映射与局域网访问", settingsSection: "remote" },
    { id: "remoteHosts", label: "远端主机", description: "SSH 主机连接", settingsSection: "remoteHosts" },
    { id: "remoteBots", label: "远端 Bot 实例", description: "部署与运行状态", settingsSection: "remoteBots" },
    { id: "pwa", label: "手机端与通知", description: "PWA、推送与锁屏通知", settingsSection: "pwa" },
  ],
};

const CAPABILITY_ITEMS: ContextNavGroup[] = [
  {
    items: [
      { id: "capabilities", label: "能力总览", page: "capabilities", overview: true },
      { id: "skills", label: "Skills", description: "安装、扫描目录与启用状态", page: "skills" },
      { id: "mcp", label: "MCP", description: "MCP server 与连接配置", page: "mcp" },
      { id: "connectors", label: "连接器", description: "外部服务连接与授权", page: "connectors" },
      { id: "plugins", label: "插件", description: "扩展与运行时插件", page: "plugins" },
      { id: "templates", label: "模板", description: "Bot 与部署模板", settingsSection: "templates" },
    ],
  },
];

const LIBRARY_ITEMS: ContextNavGroup[] = [
  {
    items: [
      { id: "library", label: "资源库总览", page: "library", overview: true },
      { id: "knowledge", label: "知识库", description: "当前 Bot 的长期知识文档", page: "knowledge" },
      { id: "memory", label: "记忆", description: "长期事实、MEMORY 与时间线", page: "memory" },
      { id: "vault", label: "保管库", description: "密钥、Token 与账号信息", page: "vault" },
      { id: "workspace", label: "产物与工作区", description: "在右侧打开工作区", action: "workspace" },
    ],
  },
];

const ROUTINE_ITEMS: ContextNavGroup[] = [
  {
    items: [
      { id: "routines", label: "例行总览", page: "routines", overview: true },
      { id: "scheduled", label: "定时任务", description: "按计划自动执行", page: "scheduled" },
      { id: "workflows", label: "工作流", description: "多步骤任务编排", page: "workflows" },
      { id: "inbox", label: "收件箱", description: "主动建议与待处理消息", settingsSection: "inbox" },
    ],
  },
];

export const CONTEXT_NAV: Partial<Record<NavDestination, ContextNavGroup[]>> = {
  connections: [
    {
      items: [
        { id: "friends", label: "好友与私聊", description: "好友、分组与私聊", page: "connections", overview: true },
      ],
    },
    CONNECTION_SETTINGS,
  ],
  capabilities: CAPABILITY_ITEMS,
  library: LIBRARY_ITEMS,
  routines: ROUTINE_ITEMS,
};
