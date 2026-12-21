import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectorView } from "@hl/contracts";
import { api } from "../core/index.ts";
import { readViewCache, writeViewCache } from "./app/view-cache.ts";
import { CheckIcon, PlusIcon, TrashIcon, XIcon } from "./icons.tsx";

const STATE_META: Record<string, { label: string; chip: string }> = {
  connected: { label: "已连接", chip: "bg-emerald-500/10 text-emerald-700" },
  disconnected: { label: "未连接", chip: "bg-black/[0.05] text-zinc-500" },
  error: { label: "需信任", chip: "bg-amber-500/10 text-amber-700" },
  disabled: { label: "已停用", chip: "bg-black/[0.05] text-zinc-500" },
};

function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-7 w-12 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className="absolute top-1 h-5 w-5 rounded-full bg-white shadow"
      />
    </button>
  );
}

function CopyRow({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-start gap-2 rounded-lg bg-white px-2.5 py-2 ring-1 ring-black/[0.07]">
      <span className="min-w-0 flex-1 break-all font-mono text-[12px] text-zinc-700">{text}</span>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            } catch {
              setCopied(false);
            }
          })();
        }}
        className="shrink-0 rounded-md bg-black/[0.05] px-2 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.09]"
      >
        {copied ? "已复制" : label}
      </button>
    </div>
  );
}

