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
}

export const PAGE_CAPABILITIES = [
  // Hermes 式一级导航页
  { key: "today", label: "今天", loader: () => import("./pages/today-page.tsx") },
  { key: "agents", label: "我的助理", loader: () => import("./pages/agents-page.tsx") },
  { key: "agent", label: "助理概览", loader: () => import("./pages/agent-overview-page.tsx") },
  { key: "agentSettings", label: "助理配置", loader: () => import("../bot-settings-dialog.tsx") },
  { key: "connections", label: "好友与私聊", loader: () => import("./pages/connections-page.tsx") },
  { key: "gateway", label: "Gateway 账号", loader: () => import("./pages/connection-page.tsx") },
  { key: "pwa", label: "手机端与通知", loader: () => import("./pages/connection-page.tsx") },
  { key: "remoteHosts", label: "远端主机 (SSH)", loader: () => import("./pages/connection-page.tsx") },
  { key: "remoteBots", label: "远端 Bot 实例", loader: () => import("./pages/connection-page.tsx") },
  { key: "capabilities", label: "能力", loader: () => import("./pages/capabilities-page.tsx") },
  { key: "templates", label: "模板", loader: () => import("./pages/templates-page.tsx") },
  { key: "library", label: "资源库", loader: () => import("./pages/library-page.tsx") },
  { key: "documents", label: "文档", loader: () => import("./pages/documents-page.tsx") },
  { key: "sites", label: "站点与手册", loader: () => import("./pages/sites-page.tsx") },
  { key: "routines", label: "例行任务", loader: () => import("./pages/routines-page.tsx") },
  { key: "webjobs", label: "网页任务", loader: () => import("./pages/web-jobs-page.tsx") },
  { key: "inbox", label: "收件箱", loader: () => import("./pages/inbox-page.tsx") },
  { key: "settings", label: "设置", loader: () => import("../global-settings-dialog.tsx") },
  // 原有能力页
  { key: "knowledge", label: "知识库", loader: () => import("../knowledge-panel.tsx") },
  { key: "memory", label: "记忆", loader: () => import("../memory-panel.tsx") },
  { key: "vault", label: "保管库", loader: () => import("../vault-panel.tsx") },
  { key: "skills", label: "Skills", loader: () => import("../skills-panel.tsx") },
  { key: "mcp", label: "MCP", loader: () => import("../mcp-panel.tsx") },
  { key: "connectors", label: "连接器", loader: () => import("../connectors-panel.tsx") },
  { key: "scheduled", label: "定时任务", loader: () => import("../scheduled-tasks-panel.tsx") },
  { key: "workflows", label: "工作流", loader: () => import("../workflows-panel.tsx") },
  { key: "plugins", label: "插件", loader: () => import("../plugins-panel.tsx") },
] as const satisfies readonly PageCapability[];

export type RegisteredPageKey = (typeof PAGE_CAPABILITIES)[number]["key"];
