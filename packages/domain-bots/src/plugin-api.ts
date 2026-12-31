import type { PluginRecord } from "./plugin-registry.ts";
import { HttpError } from "@hl/contracts";
import type { PluginLeaseResult, PluginView } from "@hl/contracts";

interface Ctx {
  plugins: {
    list(): PluginRecord[];
    install(record: PluginRecord): Promise<{ ok: boolean; error?: string }>;
    uninstall(id: string): Promise<boolean>;
    setTrusted(id: string, trusted: boolean): Promise<boolean>;
    setEnabledFor(id: string, botId: string, enabled: boolean): Promise<boolean>;
    rpc?(id: string, method: string, params: unknown): Promise<unknown>;
    restart?(id: string): Promise<void>;
    logs?(id: string): string[];
    readUiAsset?(id: string, relPath: string): Promise<{ content: Buffer; contentType: string } | null>;
    setDisabled?(id: string, disabled: boolean): Promise<boolean>;
    stop?(id: string): Promise<void>;
    lease?(
      id: string,
      action: "acquire" | "renew" | "release",
      leaseId?: string,
    ): Promise<{ leaseId?: string; ttlMs?: number; ok?: boolean }>;
    refreshStats?(): Promise<void>;
  };
}

function assertId(id: string): void {
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) {
    throw new HttpError(422, "INVALID_PLUGIN_ID", "invalid plugin id");
  }
}

function views(ctx: Ctx): PluginView[] {
  return ctx.plugins.list().map((record) => ({
    id: record.manifest.id,
    name: record.manifest.name ?? record.manifest.id,
    version: record.manifest.version,
    description: record.manifest.description,
    ...(record.manifest.icon ? { icon: record.manifest.icon } : {}),
    kind: record.kind ?? "legacy",
    trusted: record.trusted,
    disabled: record.disabled === true,
    enabledFor: record.enabledFor ?? [],
    tools: record.contribution.tools.map((t) => t.name),
    uiApi: record.uiApi ?? [],
    hasUi: Boolean(record.ui),
    ...(record.ui ? { ui: record.ui } : {}),
    status: record.runtime?.status ?? "stopped",
    ...(record.runtime?.error ? { runtimeError: record.runtime.error } : {}),
    ...(record.runtime?.stoppedReason ? { stoppedReason: record.runtime.stoppedReason } : {}),
    ...(record.runtime?.pid !== undefined ? { pid: record.runtime.pid } : {}),
    ...(record.runtime?.rssMb !== undefined ? { rssMb: record.runtime.rssMb } : {}),
    ...(record.runtime?.lastActivityAt !== undefined
      ? { lastActivityAt: record.runtime.lastActivityAt }
      : {}),
    ...(record.runtime?.idleTimeoutMs !== undefined
      ? { idleTimeoutMs: record.runtime.idleTimeoutMs }
      : {}),
    ...(record.error ? { error: record.error } : {}),
  }));
}

