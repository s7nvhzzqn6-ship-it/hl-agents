import { Home, Puzzle } from "lucide-react";
import type {
  PluginKind,
  PluginLeaseResult,
  PluginRuntimeStatus,
  PluginStoppedReason,
  PluginView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Badge, type BadgeProps } from "../../ui/kit/index.ts";

/** 插件列表查询 key：列表页、宿主页与事件失效统一使用 ["plugins"]。 */
export const PLUGINS_KEY = ["plugins"] as const;

export type PluginListData = { plugins: PluginView[] };

/**
 * 应用型插件（v2）客户端 API 契约：与 packages/client/src/core/api.ts 的签名一致。
 * 统一收口后，页面与 Bridge 只依赖这一份契约。
 */
export interface PluginApi {
  pluginList(): Promise<PluginListData>;
  pluginInstall(input: Record<string, unknown>): Promise<PluginListData>;
  pluginUninstall(id: string): Promise<PluginListData>;
  pluginSetTrusted(id: string, trusted: boolean): Promise<PluginListData>;
  pluginSetEnabled(id: string, botId: string, enabled: boolean): Promise<PluginListData>;
  pluginSetGlobalEnabled(id: string, enabled: boolean): Promise<PluginListData>;
  pluginRpc<T = unknown>(id: string, method: string, params?: unknown): Promise<{ ok: true; result: T }>;
  pluginRestart(id: string): Promise<PluginListData>;
  pluginStop(id: string): Promise<PluginListData>;
  pluginLease(
    id: string,
    action: "acquire" | "renew" | "release",
    leaseId?: string,
  ): Promise<PluginLeaseResult | { ok: true }>;
  pluginLogs(id: string): Promise<{ logs: string[] }>;
}

export const pluginApi = api as unknown as PluginApi;

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败";
}

export const KIND_LABEL: Record<PluginKind, string> = {
  builtin: "内置",
  external: "外置",
  legacy: "工具",
};

type BadgeTone = NonNullable<BadgeProps["tone"]>;

export const STATUS_META: Record<PluginRuntimeStatus, { label: string; tone: BadgeTone }> = {
  ready: { label: "运行中", tone: "success" },
  starting: { label: "启动中", tone: "info" },
  restarting: { label: "重启中", tone: "warning" },
  failed: { label: "失败", tone: "danger" },
  stopped: { label: "已停止", tone: "neutral" },
};

export const STOPPED_REASON_LABEL: Record<PluginStoppedReason, string> = {
  idle: "空闲自动停止",
  manual: "手动停止",
};

export function stoppedReasonLabel(reason: PluginStoppedReason | undefined): string | null {
  if (!reason) return null;
  return STOPPED_REASON_LABEL[reason] ?? null;
}

/** 运行内存展示：`45 MB`；未知时返回 null。 */
export function formatRssMb(rssMb: number | undefined): string | null {
  if (rssMb === undefined || !Number.isFinite(rssMb)) return null;
  return `${Math.round(rssMb)} MB`;
}

/** 插件图标 token → lucide 图标；未知 token 回退到 Puzzle。 */
export function PluginIcon({ token, size = 16 }: { token?: string; size?: number }) {
  if (token === "home") return <Home size={size} />;
  return <Puzzle size={size} />;
}

export function PluginStatusBadge({ status }: { status: PluginRuntimeStatus }) {
  const meta = STATUS_META[status] ?? STATUS_META.stopped;
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export function pluginDisplayName(plugin: PluginView): string {
  return plugin.name || plugin.id;
}
