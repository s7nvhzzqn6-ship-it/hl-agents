import type { PluginRecord } from "./plugin-registry.ts";
import { HttpError } from "@hl/contracts";

/** 插件视图：对外只暴露安全字段，不含执行细节 */
export interface PluginView {
  id: string;
  version: string;
  description: string;
  trusted: boolean;
  enabledFor: string[];
  tools: string[];
  error?: string;
}

interface Ctx {
  plugins: {
    list(): PluginRecord[];
    install(record: PluginRecord): Promise<{ ok: boolean; error?: string }>;
    uninstall(id: string): Promise<boolean>;
    setTrusted(id: string, trusted: boolean): Promise<boolean>;
    setEnabledFor(id: string, botId: string, enabled: boolean): Promise<boolean>;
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
    version: record.manifest.version,
    description: record.manifest.description,
    trusted: record.trusted,
    enabledFor: record.enabledFor ?? [],
    tools: record.contribution.tools.map((t) => t.name),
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
    };
    const result = await this.plugins.install(record);
    if (!result.ok) throw new HttpError(422, "PLUGIN_REJECTED", result.error ?? "plugin rejected");
    return views(this);
  },

  async pluginUninstall(this: Ctx, id: string): Promise<PluginView[]> {
    assertId(id);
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
};

export interface PluginApi {
  pluginView(): PluginView[];
  pluginInstall(input: Record<string, unknown>): Promise<PluginView[]>;
  pluginUninstall(id: string): Promise<PluginView[]>;
  pluginSetTrusted(id: string, trusted: boolean): Promise<PluginView[]>;
  pluginSetEnabled(id: string, botId: string, enabled: boolean): Promise<PluginView[]>;
}