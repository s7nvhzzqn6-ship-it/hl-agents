import { useCallback, useEffect, useState } from "react";
import type { LanInfo, RemoteInfo } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { FrpSection } from "./frp-section.tsx";

/** 连接 → 远程连接：云端映射、局域网访问与 Gateway 用户入口地址。 */
export function RemoteSection() {
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [lanInfo, setLanInfo] = useState<LanInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [lanBusy, setLanBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const loadRemote = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [info, lan] = await Promise.all([api.remote(), api.lan().catch(() => null)]);
      setRemote(info);
      setLanInfo(lan);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  const enableLan = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (lanBusy) return;
      setLanBusy(true);
      setError(null);
      try {
        setLanInfo(await api.setLan(enabled));
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setLanBusy(false);
      }
    },
    [lanBusy],
  );

  async function relaunchApp(): Promise<void> {
    try {
      await api.relaunch();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      // 剪贴板不可用时忽略
    }
  }

  useEffect(() => {
    void loadRemote();
  }, [loadRemote]);

  function urlRow(text: string): React.ReactNode {
    return (
      <div
        key={text}
        className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1.5"
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text-2)]" title={text}>
          {text}
        </span>
        <button
          type="button"
          onClick={() => void copy(text)}
          className="shrink-0 rounded-md bg-[var(--surface-2)] px-2 py-1 text-[12px] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-3)] hover:text-[var(--text-1)]"
        >
          {copied === text ? "已复制" : "复制"}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {error ? (
        <div className="rounded-xl border border-[var(--danger)]/30 bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      ) : null}

      <FrpSection />

      {loading && !remote ? (
        <p className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] py-10 text-center text-[12px] text-[var(--text-3)]">
          正在检测网络状态…
        </p>
      ) : null}

      {remote && !remote.enabled ? (
        <div className="rounded-xl border border-[var(--warning)]/30 bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] p-4">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--warning)]/50 text-[11.5px] text-[var(--warning)]">
              !
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--text-1)]">
                当前地址无法用于跨设备登录
              </div>
              {lanInfo?.supported ? (
                <>
                  <p className="mt-1.5 text-[12px] leading-5 text-[var(--text-2)]">
                    桌面端默认只监听本机地址。开启局域网访问并重启应用后，同一 Wi-Fi
                    下的手机即可扫码连接。
                  </p>
                  <button
                    type="button"
                    onClick={() => void enableLan(true)}
                    disabled={lanBusy}
                    className="mt-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-1.5 text-[12px] text-[var(--text-1)] transition-colors hover:bg-[var(--surface-2)] disabled:opacity-50"
                  >
                    {lanBusy ? "开启中…" : "开启局域网访问"}
                  </button>
                </>
              ) : (
                <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[12px] leading-5 text-[var(--text-2)]">
                  <li>用 pnpm web --lan 重启服务，监听局域网地址</li>
                  <li>手机与电脑连接同一个 Wi-Fi</li>
                  <li>回到这里刷新状态或复制链接</li>
                </ol>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {lanInfo?.restartRequired ? (
        <div className="rounded-xl border border-sky-500/25 bg-sky-500/10 p-4">
          <p className="text-[12px] leading-5 text-[var(--text-1)]">
            局域网访问已写入配置，重启应用后生效。
          </p>
          <button
            type="button"
            onClick={() => void relaunchApp()}
            className="mt-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-1.5 text-[12px] text-[var(--text-1)] transition-colors hover:bg-[var(--surface-2)]"
          >
            立即重启
          </button>
        </div>
      ) : null}

      {remote && remote.enabled ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              {lanInfo?.enabled
                ? "已开启局域网监听 · 远程请通过 Gateway 用户入口登录"
                : "已配置远程访问地址 · 手机请通过 Gateway 用户入口登录"}
            </div>
            <div className="flex items-center gap-2">
              {lanInfo?.enabled ? (
                <button
                  type="button"
                  onClick={() => void enableLan(false)}
                  disabled={lanBusy}
                  className="h-8 rounded-lg border border-[var(--hairline)] px-3 text-[12px] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)] disabled:opacity-50"
                >
                  {lanBusy ? "处理中…" : "关闭局域网访问"}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => void loadRemote()}
                className="h-8 rounded-lg border border-[var(--hairline)] px-3 text-[12px] text-[var(--text-2)] transition-colors hover:bg-[var(--surface-2)]"
              >
                刷新状态
              </button>
            </div>
          </div>

          <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4">
            <div className="text-[11.5px] font-medium text-[var(--text-3)]">访问方式</div>
            <p className="mt-1.5 text-[12px] leading-5 text-[var(--text-2)]">
              手机或其它浏览器请打开 Gateway 用户入口（2026 端口），使用 Gateway 账号登录后进入你的电脑；旧的本地一次性配对链接/二维码已移除。
            </p>
            <div className="mt-2 space-y-1.5">{remote.urls.map((url) => urlRow(url))}</div>
          </section>
        </>
      ) : null}
    </div>
  );
}
