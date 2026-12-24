/**
 * 面板 chunk 的集中登记处：React.lazy 与预取共用同一份 loader。
 * 悬停/聚焦先取一次、登录后空闲再补齐，点开时模块已在缓存里，
 * 不会因为 import 未完成而闪过整页占位。
 *
 * PageKey 与预热队列由 app/capability-registry.ts 派生；
 * pageChunks 显式声明以保留精确模块类型（供 App.tsx 的 lazy 组件推断），
 * 并由 satisfies 校验与注册表始终同步。
 */
import { PAGE_CAPABILITIES, type RegisteredPageKey } from "./capability-registry.ts";

export type PageKey = RegisteredPageKey;

export type DialogKey = "settings" | "botSettings";

export type PanelKey = "workspace" | "artifact" | "browser";

export const pageChunks = {
  agents: () => import("./pages/agents-page.tsx"),
  agent: () => import("./pages/agent-overview-page.tsx"),
  agentSettings: () => import("../bot-settings-dialog.tsx"),
  connections: () => import("./pages/connections-page.tsx"),
  gateway: () => import("./pages/connection-page.tsx"),
  wechat: () => import("./pages/connection-page.tsx"),
  pwa: () => import("./pages/connection-page.tsx"),
  remote: () => import("./pages/connection-page.tsx"),
  remoteHosts: () => import("./pages/connection-page.tsx"),
  remoteBots: () => import("./pages/connection-page.tsx"),
  capabilities: () => import("./pages/capabilities-page.tsx"),
  templates: () => import("./pages/templates-page.tsx"),
  library: () => import("./pages/library-page.tsx"),
  routines: () => import("./pages/routines-page.tsx"),
  inbox: () => import("./pages/inbox-page.tsx"),
  settings: () => import("../global-settings-dialog.tsx"),
  knowledge: () => import("../knowledge-panel.tsx"),
  memory: () => import("../memory-panel.tsx"),
  vault: () => import("../vault-panel.tsx"),
  skills: () => import("../skills-panel.tsx"),
  mcp: () => import("../mcp-panel.tsx"),
  connectors: () => import("../connectors-panel.tsx"),
  scheduled: () => import("../scheduled-tasks-panel.tsx"),
  workflows: () => import("../workflows-panel.tsx"),
  plugins: () => import("../plugins-panel.tsx"),
} satisfies Record<RegisteredPageKey, () => Promise<unknown>>;

export const dialogChunks = {
  settings: () => import("../global-settings-dialog.tsx"),
  botSettings: () => import("../bot-settings-dialog.tsx"),
} satisfies Record<DialogKey, () => Promise<unknown>>;

export const panelChunks = {
  workspace: () => import("../WorkspacePanel.tsx"),
  artifact: () => import("../ArtifactPanel.tsx"),
  browser: () => import("../BrowserPanel.tsx"),
} satisfies Record<PanelKey, () => Promise<unknown>>;

/** 预热单个页面（pointerenter / focus 时调用，重复调用命中模块缓存） */
export function preloadPage(key: PageKey): Promise<unknown> {
  return pageChunks[key]();
}

/** 预热单个弹窗 */
export function preloadDialog(key: DialogKey): Promise<unknown> {
  return dialogChunks[key]();
}

/** 预热右侧重面板（含终端/产物渲染器） */
export function preloadPanel(key: PanelKey): Promise<unknown> {
  return panelChunks[key]();
}

let cancelWarmup: (() => void) | null = null;

/**
 * 登录后空闲预热：先取设置入口能直接点到的几个面板，再按顺序补齐其余页面。
 * 串行 + 小间隔，避免和首屏请求抢带宽。返回取消函数。
 */
export function preloadUiChunks(delayMs = 600): () => void {
  if (cancelWarmup) return cancelWarmup;
  let cancelled = false;
  let timer = 0;
  const queue: Array<() => Promise<unknown>> = [
    dialogChunks.settings,
    dialogChunks.botSettings,
    ...PAGE_CAPABILITIES.filter((cap) => cap.preload).map((cap) => cap.loader),
    panelChunks.artifact,
    panelChunks.workspace,
  ];
  const next = (): void => {
    if (cancelled) return;
    const job = queue.shift();
    if (!job) {
      cancelWarmup = null;
      return;
    }
    void job()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) timer = window.setTimeout(next, 80);
      });
  };
  timer = window.setTimeout(next, delayMs);
  cancelWarmup = () => {
    cancelled = true;
    window.clearTimeout(timer);
    cancelWarmup = null;
  };
  return cancelWarmup;
}