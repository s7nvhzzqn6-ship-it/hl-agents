import type { RunEvent } from "@hl/agent-core";
import type { Usage } from "@hl/ai";

/** 从 index.ts 拆出的connector 契约（纯类型/运行时值按域分组）。 */

export type ConnectorKind = "windows-notify" | "stdio";
export type ConnectorState = "connected" | "disconnected" | "error" | "disabled";
export type ConnectorSourceKind = "github" | "git" | "archive" | "file" | "local" | "imported";

export interface ConnectorSourceView {
  kind: ConnectorSourceKind;
  url: string;
  ref?: string;
  subdir?: string;
}

export interface ConnectorToolView {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: "read" | "write" | "destructive";
  idempotent: boolean;
  /** 包作者声明的触发提示，注入 system prompt；没有就不注入 */
  hint?: string;
}

export interface ConnectorRuntimeView {
  type: "notify" | "stdio";
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface ConnectorVersionView {
  contentHash?: string;
  commit?: string;
}

export interface ConnectorUpdateView {
  id: string;
  current: ConnectorVersionView;
  latest: ConnectorVersionView;
  changed: boolean;
  error?: string;
}

/** 连接器管理页展示的包信息；token 只在全局管理页返回 */
export interface ConnectorView {
  id: string;
  kind: ConnectorKind;
  name: string;
  title: string;
  description: string;
  version: string;
  origin: "managed" | "local";
  enabled: boolean;
  trusted: boolean;
  state: ConnectorState;
  tools: ConnectorToolView[];
  runtime?: ConnectorRuntimeView;
  bridge?: { script?: string; platform?: string };
  source: ConnectorSourceView;
  lastSeenAt?: string;
  machine?: string;
  lastError?: string;
  token?: string;
  /** 该连接器被多少个 Bot 启用 */
  botCount: number;
}

/** 每 Bot 可选择的 MCP server（只含全局启用的） */
export type WechatStateStatus =
  | "disabled"
  | "unbound"
  | "connecting"
  | "connected"
  | "expired"
  | "error";

export interface WechatStatusView {
  enabled: boolean;
  botId: string;
  attachments: boolean;
  /** 是否把一个 Turn 的回复按段落拆成多条消息 */
  splitReplies: boolean;
  status: WechatStateStatus;
  botName?: string;
  accountId?: string;
  userId?: string;
  lastError?: string;
}

export interface WechatQrStart {
  qrcode: string;
  qrcodeImgContent: string;
}

