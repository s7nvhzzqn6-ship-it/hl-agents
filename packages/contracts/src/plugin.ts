/** 应用型插件（v2）对外视图契约；宿主、客户端与前端共用。 */

export type PluginRuntimeStatus = "stopped" | "starting" | "ready" | "restarting" | "failed";

export type PluginKind = "builtin" | "external" | "legacy";

export type PluginUiMode = "component" | "iframe";

export interface PluginUiView {
  mode: PluginUiMode;
  title?: string;
  entry?: string;
}

export type PluginStoppedReason = "idle" | "manual";

export interface PluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
  kind: PluginKind;
  trusted: boolean;
  /** 全局启用/停用（v2 内置/外置插件）；停用后不注入工具、不可打开、进程停止 */
  disabled: boolean;
  enabledFor: string[];
  tools: string[];
  uiApi: string[];
  hasUi: boolean;
  ui?: PluginUiView;
  status: PluginRuntimeStatus;
  runtimeError?: string;
  error?: string;
  /** 最近一次停止原因：空闲自动停止或手动停止 */
  stoppedReason?: PluginStoppedReason;
  /** 运行中进程 PID（仅 v2 插件运行时提供） */
  pid?: number;
  /** 进程常驻内存（MB，best-effort，宿主按平台读取并缓存） */
  rssMb?: number;
  /** 最后一次用户活动时间（毫秒时间戳） */
  lastActivityAt?: number;
  /** 空闲自动停止阈值（毫秒；0 表示关闭） */
  idleTimeoutMs?: number;
}

export interface PluginRpcResult<T = unknown> {
  ok: true;
  result: T;
}

export interface PluginLeaseResult {
  leaseId: string;
  ttlMs: number;
}

export interface PluginLeaseRequest {
  action: "acquire" | "renew" | "release";
  leaseId?: string;
}
