/**
 * 全局设置 → Gateway 账号（桌面端）：配置 Gateway 地址、CA 证书，
 * 查看本机 Host 绑定/隧道状态，退出登录、切换账号并解绑本机 Host。
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "../../core/index.ts";
import { gatewayApi } from "../../core/gateway-api.ts";
import { desktopBridge } from "../desktop-bridge.ts";

interface DesktopGatewayStatus {
  configured: boolean;
  url?: string;
  caCertPath?: string;
  hostId?: string;
}

interface HostGatewayStatus {
  mode?: string;
  url?: string | null;
  bound?: boolean;
  hostId?: string | null;
  link?: string;
  tunnel?: string;
  ownerUserId?: string | null;
  desktopControlUserId?: string | null;
}

const inputCls =
  "h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-900 outline-none focus:border-black/30";
const btnCls =
  "h-9 shrink-0 whitespace-nowrap rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40";
const ghostBtnCls =
  "h-9 shrink-0 whitespace-nowrap rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40";

export function GatewaySection() {
  const bridge = desktopBridge()?.gateway;
  const [desktop, setDesktop] = useState<DesktopGatewayStatus | null>(null);
  const [host, setHost] = useState<HostGatewayStatus | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [caCertPath, setCaCertPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [desktopStatus, hostRes, me] = await Promise.all([
        bridge?.status().catch(() => null) ?? Promise.resolve(null),
        fetch("/api/desktop/gateway", { credentials: "same-origin" })
          .then(async (res) => (res.ok ? ((await res.json()) as HostGatewayStatus) : null))
          .catch(() => null),
        gatewayApi.me().catch(() => null),
      ]);
      setDesktop(desktopStatus);
      setHost(hostRes);
      setAccount(me?.user?.name ?? null);
      setUrl(desktopStatus?.url ?? hostRes?.url ?? "");
      setCaCertPath(desktopStatus?.caCertPath ?? "");
      setError(null);
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  async function chooseCa(): Promise<void> {
    if (!bridge) return;
    const picked = await bridge.chooseCa().catch(() => null);
    if (picked?.ok && !picked.canceled && picked.path) setCaCertPath(picked.path);
  }

  async function save(): Promise<void> {
    if (!bridge) return;
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const result = await bridge.save({ url: url.trim(), caCertPath: caCertPath.trim() });
      if (!result.ok) {
        setError(result.message || "保存失败");
        return;
      }
      setNotice("配置已保存，应用正在重启以连接新的 Gateway…");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function logout(): Promise<void> {
    setBusy("logout");
    setError(null);
    try {
      await api.logout().catch(() => undefined);
      window.location.reload();
    } finally {
      setBusy(null);
    }
  }

  async function switchAccount(): Promise<void> {
    if (!window.confirm("切换账号会解绑本机 Host 并退出当前 Gateway 账号，确定继续？")) return;
    setBusy("switch");
    setError(null);
    setNotice(null);
    try {
      if (host?.bound) {
        const res = await fetch("/api/desktop/gateway/unbind", {
          method: "POST",
          credentials: "same-origin",
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
          throw new Error(body?.error?.message || "解绑本机 Host 失败");
        }
      }
      await api.logout().catch(() => undefined);
      if (bridge) {
        setNotice("正在清理登录态并重启…");
        await bridge.reset();
      } else {
        window.location.reload();
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  const online = host?.tunnel === "connected";
  const bound = Boolean(host?.bound || desktop?.configured && desktop?.hostId);

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-medium text-zinc-900">Gateway 统一账号</div>
            <p className="mt-1 text-[12px] leading-5 text-zinc-500">
              账号只在 Gateway 管理；桌面端登录后会自动注册并绑定当前 Host。
            </p>
          </div>
          <button type="button" onClick={() => void load()} disabled={busy !== null || loading} className={ghostBtnCls}>
            刷新
          </button>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="rounded-xl border border-black/[0.06] bg-white p-3">
            <div className="text-[11px] text-zinc-400">当前账号</div>
            <div className="mt-0.5 text-[13px] font-medium text-zinc-900">{account ?? "未登录 / 不可用"}</div>
          </div>
          <div className="rounded-xl border border-black/[0.06] bg-white p-3">
            <div className="text-[11px] text-zinc-400">本机 Host</div>
            <div className="mt-0.5 text-[13px] font-medium text-zinc-900">
              {host?.hostId || desktop?.hostId || (bound ? "已绑定" : "未绑定")}
              <span className={"ml-2 text-[11.5px] " + (online ? "text-emerald-600" : "text-zinc-400")}>
                {online ? "在线" : host?.bound ? "离线" : "未连接"}
              </span>
            </div>
          </div>
          <div className="rounded-xl border border-black/[0.06] bg-white p-3 sm:col-span-2">
            <div className="text-[11px] text-zinc-400">Gateway / 隧道</div>
            <div className="mt-0.5 truncate text-[12px] text-zinc-700">{host?.url || desktop?.url || "未配置"}</div>
            <div className="mt-1 text-[11px] text-zinc-400">
              账号模式：{host?.mode === "gateway" ? "Gateway 统一账号" : host?.mode === "local" ? "独立单机模式" : "—"} · 事件连接：{host?.link ?? "—"} · 隧道：{host?.tunnel ?? "—"}
            </div>
          </div>
        </div>
      </section>

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="text-[13px] font-medium text-zinc-900">Gateway 连接配置</div>
        {!bridge ? (
          <p className="mt-2 text-[12px] leading-5 text-zinc-500">
            当前页面不是桌面端（或未注入桌面桥接），不能修改本机 Gateway 配置；请在安装桌面端后于「Gateway 账号」里修改。
          </p>
        ) : (
          <>
            <div className="mt-3 grid grid-cols-1 gap-2">
              <label className="block">
                <span className="text-[11.5px] text-zinc-500">Gateway 地址</span>
                <input
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://111.228.50.55:2025"
                  className={inputCls + " mt-1"}
                  spellCheck={false}
                />
              </label>
              <label className="block">
                <span className="text-[11.5px] text-zinc-500">根证书路径（纯 IP 自签 HTTPS 时需要）</span>
                <div className="mt-1 flex gap-2">
                  <input
                    value={caCertPath}
                    onChange={(event) => setCaCertPath(event.target.value)}
                    placeholder="CA 根证书 .crt / .pem 路径"
                    className={inputCls}
                    spellCheck={false}
                  />
                  <button type="button" onClick={() => void chooseCa()} disabled={busy !== null} className={ghostBtnCls}>
                    选择文件
                  </button>
                </div>
              </label>
            </div>
            <p className="mt-2 text-[11.5px] leading-4 text-zinc-400">
              修改地址或证书后会自动重启桌面端；更换 Gateway 地址会清除本机旧绑定，重新登录后再自动绑定。
            </p>
            <button type="button" onClick={() => void save()} disabled={busy !== null || !url.trim()} className={btnCls + " mt-3"}>
              {busy === "save" ? "保存中…" : "保存并重启"}
            </button>
          </>
        )}
      </section>

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="text-[13px] font-medium text-zinc-900">登录与绑定</div>
        <p className="mt-1 text-[12px] leading-5 text-zinc-500">
          退出登录只清除当前浏览器会话；切换账号会先解绑本机 Host（删除 Gateway 记录和本机身份文件），重启后用新账号登录时会重新自动绑定。
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => void logout()} disabled={busy !== null} className={ghostBtnCls}>
            {busy === "logout" ? "退出中…" : "退出登录"}
          </button>
          <button type="button" onClick={() => void switchAccount()} disabled={busy !== null} className={ghostBtnCls}>
            {busy === "switch" ? "处理中…" : "切换账号并解绑本机"}
          </button>
        </div>
      </section>

      {error ? <p className="text-[12px] text-red-600">{error}</p> : null}
      {notice ? <p className="text-[12px] text-emerald-600">{notice}</p> : null}
    </div>
  );
}
