export const SIDE_PANEL_KINDS = [
  "workspace",
  "artifact",
  "browser",
  "terminal",
  "remote-desktop",
] as const;

export type SidePanelKind = (typeof SIDE_PANEL_KINDS)[number];
/** 右侧边栏标签类型：new 为尚未选择面板类型的空标签（旧版「新建」标签）。 */
export type SidePanelTabKind = SidePanelKind | "new";

export const SIDE_PANEL_LABELS: Record<SidePanelTabKind, string> = {
  workspace: "文件",
  artifact: "产物",
  browser: "浏览器",
  terminal: "终端",
  "remote-desktop": "远程桌面",
  new: "新建",
};

export interface NewPanelOption {
  kind: SidePanelKind;
  title: string;
  description: string;
}

/** 「新建」标签里的面板类型选择（顺序对应旧版工作区：文件/终端/浏览器/产物/远程桌面）。 */
export const NEW_PANEL_OPTIONS: NewPanelOption[] = [
  { kind: "workspace", title: "文件", description: "浏览工作区文件、Git 改动与文件预览" },
  { kind: "terminal", title: "终端", description: "交互式命令行与远端会话" },
  { kind: "browser", title: "浏览器", description: "预览网页、浏览器空间与站点账号" },
  { kind: "artifact", title: "产物", description: "查看对话生成的文件与下载" },
  { kind: "remote-desktop", title: "远程桌面", description: "查看并接管远端桌面" },
];

export const SIDE_PANEL_MIN_WIDTH = 320;
export const SIDE_PANEL_MAX_WIDTH = 1100;
export const DEFAULT_SIDEBAR_RATIO = 0.58;
/** 旧版右侧工作区的统一宽度偏好键（现在用于无新键时的兼容读取）。 */
export const LEGACY_WORKSPACE_WIDTH_KEY = "hl.workspace.panel.width";
export const LEGACY_WORKSPACE_WIDTH_RATIO_KEY = "hl.workspace.panel.widthRatio";

const DEFAULT_WIDTHS: Record<SidePanelKind, number> = {
  workspace: 640,
  artifact: 560,
  browser: 520,
  terminal: 500,
  "remote-desktop": 640,
};

/** 产物/文件面板通用的轻量文件引用；兼容旧 ArtifactRef 形状。 */
export interface ArtifactFileItem {
  path: string;
  name?: string;
  size?: number;
  /** 可选的现成预览/下载地址；缺省时按 botId + path 推导工作区地址。 */
  url?: string;
  /** 可选的产物类型提示（image / html / pdf / markdown / text ...）。 */
  kind?: string;
}

export interface SidePanelPayload {
  path?: string;
  name?: string;
  files?: ArtifactFileItem[];
  url?: string;
  [key: string]: unknown;
}

/** 右侧边栏中的一个标签。 */
export interface SidePanelTab {
  id: string;
  kind: SidePanelTabKind;
  title: string;
  payload?: SidePanelPayload | null;
}

export function panelWidthKey(botId: string | null | undefined, kind: SidePanelKind): string {
  return `hl.next.panel.width.${botId || "default"}.${kind}`;
}

/** 每个 Bot 的右侧边栏标签状态（sessionStorage，刷新/切页返回时恢复）。 */
export function sidebarStateKey(botId: string | null | undefined): string {
  return `hl.next.panel.state.${botId || "default"}`;
}

function estimatedAvailableWidth(): number {
  if (typeof window === "undefined") return 1280;
  let collapsed = false;
  try {
    collapsed = localStorage.getItem("hl.ui.sidebarCollapsed") === "1";
  } catch {
    // 隐私模式下按展开侧栏估算
  }
  return Math.max(600, window.innerWidth - (collapsed ? 0 : 268));
}

export function defaultPanelWidth(kind: SidePanelKind, availableWidth?: number): number {
  if (kind === "workspace") {
    const available =
      availableWidth && availableWidth > 0 ? availableWidth : estimatedAvailableWidth();
    return clampPanelWidth("workspace", Math.round(available * DEFAULT_SIDEBAR_RATIO));
  }
  return DEFAULT_WIDTHS[kind];
}

export function clampPanelWidth(kind: SidePanelKind, value: number): number {
  if (!Number.isFinite(value)) return defaultPanelWidth(kind);
  return Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(SIDE_PANEL_MAX_WIDTH, Math.round(value)));
}

function readLegacyWorkspaceWidth(availableWidth?: number): number | null {
  try {
    const available =
      availableWidth && availableWidth > 0 ? availableWidth : estimatedAvailableWidth();
    const rawRatio = localStorage.getItem(LEGACY_WORKSPACE_WIDTH_RATIO_KEY);
    if (rawRatio) {
      const ratio = Number(rawRatio);
      if (Number.isFinite(ratio) && ratio > 0) {
        const clampedRatio = Math.max(0.15, Math.min(0.85, ratio));
        return clampPanelWidth("workspace", Math.round(available * clampedRatio));
      }
    }
    const rawWidth = localStorage.getItem(LEGACY_WORKSPACE_WIDTH_KEY);
    if (rawWidth) {
      const legacy = Number(rawWidth);
      if (Number.isFinite(legacy) && legacy > 0) return clampPanelWidth("workspace", legacy);
    }
  } catch {
    // 存储不可用时回退默认宽度
  }
  return null;
}

export function readPanelWidth(
  botId: string | null | undefined,
  kind: SidePanelKind,
  availableWidth?: number,
): number {
  try {
    const raw = localStorage.getItem(panelWidthKey(botId, kind));
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) return clampPanelWidth(kind, parsed);
    }
    if (kind === "workspace") {
      const legacy = readLegacyWorkspaceWidth(availableWidth);
      if (legacy !== null) return legacy;
    }
  } catch {
    // 存储不可用时回退默认宽度
  }
  return defaultPanelWidth(kind, availableWidth);
}

export function writePanelWidth(
  botId: string | null | undefined,
  kind: SidePanelKind,
  value: number,
): void {
  try {
    localStorage.setItem(panelWidthKey(botId, kind), String(clampPanelWidth(kind, value)));
  } catch {
    // 存储不可用时仅保留本次会话宽度
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败";
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function baseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

/** 仅允许 http/https 外链，防止 javascript:/data: 注入。 */
export function safeHttpUrl(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** 允许站内相对路径（/api/...）或 http/https 绝对地址。 */
export function safeResourceUrl(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  return safeHttpUrl(trimmed);
}
