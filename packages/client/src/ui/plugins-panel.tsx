import { useCallback, useEffect, useState } from "react";
import { api, type PluginView } from "../core/index.ts";
import { PageHeader } from "./app/primitives.tsx";
import { CheckIcon, PlusIcon, SparkleIcon, TrashIcon } from "./icons.tsx";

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
  currentBotId,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  refreshToken?: number;
  /** 当前 Bot：用于按 Bot 启用/禁用插件；不传时隐藏该操作 */
  currentBotId?: string;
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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setInstallError("manifest 必须是一个 JSON 对象");
      return;
    }
    const manifest = parsed.manifest as Record<string, unknown> | undefined;
    const contribution = parsed.contribution as Record<string, unknown> | undefined;
    if (!manifest || typeof manifest.id !== "string" || !manifest.id ||
        typeof manifest.version !== "string" || !Array.isArray(manifest.permissions)) {
      setInstallError("manifest 需要 id、version 与 permissions 数组");
      return;
    }
    if (!contribution || !Array.isArray(contribution.tools)) {
      setInstallError("contribution 需要 tools 数组");
      return;
    }
    setBusy("install");
    try {
      await api.pluginInstall(parsed);
      setInstallOpen(false);
      setManifestText("");
      await load();
    } catch (error) {
      setInstallError(error instanceof Error ? error.message : String(error));
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const toolbarButton =
    "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] disabled:opacity-40";
  const actionButton =
    "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--hairline)] px-2 text-[11.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] disabled:opacity-40";

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-1)]"
      data-testid="plugins-page"
    >
      <PageHeader
        icon={<SparkleIcon size={16} />}
        title="插件"
        subtitle="工具级能力插件：安装后对下一轮对话生效，无需重启"
        badges={
          <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-3)]">
            {plugins.length} 个已安装
          </span>
        }
        actions={
          <>
            <button type="button" className={toolbarButton} onClick={() => void load()}>
              刷新
            </button>
            <button
              type="button"
              onClick={() => {
                setInstallError(null);
                setInstallOpen((open) => !open);
              }}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700"
            >
              <PlusIcon size={12} />
              安装
            </button>
          </>
        }
        onClose={onClose}
      />

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-4 py-4 pb-[max(20px,env(safe-area-inset-bottom))] sm:px-6 sm:py-5">
          {installOpen ? (
            <section className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-[13px] font-semibold text-[var(--text-1)]">粘贴插件 manifest JSON</div>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                    安装后仅对启用的 Bot 生效；带敏感权限的插件需要再点「信任」。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInstallOpen(false);
                    setInstallError(null);
                  }}
                  className={actionButton}
                >
                  取消
                </button>
              </div>
              <textarea
                className="thin-scroll mt-3 h-48 w-full resize-y rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3 font-mono text-[11.5px] leading-5 text-[var(--text-1)] outline-none focus:border-[var(--focus)]"
                placeholder={'{"manifest":{"id":"my-plugin","version":"1.0.0","description":"...","permissions":[{"kind":"tools","names":["my_tool"]}]},"contribution":{"tools":[{"name":"my_tool","description":"...","inputSchema":{"type":"object"},"risk":"read","idempotent":true}]},"trusted":false}'}
                value={manifestText}
                onChange={(event) => setManifestText(event.target.value)}
              />
              {installError ? (
                <div className="mt-2 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-600">
                  {installError}
                </div>
              ) : null}
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  className={toolbarButton}
                  onClick={() => {
                    setInstallOpen(false);
                    setInstallError(null);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  onClick={() => void install()}
                  disabled={busy !== null || !manifestText.trim()}
                >
                  {busy === "install" ? "安装中…" : "安装插件"}
                </button>
              </div>
            </section>
          ) : null}

          {loading && plugins.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--hairline)] px-4 py-14 text-center text-[12px] text-[var(--text-3)]">
              正在读取插件列表…
            </div>
          ) : plugins.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--hairline)] bg-[var(--surface-2)]/40 px-4 py-16 text-center">
              <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--surface-2)] text-[var(--text-3)]">
                <SparkleIcon size={20} />
              </span>
              <p className="mt-3 text-[13px] font-medium text-[var(--text-1)]">还没有安装插件</p>
              <p className="mx-auto mt-1 max-w-sm text-[12px] leading-5 text-[var(--text-3)]">
                粘贴插件 manifest JSON 即可安装工具级能力插件；安装后对下一轮对话生效，无需重启。
              </p>
              <button
                type="button"
                onClick={() => setInstallOpen(true)}
                className="mt-4 inline-flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700"
              >
                <PlusIcon size={12} />
                安装第一个插件
              </button>
            </div>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {plugins.map((plugin) => {
                const enabled = currentBotId ? plugin.enabledFor.includes(currentBotId) : false;
                return (
                  <li
                    key={plugin.id}
                    className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
                  >
                    <div className="flex flex-wrap items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-[var(--text-1)]">
                            {plugin.id}
                          </span>
                          <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-px font-mono text-[11px] text-[var(--text-3)]">
                            v{plugin.version}
                          </span>
                          <span
                            className={
                              "rounded-full px-2 py-px text-[11px] " +
                              (plugin.trusted
                                ? "bg-emerald-500/10 text-emerald-700"
                                : "bg-amber-500/10 text-amber-700")
                            }
                          >
                            {plugin.trusted ? "已信任" : "未信任"}
                          </span>
                          {currentBotId ? (
                            <span
                              className={
                                "rounded-full px-2 py-px text-[11px] " +
                                (enabled
                                  ? "bg-sky-500/10 text-sky-700"
                                  : "bg-[var(--surface-2)] text-[var(--text-3)]")
                              }
                            >
                              {enabled ? "当前 Bot 已启用" : "当前 Bot 未启用"}
                            </span>
                          ) : null}
                        </div>
                        {plugin.description ? (
                          <p className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">
                            {plugin.description}
                          </p>
                        ) : null}
                        <div className="mt-2 flex items-start gap-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                          <span className="shrink-0 font-medium">工具</span>
                          <span className="min-w-0 break-words font-mono">
                            {plugin.tools.length ? plugin.tools.join(", ") : "无"}
                          </span>
                        </div>
                        {plugin.error ? (
                          <div className="mt-2 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-600">
                            {plugin.error}
                          </div>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        {currentBotId ? (
                          <button
                            type="button"
                            className={actionButton}
                            onClick={() =>
                              void run("enable", () =>
                                api.pluginSetEnabled(plugin.id, currentBotId, !enabled),
                              )
                            }
                            disabled={busy !== null}
                            title="对该 Bot 启用或禁用此插件"
                          >
                            {enabled ? "停用" : "启用"}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className={actionButton}
                          onClick={() =>
                            void run("trust", () => api.pluginSetTrusted(plugin.id, !plugin.trusted))
                          }
                          disabled={busy !== null}
                          title={plugin.trusted ? "取消信任后敏感插件将失效" : "敏感权限插件需先信任才会加载"}
                        >
                          {plugin.trusted ? <CheckIcon size={11} /> : null}
                          {plugin.trusted ? "取消信任" : "信任"}
                        </button>
                        <button
                          type="button"
                          className={actionButton + " hover:border-rose-400/30 hover:bg-rose-500/10 hover:text-rose-600"}
                          onClick={() => {
                            if (window.confirm(`卸载插件「${plugin.id}」？`)) {
                              void run("uninstall", () => api.pluginUninstall(plugin.id));
                            }
                          }}
                          disabled={busy !== null}
                          aria-label={`卸载插件 ${plugin.id}`}
                          title="卸载"
                        >
                          <TrashIcon size={12} />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
