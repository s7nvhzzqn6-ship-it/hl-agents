import { useCallback, useEffect, useState } from "react";
import type { DesktopPreferences } from "@hl/contracts";
import { desktopBridge } from "../desktop-bridge.ts";
import {
  BTN_CLASS,
  CARD_CLASS,
  FormField,
  Notice,
  TextInput,
  ToggleRow,
} from "../app/ui/controls.tsx";

/**
 * 全局设置 → 桌面端（仅 Electron）：本机桌面偏好，只影响当前电脑，不随 Host 同步。
 * 包含截屏/录屏时自动隐藏窗口与内置浏览器代理；旧环境变量仅在未保存配置时兜底。
 */
export function DesktopSection({ gatewayEnabled = true }: { gatewayEnabled?: boolean }): React.JSX.Element {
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

  if (loading) return <div className="text-[12.5px] text-zinc-500">加载中…</div>;
  if (!draft) return <div className="text-[12.5px] text-rose-600">{error ?? "桌面端设置不可用"}</div>;

  const proxyDirty = Boolean(
    saved &&
      (saved.browserProxy !== draft.browserProxy ||
        saved.browserProxyBypass !== draft.browserProxyBypass),
  );
  const updateDraft = (patch: Partial<DesktopPreferences>): void => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  return (
    <div className="space-y-4">
      <Notice message={error} />
      <Notice tone="success" message={notice} />

      <section className={CARD_CLASS}>
        <ToggleRow
          title="截屏时自动隐藏窗口"
          description="开启后，系统截屏、录屏和内置截图不会拍到 hl 窗口；关闭后窗口可被正常截取。同时作用于主窗口和悬浮远程桌面窗，切换立即生效。"
          checked={draft.hideFromCapture}
          disabled={busy !== null}
          label="截屏时自动隐藏窗口"
          onChange={(next) => void toggleCapture(next)}
        />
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
          <FormField label="代理模式或地址" htmlFor="desktop-browser-proxy">
            <TextInput
              id="desktop-browser-proxy"
              value={draft.browserProxy}
              disabled={busy !== null}
              spellCheck={false}
              placeholder="direct / system / http://127.0.0.1:7890"
              onChange={(value) => updateDraft({ browserProxy: value })}
            />
          </FormField>
          <FormField label="追加绕过规则（可选）" htmlFor="desktop-browser-proxy-bypass">
            <TextInput
              id="desktop-browser-proxy-bypass"
              value={draft.browserProxyBypass}
              disabled={busy !== null}
              spellCheck={false}
              placeholder="*.internal,10.0.0.0/8"
              onChange={(value) => updateDraft({ browserProxyBypass: value })}
            />
          </FormField>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null || !proxyDirty}
            onClick={() => void saveProxy()}
            className={BTN_CLASS}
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

      {desktopBridge()?.openRemoteClient ? (
        <section className={CARD_CLASS}>
          <div className="text-[12.5px] font-medium text-zinc-800">连接其他电脑</div>
          <p className="mt-1 text-[11.5px] leading-5 text-zinc-500">
            切换到远程客户端模式：当前桌面端只负责窗口与登录，Bot、工作区、目录、终端和桌面操作都在账号选中的那台在线电脑上执行。
          </p>
          <div className="mt-3">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void desktopBridge()?.openRemoteClient?.()}
              className={BTN_CLASS}
            >
              连接其他电脑（远程客户端）…
            </button>
          </div>
        </section>
      ) : null}

      {!gatewayEnabled && desktopBridge()?.useGatewayHostMode ? (
        <section className={CARD_CLASS}>
          <div className="text-[12.5px] font-medium text-zinc-800">连接 Gateway 账号</div>
          <p className="mt-1 text-[11.5px] leading-5 text-zinc-500">
            当前是本地匿名模式（不连接 Gateway）。切回 Gateway 本机 Host 模式后会重启桌面端并进入登录页，使用已保存的 Gateway 地址与账号登录。
          </p>
          <div className="mt-3">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                if (!window.confirm("切回 Gateway 本机 Host 模式？桌面端会重启并进入 Gateway 登录页。")) return;
                void desktopBridge()?.useGatewayHostMode?.().then((result) => {
                  if (result && !result.ok) setError(result.message || "切换失败");
                });
              }}
              className={BTN_CLASS}
            >
              切回 Gateway 本机 Host 模式…
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