export const pluginApi = {
  pluginView(this: Ctx): PluginView[] {
    return views(this);
  },

  async pluginInstall(this: Ctx, input: Record<string, unknown>): Promise<PluginView[]> {
    const manifest = input.manifest as PluginRecord["manifest"] | undefined;
    const contribution = input.contribution as PluginRecord["contribution"] | undefined;
    if (!manifest || typeof manifest.id !== "string" || !contribution) {
      throw new HttpError(422, "INVALID_PLUGIN", "manifest and contribution are required");
    }
    const record: PluginRecord = {
      manifest,
      contribution,
      // 信任是独立操作：安装一律不信任，敏感权限插件需显式调用 pluginSetTrusted
      trusted: false,
      kind: "legacy",
    };
    const result = await this.plugins.install(record);
    if (!result.ok) throw new HttpError(422, "PLUGIN_REJECTED", result.error ?? "plugin rejected");
    return views(this);
  },

  async pluginUninstall(this: Ctx, id: string): Promise<PluginView[]> {
    assertId(id);
    const existing = this.plugins.list().find((record) => record.manifest.id === id);
    if (existing?.kind === "builtin") {
      throw new HttpError(403, "PLUGIN_BUILTIN", "内置插件不可卸载");
    }
    if (existing?.kind === "external") {
      throw new HttpError(409, "PLUGIN_EXTERNAL", "外置目录插件不可卸载，请从插件目录移除");
    }
    const ok = await this.plugins.uninstall(id);
    if (!ok) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    return views(this);
  },

  async pluginSetTrusted(this: Ctx, id: string, trusted: boolean): Promise<PluginView[]> {
    assertId(id);
    const ok = await this.plugins.setTrusted(id, trusted);
    if (!ok) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    return views(this);
  },

  async pluginSetEnabled(this: Ctx, id: string, botId: string, enabled: boolean): Promise<PluginView[]> {
    assertId(id);
    const ok = await this.plugins.setEnabledFor(id, botId, enabled);
    if (!ok) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    return views(this);
  },

  async pluginRpc(this: Ctx, id: string, method: string, params: unknown): Promise<unknown> {
    if (!this.plugins.rpc) {
      throw new HttpError(501, "PLUGIN_RPC_UNSUPPORTED", "plugin rpc is not supported");
    }
    return await this.plugins.rpc(id, method, params);
  },

  async pluginRestart(this: Ctx, id: string): Promise<PluginView[]> {
    if (!this.plugins.restart) {
      throw new HttpError(501, "PLUGIN_RESTART_UNSUPPORTED", "plugin restart is not supported");
    }
    await this.plugins.restart(id);
    return views(this);
  },

  pluginLogs(this: Ctx, id: string): string[] {
    return this.plugins.logs?.(id) ?? [];
  },

  async pluginReadUiAsset(
    this: Ctx,
    id: string,
    relPath: string,
  ): Promise<{ content: Buffer; contentType: string } | null> {
    return this.plugins.readUiAsset ? await this.plugins.readUiAsset(id, relPath) : null;
  },

  async pluginSetGlobalEnabled(this: Ctx, id: string, enabled: boolean): Promise<PluginView[]> {
    assertId(id);
    if (!this.plugins.setDisabled) {
      throw new HttpError(501, "PLUGIN_DISABLE_UNSUPPORTED", "plugin global enable is not supported");
    }
    const ok = await this.plugins.setDisabled(id, !enabled);
    if (!ok) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    return views(this);
  },

  async pluginStop(this: Ctx, id: string): Promise<PluginView[]> {
    assertId(id);
    if (!this.plugins.stop) {
      throw new HttpError(501, "PLUGIN_STOP_UNSUPPORTED", "plugin stop is not supported");
    }
    await this.plugins.stop(id);
    return views(this);
  },

  async pluginLease(
    this: Ctx,
    id: string,
    action: "acquire" | "renew" | "release",
    leaseId?: string,
  ): Promise<PluginLeaseResult | { ok: true }> {
    assertId(id);
    if (!this.plugins.lease) {
      throw new HttpError(501, "PLUGIN_LEASE_UNSUPPORTED", "plugin lease is not supported");
    }
    const result = await this.plugins.lease(id, action, leaseId);
    if (action === "acquire") {
      if (typeof result.leaseId !== "string" || typeof result.ttlMs !== "number") {
        throw new HttpError(500, "PLUGIN_LEASE_INVALID", "invalid lease result");
      }
      return { leaseId: result.leaseId, ttlMs: result.ttlMs };
    }
    return { ok: true };
  },

  async pluginRefreshStats(this: Ctx): Promise<void> {
    await this.plugins.refreshStats?.();
  },
};

export interface PluginApi {
  pluginView(): PluginView[];
  pluginInstall(input: Record<string, unknown>): Promise<PluginView[]>;
  pluginUninstall(id: string): Promise<PluginView[]>;
  pluginSetTrusted(id: string, trusted: boolean): Promise<PluginView[]>;
  pluginSetEnabled(id: string, botId: string, enabled: boolean): Promise<PluginView[]>;
  pluginRpc(id: string, method: string, params: unknown): Promise<unknown>;
  pluginRestart(id: string): Promise<PluginView[]>;
  pluginLogs(id: string): string[];
  pluginReadUiAsset(id: string, relPath: string): Promise<{ content: Buffer; contentType: string } | null>;
  pluginSetGlobalEnabled(id: string, enabled: boolean): Promise<PluginView[]>;
  pluginStop(id: string): Promise<PluginView[]>;
  pluginLease(
    id: string,
    action: "acquire" | "renew" | "release",
    leaseId?: string,
  ): Promise<PluginLeaseResult | { ok: true }>;
  pluginRefreshStats(): Promise<void>;
}
