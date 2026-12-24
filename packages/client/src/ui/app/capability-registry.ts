/**
 * 前端能力页注册表。
 *
 * 新增一个整屏能力页，需在两处登记：
 *   - 这里加一项（PageKey 与预热队列从本表派生）
 *   - chunk-preload.ts 的 pageChunks 加同名 loader（satisfies 会强制两处同步）
 * 组件本体仍由 React.lazy 按需加载；这里只登记"懒加载入口 + 展示元数据"，
 * 不引入实际组件，避免首屏把能力页代码打进主包。
 */
export interface PageCapability {
  key: string;
  label: string;
  /** 动态 import 指向的模块；模块导出具名 Page 组件（如 XxxPage） */
  loader: () => Promise<unknown>;
  /** 是否加入登录后空闲预热队列 */
  preload?: boolean;
}

export const PAGE_CAPABILITIES = [
  // Hermes 式一级导航页
  { key: "agents", label: "智能体", loader: () => import("./pages/agents-page.tsx"), preload: true },
  { key: "agent", label: "Agent 概览", loader: () => import("./pages/agent-overview-page.tsx"), preload: false },
  { key: "agentSettings", label: "Agent 配置", loader: () => import("../bot-settings-dialog.tsx"), preload: false },
  { key: "connections", label: "好友与私聊", loader: () => import("./pages/connections-page.tsx"), preload: false },
  { key: "gateway", label: "Gateway 账号", loader: () => import("./pages/connection-page.tsx"), preload: false },
  { key: "wechat", label: "个人微信", loader: () => import("./pages/connection-page.tsx"), preload: false },
  { key: "pwa", label: "手机端与通知", loader: () => import("./pages/connection-page.tsx"), preload: false },
  { key: "remote", label: "远程连接", loader: () => import("./pages/connection-page.tsx"), preload: false },
  { key: "remoteHosts", label: "远端主机 (SSH)", loader: () => import("./pages/connection-page.tsx"), preload: false },
  { key: "remoteBots", label: "远端 Bot 实例", loader: () => import("./pages/connection-page.tsx"), preload: false },
  { key: "capabilities", label: "能力", loader: () => import("./pages/capabilities-page.tsx"), preload: true },
  { key: "templates", label: "模板", loader: () => import("./pages/templates-page.tsx"), preload: true },
  { key: "library", label: "资源库", loader: () => import("./pages/library-page.tsx"), preload: true },
  { key: "routines", label: "例行任务", loader: () => import("./pages/routines-page.tsx"), preload: true },
  { key: "inbox", label: "收件箱", loader: () => import("./pages/inbox-page.tsx"), preload: false },
  { key: "settings", label: "设置", loader: () => import("../global-settings-dialog.tsx"), preload: true },
  // 原有能力页
  { key: "knowledge", label: "知识库", loader: () => import("../knowledge-panel.tsx"), preload: false },
  { key: "memory", label: "记忆", loader: () => import("../memory-panel.tsx"), preload: false },
  { key: "vault", label: "保管库", loader: () => import("../vault-panel.tsx"), preload: true },
  { key: "skills", label: "Skills", loader: () => import("../skills-panel.tsx"), preload: true },
  { key: "mcp", label: "MCP", loader: () => import("../mcp-panel.tsx"), preload: true },
  { key: "connectors", label: "连接器", loader: () => import("../connectors-panel.tsx"), preload: true },
  { key: "scheduled", label: "定时任务", loader: () => import("../scheduled-tasks-panel.tsx"), preload: false },
  { key: "workflows", label: "工作流", loader: () => import("../workflows-panel.tsx"), preload: false },
  { key: "plugins", label: "插件", loader: () => import("../plugins-panel.tsx"), preload: false },
] as const satisfies readonly PageCapability[];

export type RegisteredPageKey = (typeof PAGE_CAPABILITIES)[number]["key"];

/** 按 key 取登记项 */
export function pageCapability(key: string): PageCapability | undefined {
  return PAGE_CAPABILITIES.find((cap) => cap.key === key);
}
