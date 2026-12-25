import { useCallback, useEffect, useState } from "react";
import type { DesktopPreferences } from "@hl/contracts";
import { desktopBridge } from "../desktop-bridge.ts";
import { Toggle } from "../dialog-shell.tsx";

const FIELD_CLASS =
  "w-full rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[13px] outline-none focus:border-emerald-500";
const CARD_CLASS = "rounded-xl bg-black/[0.03] p-4";

/**
 * 全局设置 → 桌面端（仅 Electron）：本机桌面偏好，只影响当前电脑，不随 Host 同步。
 * 包含截屏/录屏时自动隐藏窗口与内置浏览器代理；旧环境变量仅在未保存配置时兜底。
 */
export function DesktopSection(): React.JSX.Element {
  const bridge = desktopBridge()?.preferences;
  const [saved, setSaved] = useState<DesktopPreferences | null>(null);
  const [draft, setDraft] = useState<DesktopPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!bridge) {
      setLoading(false);
      setError("桌面端偏好仅在 Electron 桌面应用中可用");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await bridge.get();
      if (!result.ok || !result.preferences) {
        setError(result.message || "读取桌面端设置失败");
        return;
      }
      setSaved(result.preferences);
      setDraft(result.preferences);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggleCapture(next: boolean): Promise<void> {
    if (!bridge || !draft || busy) return;
    const previous = draft.hideFromCapture;
    setBusy("capture");
    setError(null);
    setNotice(null);
    setDraft((current) => (current ? { ...current, hideFromCapture: next } : current));
    try {
      const result = await bridge.update({ hideFromCapture: next });
      if (!result.ok || !result.preferences) {
        setDraft((current) => (current ? { ...current, hideFromCapture: previous } : current));
        setError(result.message || "保存失败");
        return;
      }
      setSaved((current) =>
        current ? { ...current, hideFromCapture: result.preferences!.hideFromCapture } : result.preferences!,
      );
      setNotice(next ? "已开启：截屏/录屏时自动隐藏窗口。" : "已关闭：允许截屏/录屏拍到 hl 窗口。");
    } catch (caught) {
      setDraft((current) => (current ? { ...current, hideFromCapture: previous } : current));
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function saveProxy(): Promise<void> {
    if (!bridge || !draft || busy) return;
    setBusy("proxy");
    setError(null);
    setNotice(null);
    try {
      const result = await bridge.update({
        browserProxy: draft.browserProxy,
        browserProxyBypass: draft.browserProxyBypass,
      });
      if (!result.ok || !result.preferences) {
        setError(result.message || "保存失败");
        return;
      }
      setSaved(result.preferences);
      setDraft(result.preferences);
      setNotice("浏览器代理已保存，下次导航生效。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  if (loading) {
    return <div className="text-[12.5px] text-zinc-500">加载中…</div>;
  }
  if (!draft) {
    return <div className="text-[12.5px] text-rose-600">{error ?? "桌面端设置不可用"}</div>;
  }

  const proxyDirty = Boolean(
    saved &&
      (saved.browserProxy !== draft.browserProxy ||
        saved.browserProxyBypass !== draft.browserProxyBypass),
  );

  return (
    <div className="space-y-4">
      {error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] text-rose-700">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12.5px] text-emerald-700">
          {notice}
        </div>
      ) : null}

      <section className={CARD_CLASS}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[12.5px] font-medium text-zinc-800">截屏时自动隐藏窗口</div>
            <p className="mt-0.5 text-[11.5px] leading-5 text-zinc-500">
              开启后，系统截屏、录屏和内置截图不会拍到 hl 窗口；关闭后窗口可被正常截取。
              同时作用于主窗口和悬浮远程桌面窗，切换立即生效。
            </p>
          </div>
          <Toggle
            checked={draft.hideFromCapture}
            disabled={busy !== null}
            label="截屏时自动隐藏窗口"
            onChange={(next) => void toggleCapture(next)}
          />
        </div>
        <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
          默认开启。旧环境变量 HL_DESKTOP_ALLOW_CAPTURE=1 仅在从未保存过桌面端设置时作为兜底。
        </p>
      </section>

      <section className={CARD_CLASS}>
        <div className="text-[12.5px] font-medium text-zinc-800">内置浏览器代理</div>
        <p className="mt-0.5 text-[11.5px] leading-5 text-zinc-500">
          默认直连（direct）。支持 system、auto、http(s) / socks4 / socks5 代理地址，或 Chromium 规则串
          （如 http=127.0.0.1:7890;https=127.0.0.1:7890）。本地地址始终绕过；保存后下次导航生效。
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-[11.5px] font-medium text-zinc-500" htmlFor="desktop-browser-proxy">
              代理模式或地址
            </label>
            <input
              id="desktop-browser-proxy"
              value={draft.browserProxy}
              disabled={busy !== null}
              spellCheck={false}
              placeholder="direct / system / http://127.0.0.1:7890"
              onChange={(event) =>
                setDraft((current) =>
                  current ? { ...current, browserProxy: event.target.value } : current,
                )
              }
              className={FIELD_CLASS}
            />
          </div>
          <div>
            <label
              className="mb-1.5 block text-[11.5px] font-medium text-zinc-500"
              htmlFor="desktop-browser-proxy-bypass"
            >
              追加绕过规则（可选）
            </label>
            <input
              id="desktop-browser-proxy-bypass"
              value={draft.browserProxyBypass}
              disabled={busy !== null}
              spellCheck={false}
              placeholder="*.internal,10.0.0.0/8"
              onChange={(event) =>
                setDraft((current) =>
                  current ? { ...current, browserProxyBypass: event.target.value } : current,
                )
              }
              className={FIELD_CLASS}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null || !proxyDirty}
            onClick={() => void saveProxy()}
            className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy === "proxy" ? "保存中…" : "保存代理配置"}
          </button>
          {proxyDirty ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                if (saved) setDraft(saved);
              }}
              className="text-[12px] text-zinc-500 underline-offset-2 hover:underline"
            >
              放弃修改
            </button>
          ) : null}
        </div>
        <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
          旧环境变量 HL_BROWSER_PROXY / HL_BROWSER_PROXY_BYPASS 仅在未保存过桌面端配置时作为默认值。
        </p>
      </section>
    </div>
  );
}
