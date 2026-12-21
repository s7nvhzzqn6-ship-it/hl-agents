import { useCallback, useEffect, useState } from "react";
import type { FrpConfig, FrpStatus } from "@hl/contracts";
import { desktopBridge } from "../desktop-bridge.ts";

/**
 * 云端映射（frp）配置卡片。仅 Electron 桌面端可用（Web 端没有 frp bridge，整块隐藏）。
 * 配置通过 IPC 交给主进程保存到 desktop.json，界面不接触任何配置文件。
 */
export function FrpSection(): React.JSX.Element | null {
  const bridge = desktopBridge()?.frp;
  const [status, setStatus] = useState<FrpStatus | null>(null);
  const [serverAddr, setServerAddr] = useState("");
  const [serverPort, setServerPort] = useState("1995");
  const [token, setToken] = useState("");
  const [remotePort, setRemotePort] = useState("1996");
  const [publicUrl, setPublicUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!bridge) return;
    try {
      const next = await bridge.status();
      setStatus(next);
      const config = next.config;
      if (config) {
        setServerAddr(config.serverAddr);
        setServerPort(String(config.serverPort));
        setToken(config.token.includes("****") ? "" : config.token);
        setRemotePort(String(config.remotePort));
        setPublicUrl(config.publicUrl);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    void load();
    const unsubscribe = bridge.subscribe(setStatus);
    return unsubscribe;
  }, [bridge, load]);

  if (!bridge) return null;

  function generateToken(): void {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    setToken(
      Array.from(bytes, (b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[b % 62]).join(""),
    );
  }

  async function save(enabled: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const config: FrpConfig = {
        enabled,
        serverAddr: serverAddr.trim(),
        serverPort: Number(serverPort),
        token: token.trim(),
        remotePort: Number(remotePort),
        publicUrl: publicUrl.trim(),
      };
      const result = await bridge!.save(config);
      if (!result.ok) {
        setError(result.message ?? "保存失败");
        return;
      }
      const next = await bridge!.status();
      setStatus(next);
      // 文案跟随真实状态，避免状态已 running 时仍显示「正在连接」
      if (!enabled) setNotice("云端映射已关闭");
      else if (next.state === "running") setNotice("云端映射已连接");
      else setNotice(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const state = status?.state ?? "stopped";
  const stateLabel =
    state === "running"
      ? "已连接云端"
      : state === "starting"
        ? "连接中…"
        : state === "error"
          ? "连接异常"
          : "未连接";
  const stateColor =
    state === "running"
      ? "bg-emerald-500"
      : state === "error"
        ? "bg-rose-500"
        : state === "starting"
          ? "bg-amber-500"
          : "bg-zinc-400";

  return (
    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="flex items-center justify-between">
        <div className="text-[11.5px] font-medium text-zinc-500">云端映射 (frp)</div>
        <div className="flex items-center gap-1.5 text-[11.5px] text-zinc-600">
          <span className={`h-1.5 w-1.5 rounded-full ${stateColor}`} />
          {stateLabel}
        </div>
      </div>
      <p className="mt-1.5 text-[12px] leading-5 text-zinc-500">
        配置后桌面端会自动连接云服务器；手机扫码即可从任意网络访问。配置只保存在本机，无需编辑文件。
      </p>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07] sm:col-span-2">
          <span className="text-[12px] text-zinc-500">云服务器地址</span>
          <input
            value={serverAddr}
            onChange={(event) => setServerAddr(event.target.value)}
            placeholder="111.228.50.55"
            className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[13px] text-zinc-900 focus:outline-none"
          />
        </label>
        <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
          <span className="text-[12px] text-zinc-500">服务端口</span>
          <input
            value={serverPort}
            onChange={(event) => setServerPort(event.target.value)}
            inputMode="numeric"
            className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[13px] text-zinc-900 focus:outline-none"
          />
        </label>
        <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
          <span className="text-[12px] text-zinc-500">远程映射端口</span>
          <input
            value={remotePort}
            onChange={(event) => setRemotePort(event.target.value)}
            inputMode="numeric"
            className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[13px] text-zinc-900 focus:outline-none"
          />
        </label>
        <label className="col-span-2 block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
          <span className="text-[12px] text-zinc-500">连接令牌</span>
          <div className="mt-1 flex items-center gap-2">
            <input
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder={token ? "" : "已保存令牌，留空即保持不变；首次请填写"}
              className="h-8 min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-[13px] text-zinc-900 focus:outline-none"
            />
            <button
              type="button"
              onClick={generateToken}
              className="shrink-0 rounded-lg border border-black/10 px-2 py-1 text-[11.5px] text-zinc-600 transition hover:bg-black/[0.04]"
            >
              随机生成
            </button>
          </div>
        </label>
        <label className="col-span-2 block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
          <span className="text-[12px] text-zinc-500">云端访问地址（扫码用）</span>
          <input
            value={publicUrl}
            onChange={(event) => setPublicUrl(event.target.value)}
            placeholder="http://111.228.50.55:1996 或 https://hl.example.com"
            className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[13px] text-zinc-900 focus:outline-none"
          />
        </label>
      </div>

      {status?.message ? (
        <p className="mt-2 text-[11.5px] leading-4 text-zinc-500">{status.message}</p>
      ) : null}
      {error ? <p className="mt-2 text-[12px] leading-4 text-rose-600">{error}</p> : null}
      {notice ? <p className="mt-2 text-[12px] leading-4 text-emerald-700">{notice}</p> : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void save(true)}
          disabled={busy}
          className="h-8 rounded-lg border border-black/10 bg-black/[0.04] px-3 text-[12px] text-zinc-800 transition hover:bg-black/[0.08] disabled:opacity-50"
        >
          {busy ? "处理中…" : "保存并连接"}
        </button>
        <button
          type="button"
          onClick={() => void bridge!.reconnect()}
          disabled={busy}
          className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
        >
          重新连接
        </button>
        <button
          type="button"
          onClick={() => void bridge!.disconnect()}
          disabled={busy}
          className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
        >
          断开
        </button>
      </div>
    </section>
  );
}
