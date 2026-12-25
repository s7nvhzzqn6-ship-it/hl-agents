import { useEffect, useState } from "react";
import { api } from "../../core/index.ts";
import {
  currentPushSubscription,
  disablePushNotifications,
  enablePushNotifications,
  isIOSDevice,
  isStandaloneMode,
  pushSupport,
} from "../app/pwa.ts";

/** 手机端 PWA：主屏安装指引与 Web Push 开关（仅当前登录账号） */
export function PwaSection({ active }: { active?: boolean }): React.JSX.Element {
  const [supportReason, setSupportReason] = useState<string | null>(null);
  const [ios, setIos] = useState(false);
  const [standalone, setStandalone] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("default");
  const [subscribed, setSubscribed] = useState(false);
  const [serverCount, setServerCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh(): Promise<void> {
    const support = pushSupport();
    setSupportReason(support.ok ? null : support.reason ?? "当前环境不支持通知");
    setIos(isIOSDevice());
    setStandalone(isStandaloneMode());
    setPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
    const [status, subscription] = await Promise.all([
      api.pushStatus().catch(() => null),
      currentPushSubscription(),
    ]);
    if (status) setServerCount(status.subscriptionCount);
    setSubscribed(Boolean(subscription));
  }

  useEffect(() => {
    if (active === false) return;
    void refresh();
  }, [active]);

  async function enable(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const status = await enablePushNotifications();
      setServerCount(status.subscriptionCount);
      setSubscribed(true);
      setPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
      setMessage("通知已开启：锁屏或后台时，任务完成/需要审批会通过系统通知提醒。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function disable(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const status = await disablePushNotifications();
      setServerCount(status.subscriptionCount);
      setSubscribed(false);
      setMessage("已关闭当前设备的通知。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function test(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.pushTest();
      if (result.sent > 0) setMessage("已发送测试通知，请查看手机通知中心。");
      else setError(result.failed > 0 ? "推送服务发送失败，请稍后重试" : "当前账号没有可用订阅，请先开启通知");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const canEnable = !supportReason && permission !== "denied";

  return (
    <>
      <section className="rounded-xl bg-black/[0.03] p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="text-[11.5px] font-medium text-zinc-500">安装到主屏幕</div>
          <span
            className={
              "rounded-full px-2 py-0.5 text-[11px] " +
              (standalone ? "bg-emerald-500/10 text-emerald-700" : "bg-black/[0.05] text-zinc-500")
            }
          >
            {standalone ? "已从主屏幕运行" : "尚未安装"}
          </span>
        </div>
        <ol className="mt-2 space-y-1 text-[12px] leading-5 text-zinc-600">
          {ios ? (
            <>
              <li>1. 用 Safari 打开当前 HTTPS 地址并登录。</li>
              <li>2. 点底部「分享」→「添加到主屏幕」。</li>
              <li>3. 从主屏幕图标打开，独立全屏运行并开启通知。</li>
            </>
          ) : (
            <>
              <li>1. 用手机浏览器打开当前 HTTPS 地址并登录。</li>
              <li>2. 在浏览器菜单选择「安装应用」或「添加到主屏幕」。</li>
              <li>3. 从桌面图标打开即可全屏使用。</li>
            </>
          )}
        </ol>
        <p className="mt-2 text-[11.5px] leading-4 text-zinc-400">
          主屏幕应用与 Safari 标签页的登录态、通知订阅相互独立，请在主屏幕应用里重新登录并开启通知。
        </p>
      </section>

      <section className="rounded-xl bg-black/[0.03] p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="text-[11.5px] font-medium text-zinc-500">锁屏 / 后台通知</div>
          <span
            className={
              "rounded-full px-2 py-0.5 text-[11px] " +
              (subscribed
                ? "bg-emerald-500/10 text-emerald-700"
                : "bg-black/[0.05] text-zinc-500")
            }
          >
            {subscribed ? "已开启" : "未开启"}
          </span>
        </div>
        {supportReason ? (
          <p className="mt-2 rounded-lg bg-amber-500/[0.08] px-3 py-2 text-[12px] leading-5 text-amber-800">
            {supportReason}
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {permission === "denied" ? (
              <p className="rounded-lg bg-amber-500/[0.08] px-3 py-2 text-[12px] leading-5 text-amber-800">
                系统已拒绝通知：请到 iPhone「设置 → 通知 → HL」中允许通知，再回到这里重试。
              </p>
            ) : null}
            <p className="text-[12px] leading-5 text-zinc-500">
              锁屏或切到后台时实时连接会暂停；任务完成、失败或需要审批时会发送不包含聊天内容/命令/路径的通用通知，点击通知回到对应对话。
            </p>
            {subscribed && serverCount > 0 ? (
              <p className="text-[11.5px] text-zinc-400">
                当前账号已绑定 {serverCount} 台设备的通知。
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {subscribed ? (
                <>
                  <button
                    type="button"
                    onClick={() => void test()}
                    disabled={busy}
                    className="h-8 rounded-lg border border-black/10 bg-white px-3 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-50"
                  >
                    发送测试通知
                  </button>
                  <button
                    type="button"
                    onClick={() => void disable()}
                    disabled={busy}
                    className="h-8 rounded-lg border border-black/10 bg-white px-3 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
                  >
                    关闭本设备通知
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void enable()}
                  disabled={busy || !canEnable}
                  className="h-8 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                >
                  {busy ? "处理中…" : "开启通知"}
                </button>
              )}
            </div>
          </div>
        )}
        {message ? (
          <p className="mt-2 rounded-lg bg-emerald-500/[0.08] px-3 py-2 text-[12px] leading-5 text-emerald-700">
            {message}
          </p>
        ) : null}
        {error ? (
          <p className="mt-2 rounded-lg bg-rose-500/[0.08] px-3 py-2 text-[12px] leading-5 text-rose-700">
            {error}
          </p>
        ) : null}
      </section>

      {ios ? (
        <section className="rounded-xl bg-black/[0.03] p-4">
          <div className="text-[11.5px] font-medium text-zinc-500">自签证书（IP 访问）</div>
          <ol className="mt-2 space-y-1 text-[12px] leading-5 text-zinc-600">
            <li>1. 把桌面端保存的 Gateway 根证书（默认 ~/.hl/gateway-ca.crt）传到 iPhone，或用下方链接下载。</li>
            <li>2. 设置 → 通用 → VPN 与设备管理 → 安装描述文件。</li>
            <li>3. 设置 → 通用 → 关于本机 → 证书信任设置 → 打开对该根证书的完全信任。</li>
            <li>4. 重新用 Safari 打开 https://&lt;Gateway IP&gt;:2026，确认无证书警告后再添加到主屏幕。</li>
          </ol>
          <a
            href="/ca.crt"
            download="gateway-ca.crt"
            className="mt-2 inline-flex h-8 items-center rounded-lg border border-black/10 bg-white px-3 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04]"
          >
            下载 Gateway 根证书
          </a>
          <p className="mt-2 text-[11.5px] leading-4 text-zinc-400">
            需通过 Gateway 用户入口访问时可用；如果仍在提示证书不受信任：删除旧描述文件后重新安装根证书，根证书更换后也需要重新信任。
          </p>
        </section>
      ) : null}
    </>
  );
}