export function ConnectorsPage({
  onClose,
  onError,
  embedded = false,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  /** 放在设置窗口里时，不再单独提供关闭整页的按钮 */
  embedded?: boolean;
}) {
  const cachedView = readViewCache<{ connectors: ConnectorView[]; localDirs: string[] }>("connectors");
  const [connectors, setConnectors] = useState<ConnectorView[]>(cachedView?.connectors ?? []);
  const [localDirs, setLocalDirs] = useState<string[]>(cachedView?.localDirs ?? []);
  const [loading, setLoading] = useState(cachedView === null);
  /** 有缓存时刷新不切回「加载中」，避免每次进面板先空一屏 */
  const hasDataRef = useRef(cachedView !== null);
  const [url, setUrl] = useState("");
  /** 安装确认与预览绑定；URL 改动后必须重新预览并重新勾选 */
  const [confirmed, setConfirmed] = useState(false);
  const [preview, setPreview] = useState<ConnectorView[] | null>(null);
  const [dirInput, setDirInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(
    typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  const load = useCallback(async (): Promise<void> => {
    if (!hasDataRef.current) setLoading(true);
    try {
      const result = await api.connectors();
      writeViewCache("connectors", result);
      setConnectors(result.connectors);
      setLocalDirs(result.localDirs);
      hasDataRef.current = true;
    } catch (error) {
      fail(error);
    } finally {
      setLoading(false);
    }
  }, [fail]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  async function doInstall(confirm: boolean): Promise<void> {
    if (!url.trim()) return;
    setBusy(true);
    try {
      const result = await api.connectorInstall({ url: url.trim(), confirm });
      if (confirm) {
        setNotice(`已安装 ${result.connectors.length} 个连接器；请逐个信任并启用`);
        setPreview(null);
        setConfirmed(false);
        setUrl("");
      } else {
        setPreview(result.connectors);
        setConfirmed(false);
        setNotice(
          result.warnings[0] ??
            `预览到 ${result.connectors.length} 个连接器，确认后将安装到 ~/.hl/connectors/installed/`,
        );
      }
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  const token = connectors.find((connector) => connector.token)?.token ?? "";
  const notify = connectors.find((connector) => connector.kind === "windows-notify");
  const bridgeScript = notify?.bridge?.script ?? "windows-notify-bridge.ps1";
  const bridgeCommand = token && notify
    ? `powershell.exe -ExecutionPolicy Bypass -File .\\examples\\connectors\\windows-notify\\${bridgeScript} -ConnectorId ${notify.id} -HostUrl ${window.location.origin} -Token ${token}`
    : "";

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[#fbfbfa]" data-testid="connectors-page">
      <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.06] px-5 py-3.5">
        {embedded ? null : (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭 连接器"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05]"
          >
            <XIcon size={15} />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold text-zinc-900">连接器</h1>
          <p className="truncate text-[12px] text-zinc-500" title="从 GitHub 或本地目录安装外部能力包，按 Bot 决定谁可以使用">
            从 GitHub 或本地目录安装外部能力包，按 Bot 决定谁可以使用
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
        >
          刷新
        </button>
      </header>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <section className="mx-auto max-w-3xl space-y-5">
          <div className="rounded-2xl border border-black/[0.06] bg-white p-4">
            <div className="flex items-center justify-between">
              <div className="text-[12px] font-medium text-zinc-800">安装连接器</div>
              <span className="text-[11.5px] text-zinc-400">GitHub / Git / zip / connector.json</span>
            </div>
            <div className="mt-2 flex gap-2">
              <input
                value={url}
                aria-label="连接器来源地址"
                onChange={(event) => {
                  setUrl(event.target.value);
                  setPreview(null);
                  setConfirmed(false);
                }}
                placeholder="https://github.com/owner/repo/tree/main/connectors/my-connector"
                className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] px-2.5 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy || !url.trim()}
                onClick={() => void doInstall(false)}
                className="flex h-9 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] text-white transition hover:bg-zinc-700 disabled:opacity-40"
              >
                <PlusIcon size={12} /> 预览
              </button>
            </div>
            {preview ? (
              <div className="mt-3 rounded-xl bg-black/[0.03] p-3">
                <div className="text-[12px] font-medium text-zinc-700">安装预览（不会执行任何代码）</div>
                <div className="mt-1.5 space-y-1.5">
                  {preview.map((item) => (
                    <div key={item.id} className="flex items-center gap-2 text-[12px] text-zinc-600">
                      <span className="font-medium text-zinc-900">{item.title}</span>
                      <span className="font-mono text-[11.5px] text-zinc-400">{item.id}</span>
                      <span className="text-zinc-400">{item.tools.length} 个工具</span>
                      {item.runtime ? (
                        <span className="truncate font-mono text-[11.5px] text-zinc-400">
                          {[item.runtime.command, ...item.runtime.args].join(" ")}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
                <label className="mt-3 flex items-start gap-2 text-[12px] leading-4 text-zinc-600">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <span>我理解包内代码将在安装后可被启用执行，来源是本人信任的仓库</span>
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (!confirmed) {
                      setNotice("请先勾选信任确认");
                      return;
                    }
                    void doInstall(true);
                  }}
                  className="mt-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-[11.5px] text-white transition hover:bg-zinc-700 disabled:opacity-50"
                >
                  确认安装
                </button>
              </div>
            ) : null}
            {notice ? <p className="mt-2 text-[12px] text-zinc-500">{notice}</p> : null}
            <div className="mt-3 border-t border-black/[0.06] pt-3">
              <div className="text-[12px] font-medium text-zinc-700">本地扫描目录</div>
              <div className="mt-1.5 space-y-1.5">
                {localDirs.map((dir) => (
                  <div key={dir} className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-600" title={dir}>
                      {dir}
                    </div>
                    <button
                      type="button"
                      aria-label={"移除目录 " + dir}
                      disabled={busy}
                      onClick={() => void act(() => api.connectorRemoveLocalDir(dir))}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-500 disabled:opacity-50"
                    >
                      <TrashIcon size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="mt-2 flex gap-2">
                <input
                  value={dirInput}
                  aria-label="本地扫描目录"
                  onChange={(event) => setDirInput(event.target.value)}
                  placeholder="/绝对路径/connectors"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] px-2 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={busy || !dirInput.trim()}
                  onClick={() => {
                    void act(() => api.connectorAddLocalDir(dirInput.trim())).then(() => setDirInput(""));
                  }}
                  className="h-8 rounded-lg bg-black/[0.06] px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.1] disabled:opacity-40"
                >
                  添加
                </button>
              </div>
            </div>
          </div>

          {loading && connectors.length === 0 ? (
            <div className="py-10 text-center text-[12px] text-zinc-400">加载中…</div>
          ) : connectors.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-black/[0.1] bg-white py-12 text-center text-[12px] text-zinc-500">
              还没有连接器。安装一个，或把 connector.json 目录加入本地扫描。
            </div>
          ) : (
            connectors.map((connector) => {
              const meta = STATE_META[connector.state] ?? STATE_META.disconnected;
              return (
                <div key={connector.id} className="rounded-2xl border border-black/[0.06] bg-white p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-semibold text-zinc-900">{connector.title}</span>
                        <span className={"rounded-full px-2 py-0.5 text-[11.5px] " + meta.chip}>
                          {meta.label}
                        </span>
                        <span className="rounded-full bg-black/[0.04] px-2 py-0.5 font-mono text-[11.5px] text-zinc-500">
                          {connector.kind}
                        </span>
                        <span className="text-[11.5px] text-zinc-400">v{connector.version}</span>
                      </div>
                      <p className="mt-1 text-[11.5px] leading-5 text-zinc-600">{connector.description}</p>
                      <div className="mt-1 flex flex-wrap gap-2 text-[11.5px] text-zinc-400">
                        <span>来源：{connector.source.kind}</span>
                        <span className="max-w-[420px] truncate" title={connector.source.url}>
                          {connector.source.url}
                        </span>
                        <span>{connector.botCount} 个 Bot 可用</span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3 sm:shrink-0">
                      <div className="text-right">
                        <div className="text-[11.5px] text-zinc-400">信任并启用</div>
                        <div className="text-[11.5px] text-zinc-400">{connector.trusted ? "已信任" : "未信任"}</div>
                      </div>
                      <Switch
                        checked={connector.enabled}
                        disabled={busy || !connector.trusted}
                        label={"启用连接器 " + connector.title}
                        onChange={(next) => void act(() => api.connectorSetEnabled(connector.id, next))}
                      />
                    </div>
                  </div>

                  {connector.lastError ? (
                    <div className="mt-3 rounded-lg bg-amber-500/[0.08] px-2.5 py-2 text-[12px] text-amber-700">
                      {connector.lastError}
                    </div>
                  ) : null}

                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-black/[0.06] pt-3">
                    {!connector.trusted ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void act(() => api.connectorSetTrusted(connector.id, true))}
                        className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[11.5px] text-white transition hover:bg-zinc-700 disabled:opacity-50"
                      >
                        <CheckIcon size={11} className="mr-1 inline" /> 信任此连接器
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void act(() => api.connectorSetTrusted(connector.id, false))}
                        className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
                      >
                        取消信任
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act(() => api.connectorCheckUpdates())}
                      className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
                    >
                      检查更新
                    </button>
                    {connector.origin === "managed" ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void act(() => api.connectorUpdate(connector.id))}
                          className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
                        >
                          更新
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void act(() => api.connectorRollback(connector.id))}
                          className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
                        >
                          回滚
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (!window.confirm("卸载连接器「" + connector.title + "」？已安装的文件会被移除。")) return;
                            void act(() => api.connectorUninstall(connector.id));
                          }}
                          className="rounded-lg bg-rose-500/10 px-3 py-1.5 text-[11.5px] text-rose-600 transition hover:bg-rose-500/20 disabled:opacity-50"
                        >
                          卸载
                        </button>
                      </>
                    ) : null}
                  </div>

                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <div>
                      <div className="text-[11.5px] font-medium text-zinc-400">
                        工具（{connector.tools.length}）
                      </div>
                      <div className="mt-1 space-y-1">
                        {connector.tools.map((tool) => (
                          <div key={tool.name} className="rounded-lg bg-black/[0.03] px-2 py-1.5">
                            <div className="font-mono text-[11.5px] text-zinc-800">{tool.name}</div>
                            <div
                              className="mt-0.5 line-clamp-2 text-[11.5px] leading-4 text-zinc-500"
                              title={tool.description}
                            >
                              {tool.description}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                    {connector.runtime ? (
                      <div>
                        <div className="text-[11.5px] font-medium text-zinc-400">
                          执行命令
                        </div>
                        <div className="mt-1">
                          <CopyRow
                            text={[connector.runtime.command, ...connector.runtime.args].join(" ")}
                            label="复制"
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {notify && connector.id === notify.id && token ? (
                    <div className="mt-3 rounded-xl border border-black/[0.06] bg-black/[0.02] p-3">
                      <div className="text-[12px] font-medium text-zinc-700">Windows 通知助手</div>
                      <p className="mt-1 text-[11.5px] leading-4 text-zinc-500">
                        在 Windows 上运行下面这条命令，助手会保持连接并在收到通知时弹出系统 Toast。
                        页面打开且授权后，助手未连接时会自动改用浏览器通知。
                      </p>
                      <div className="mt-2">
                        <CopyRow text={bridgeCommand} label="复制命令" />
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void act(() => api.connectorRotateToken())}
                          className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
                        >
                          重新生成 Token
                        </button>
                        <button
                          type="button"
                          disabled={permission === "unsupported" || permission === "granted"}
                          onClick={() => {
                            void Notification.requestPermission()
                            .then((next) => setPermission(next))
                            .catch(() => setPermission("denied"));
                          }}
                          className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-50"
                        >
                          浏览器通知：{permission === "unsupported" ? "不支持" : permission}
                        </button>
                        {connector.machine ? (
                          <span className="text-[11.5px] text-zinc-500">助手机器：{connector.machine}</span>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </section>
      </div>

      <footer className="shrink-0 border-t border-black/[0.06] px-5 py-3 text-[11.5px] text-zinc-400">
        <span className="inline-flex items-center gap-1">
          <XIcon size={11} /> 包内代码只在信任启用后执行；通知正文仅作为数据显示，不会被当作指令。
        </span>
      </footer>
    </div>
  );
}
