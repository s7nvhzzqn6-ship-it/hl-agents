/**
 * 路由核心：与框架无关的纯函数（解析/序列化 hash）。
 * 单独放 .ts 便于 node:test 直接加载（测试运行器不处理 .tsx）。
 */
export type DialogKey = "settings" | "botSettings" | "history" | "search";
export type PanelKey = "workspace" | "artifact" | "browser";

export interface RouteView {
  /** 整屏能力页；null 表示对话主页 */
  page: string | null;
  dialog: DialogKey | null;
  /** 弹窗参数：settings=分区 / botSettings=botId / history=turnId */
  dialogArg?: string;
  /** 弹窗次级参数：botSettings 的 tab */
  dialogTab?: string;
  panel: PanelKey | null;
  /** 面板内部标签（如 workspace 的 review/files/desktop） */
  panelTab?: string;
  /** 页内聚焦条目（记忆页用：#?p=memory&a=library&f=fact-xxx） */
  focus?: string;
}

/** 把 hash（形如 "#?p=knowledge&d=settings&a=general&pn=workspace&pt=review"）解析为视图。 */
export const EMPTY_ROUTE: RouteView = { page: null, dialog: null, panel: null };

export function parseHash(hash: string): RouteView {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const q = raw.startsWith("?") ? raw.slice(1) : raw;
  const params = new URLSearchParams(q);
  const page = params.get("p") || null;
  const dialogRaw = params.get("d");
  const dialog = isDialog(dialogRaw) ? dialogRaw : null;
  const panelRaw = params.get("pn");
  const panel = isPanel(panelRaw) ? panelRaw : null;
  return {
    page,
    dialog,
    dialogArg: params.get("a") ?? undefined,
    dialogTab: params.get("dt") ?? undefined,
    panel,
    panelTab: params.get("pt") ?? undefined,
    ...(params.get("f") ? { focus: params.get("f")! } : {}),
  };
}

/** 把视图序列化为 hash。空视图返回 "#/"，保证 URL 始终干净。 */
export function serializeRoute(view: RouteView): string {
  const params = new URLSearchParams();
  if (view.page) params.set("p", view.page);
  if (view.dialog) params.set("d", view.dialog);
  if (view.dialogArg) params.set("a", view.dialogArg);
  if (view.dialogTab) params.set("dt", view.dialogTab);
  if (view.panel) params.set("pn", view.panel);
  if (view.panelTab) params.set("pt", view.panelTab);
  if (view.focus) params.set("f", view.focus);
  const q = params.toString();
  return q ? "#?" + q : "#/";
}

function isDialog(value: string | null): value is DialogKey {
  return value === "settings" || value === "botSettings" || value === "history" || value === "search";
}
function isPanel(value: string | null): value is PanelKey {
  return value === "workspace" || value === "artifact" || value === "browser";
}
