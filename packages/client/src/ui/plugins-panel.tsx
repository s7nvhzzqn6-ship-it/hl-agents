import { useCallback, useEffect, useState } from "react";
import { api, type PluginView } from "../core/index.ts";
import { CheckIcon, PlusIcon, TrashIcon, XIcon } from "./icons.tsx";

/**
 * 插件管理页（v1 工具级插件）。
 *
 * 安装方式是粘贴插件 manifest JSON（与 host/plugin-registry.ts 的 PluginRecord 对齐）。
 * 敏感权限插件需先显式信任才会加载；信任与 Bot 启用在列表里操作。
 */
export function PluginsPage({
  onClose,
  onError,
  refreshToken = 0,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  refreshToken?: number;
}) {
  const [plugins, setPlugins] = useState<PluginView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [manifestText, setManifestText] = useState("");
  const [installError, setInstallError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.pluginList();
      setPlugins(result.plugins ?? []);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await action();
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    setInstallError(null);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(manifestText) as Record<string, unknown>;
    } catch {
      setInstallError("JSON 解析失败，请检查格式");
      return;
    }
    try {
      await api.pluginInstall(parsed);
      setInstallOpen(false);
      setManifestText("");
      await load();
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden p-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold">插件</h2>
          <p className="text-xs opacity-60">工具级能力插件：安装后对下一轮对话生效，无需重启</p>
        </div>
        <div className="flex gap-2">
          <button className="rounded border px-2 py-1 text-sm" onClick={() => void load()}>
            刷新
          </button>
          <button className="rounded border px-2 py-1 text-sm" onClick={() => setInstallOpen(true)}>
            <PlusIcon className="mr-1 inline h-3.5 w-3.5" />安装
          </button>
          <button className="rounded border px-2 py-1 text-sm" onClick={onClose} title="关闭">
            <XIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {installOpen ? (
        <div className="rounded border p-3">
          <div className="mb-2 text-sm font-medium">粘贴插件 manifest JSON</div>
          <textarea
            className="h-48 w-full rounded border bg-transparent p-2 font-mono text-xs"
            placeholder={'{"manifest":{"id":"my-plugin","version":"1.0.0","description":"...","permissions":[{"kind":"tools","names":["my_tool"]}]},"contribution":{"tools":[{"name":"my_tool","description":"...","inputSchema":{"type":"object"},"risk":"read","idempotent":true}]},"trusted":false}'}
            value={manifestText}
            onChange={(event) => setManifestText(event.target.value)}
          />
          {installError ? <div className="mt-1 text-xs text-red-500">{installError}</div> : null}
          <div className="mt-2 flex gap-2">
            <button className="rounded border px-2 py-1 text-sm" onClick={() => void install()} disabled={busy !== null}>
              安装
            </button>
            <button className="rounded border px-2 py-1 text-sm" onClick={() => { setInstallOpen(false); setInstallError(null); }}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <div className="py-8 text-center text-sm opacity-60">加载中…</div>
        ) : plugins.length === 0 ? (
          <div className="py-8 text-center text-sm opacity-60">尚未安装插件</div>
        ) : (
          <ul className="flex flex-col gap-2">
            {plugins.map((plugin) => (
              <li key={plugin.id} className="rounded border p-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="font-medium">
                      {plugin.id} <span className="text-xs opacity-60">v{plugin.version}</span>
                    </div>
                    <div className="text-xs opacity-70">{plugin.description}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      className="rounded border px-2 py-1 text-xs"
                      onClick={() => void run("trust", () => api.pluginSetTrusted(plugin.id, !plugin.trusted))}
                      disabled={busy !== null}
                      title="敏感权限插件需先信任才会加载"
                    >
                      {plugin.trusted ? <CheckIcon className="mr-1 inline h-3 w-3" /> : null}
                      信任
                    </button>
                    <button
                      className="rounded border px-2 py-1 text-xs"
                      onClick={() => void run("uninstall", () => api.pluginUninstall(plugin.id))}
                      disabled={busy !== null}
                      title="卸载"
                    >
                      <TrashIcon className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                <div className="mt-2 text-xs opacity-70">
                  工具：{plugin.tools.length ? plugin.tools.join(", ") : "无"}
                </div>
                {plugin.error ? <div className="mt-1 text-xs text-red-500">{plugin.error}</div> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
