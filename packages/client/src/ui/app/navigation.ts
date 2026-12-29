/**
 * 七区导航与各分区侧栏配置。
 *
 * 旧的「能力页」仍以 page hash 深链访问（#?p=skills 等），
 * 新壳只负责把它们归入 Hermes 式的一级导航与分组侧栏。
 * 分区侧栏只导航到本分区页面或执行动作，不再借道全局设置。
 */
import type { PageKey } from "./chunk-preload.ts";

export type NavDestination =
  | "chats"
  | "today"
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
  { id: "today", label: "今天", description: "等你决定、在跟进与助理简报" },
  { id: "agents", label: "我的助理", description: "主助理与专长助理、能力与配置" },
  { id: "connections", label: "连接", description: "远端节点与连接配置" },
  { id: "capabilities", label: "能力", description: "技能、MCP、连接器与插件" },
  { id: "library", label: "资源库", description: "知识、记忆、保管库与产物" },
  { id: "routines", label: "例行任务", description: "定时任务、工作流与任务中心" },
  { id: "settings", label: "设置", description: "外观、模型、系统与数据" },
];

export const DESTINATION_LABEL: Record<NavDestination, string> = Object.fromEntries(
  NAV_DESTINATIONS.map((entry) => [entry.id, entry.label]),
) as Record<NavDestination, string>;

export const PAGE_LABELS: Record<PageKey, string> = {
  today: "今天",
  agents: "我的助理",
  agent: "助理概览",
  agentSettings: "助理配置",
  connections: "好友与私聊",
  gateway: "Gateway 账号",
  pwa: "手机端与通知",
  remoteHosts: "远端主机 (SSH)",
  remoteBots: "远端 Bot 实例",
  capabilities: "能力总览",
  templates: "模板",
  skills: "Skills",
  mcp: "MCP",
  connectors: "连接器",
  plugins: "插件",
  library: "资源库总览",
  knowledge: "知识库",
  memory: "记忆",
  documents: "文档",
  vault: "保管库",
  sites: "站点与手册",
  routines: "例行任务总览",
  scheduled: "定时任务",
  workflows: "工作流",
  webjobs: "网页任务",
  inbox: "收件箱",
  settings: "设置",
};

export function pageLabel(page: PageKey | null): string | null {
  return page ? PAGE_LABELS[page] : null;
}

const CONNECTION_PAGES = new Set<PageKey>([
  "connections",
  "gateway",
  "pwa",
  "remoteHosts",
  "remoteBots",
]);

const CAPABILITY_PAGES = new Set<PageKey>([
  "capabilities",
  "templates",
  "skills",
  "mcp",
  "connectors",
  "plugins",
]);

const LIBRARY_PAGES = new Set<PageKey>([
  "library",
  "knowledge",
  "memory",
  "documents",
  "vault",
  "sites",
]);

const ROUTINE_PAGES = new Set<PageKey>([
  "routines",
  "scheduled",
  "workflows",
  "webjobs",
  "inbox",
]);

export function destinationOfPage(page: PageKey | null): NavDestination {
  if (!page) return "chats";
  if (page === "today") return "today";
  if (page === "agents" || page === "agent" || page === "agentSettings") return "agents";
  if (CONNECTION_PAGES.has(page)) return "connections";
  if (CAPABILITY_PAGES.has(page)) return "capabilities";
  if (LIBRARY_PAGES.has(page)) return "library";
  if (ROUTINE_PAGES.has(page)) return "routines";
  if (page === "settings") return "settings";
  return "chats";
}

/** 旧 `settings&a=...` 深链重定向到新的一级分区页面。 */
export const LEGACY_SETTINGS_PAGE_REDIRECT: Record<string, PageKey> = {
  vault: "vault",
  skills: "skills",
  mcp: "mcp",
  connectors: "connectors",
  inbox: "inbox",
  templates: "templates",
  gateway: "gateway",
  pwa: "pwa",
  remoteHosts: "remoteHosts",
  remoteBots: "remoteBots",
};

export interface ContextNavItem {
  id: string;
  label: string;
  description?: string;
  /** 打开本分区页面 */
  page?: PageKey;
  /** 特殊动作：打开右侧工作区 */
  action?: "workspace";
  /** 是否是该分区的总览入口 */
  overview?: boolean;
}

export interface ContextNavGroup {
  label?: string;
  items: ContextNavItem[];
}

const CONNECTION_ITEMS: ContextNavGroup[] = [
  {
    items: [
      { id: "friends", label: "好友与私聊", description: "好友、分组与私聊", page: "connections", overview: true },
    ],
  },
  {
    label: "账号与通道",
    items: [
      { id: "gateway", label: "Gateway 账号", description: "地址、证书与 Host 绑定", page: "gateway" },
      { id: "pwa", label: "手机端与通知", description: "PWA、推送与锁屏通知", page: "pwa" },
    ],
  },
  {
    label: "远程与节点",
    items: [
      { id: "remoteHosts", label: "远端主机", description: "SSH 主机连接", page: "remoteHosts" },
      { id: "remoteBots", label: "远端 Bot 实例", description: "部署与运行状态", page: "remoteBots" },
    ],
  },
];

const CAPABILITY_ITEMS: ContextNavGroup[] = [
  {
    items: [
      { id: "capabilities", label: "能力总览", page: "capabilities", overview: true },
      { id: "skills", label: "Skills", description: "安装、扫描目录与启用状态", page: "skills" },
      { id: "mcp", label: "MCP", description: "MCP server 与连接配置", page: "mcp" },
      { id: "connectors", label: "连接器", description: "外部服务连接与授权", page: "connectors" },
      { id: "plugins", label: "插件", description: "扩展与运行时插件", page: "plugins" },
      { id: "templates", label: "模板", description: "Bot 与部署模板", page: "templates" },
    ],
  },
];

const LIBRARY_ITEMS: ContextNavGroup[] = [
  {
    items: [
      { id: "library", label: "资源库总览", page: "library", overview: true },
      { id: "knowledge", label: "知识库", description: "当前 Bot 的长期知识文档", page: "knowledge" },
      { id: "memory", label: "记忆", description: "长期事实、每日记录与时间线", page: "memory" },
      { id: "documents", label: "文档", description: "Word/Excel/PDF/Markdown 文档与版本", page: "documents" },
      { id: "vault", label: "保管库", description: "密钥、Token 与账号凭据", page: "vault" },
      { id: "sites", label: "站点与手册", description: "站点账号引用与操作手册", page: "sites" },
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
      { id: "webjobs", label: "网页任务", description: "多步网页操作与人工接管", page: "webjobs" },
      { id: "inbox", label: "收件箱", description: "主动建议与待处理消息", page: "inbox" },
    ],
  },
];

export const CONTEXT_NAV: Partial<Record<NavDestination, ContextNavGroup[]>> = {
  connections: CONNECTION_ITEMS,
  capabilities: CAPABILITY_ITEMS,
  library: LIBRARY_ITEMS,
  routines: ROUTINE_ITEMS,
};
