/** 应用型插件（v2）对外视图契约；宿主、客户端与前端共用。 */

export type PluginRuntimeStatus = "stopped" | "starting" | "ready" | "restarting" | "failed";

export type PluginKind = "builtin" | "external" | "legacy";

export type PluginUiMode = "component" | "iframe";

export interface PluginUiView {
  mode: PluginUiMode;
  title?: string;
  entry?: string;
}

export interface PluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
  kind: PluginKind;
  trusted: boolean;
  enabledFor: string[];
  tools: string[];
  uiApi: string[];
  hasUi: boolean;
  ui?: PluginUiView;
  status: PluginRuntimeStatus;
  runtimeError?: string;
  error?: string;
}

export interface PluginRpcResult<T = unknown> {
  ok: true;
  result: T;
}
