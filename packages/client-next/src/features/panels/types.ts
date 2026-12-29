export const SIDE_PANEL_KINDS = [
  "workspace",
  "artifact",
  "browser",
  "terminal",
  "remote-desktop",
] as const;

export type SidePanelKind = (typeof SIDE_PANEL_KINDS)[number];

export const SIDE_PANEL_LABELS: Record<SidePanelKind, string> = {
  workspace: "工作区",
  artifact: "产物",
  browser: "浏览器",
  terminal: "终端",
  "remote-desktop": "远程桌面",
};

export const SIDE_PANEL_MIN_WIDTH = 320;
export const SIDE_PANEL_MAX_WIDTH = 1100;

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

export function panelWidthKey(botId: string | null | undefined, kind: SidePanelKind): string {
  return `hl.next.panel.width.${botId || "default"}.${kind}`;
}

export function defaultPanelWidth(kind: SidePanelKind): number {
  return DEFAULT_WIDTHS[kind];
}

export function clampPanelWidth(kind: SidePanelKind, value: number): number {
  if (!Number.isFinite(value)) return defaultPanelWidth(kind);
  return Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(SIDE_PANEL_MAX_WIDTH, Math.round(value)));
}

export function readPanelWidth(botId: string | null | undefined, kind: SidePanelKind): number {
  try {
    const raw = localStorage.getItem(panelWidthKey(botId, kind));
    if (!raw) return defaultPanelWidth(kind);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return defaultPanelWidth(kind);
    return clampPanelWidth(kind, parsed);
  } catch {
    return defaultPanelWidth(kind);
  }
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
