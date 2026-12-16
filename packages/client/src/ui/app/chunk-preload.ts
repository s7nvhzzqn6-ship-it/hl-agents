/**
 * 面板 chunk 的集中登记处：React.lazy 与预取共用同一份 loader。
 * 悬停/聚焦先取一次、登录后空闲再补齐，点开时模块已在缓存里，
 * 不会因为 import 未完成而闪过整页占位。
 */
export type PageKey =
  | "knowledge"
  | "memory"
  | "vault"
  | "skills"
  | "mcp"
  | "connectors"
  | "scheduled"
  | "workflows";

export type DialogKey = "settings" | "botSettings";

export type PanelKey = "workspace" | "artifact" | "browser";

export const pageChunks = {
  knowledge: () => import("../knowledge-panel.tsx"),
  memory: () => import("../memory-panel.tsx"),
  vault: () => import("../vault-panel.tsx"),
  skills: () => import("../skills-panel.tsx"),
  mcp: () => import("../mcp-panel.tsx"),
  connectors: () => import("../connectors-panel.tsx"),
  scheduled: () => import("../scheduled-tasks-panel.tsx"),
  workflows: () => import("../workflows-panel.tsx"),
} satisfies Record<PageKey, () => Promise<unknown>>;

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
    pageChunks.skills,
    pageChunks.connectors,
    pageChunks.mcp,
    pageChunks.vault,
    pageChunks.knowledge,
    pageChunks.memory,
    pageChunks.scheduled,
    pageChunks.workflows,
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
