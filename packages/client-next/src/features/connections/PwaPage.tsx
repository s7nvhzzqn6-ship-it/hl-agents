import { useCallback, useEffect, useState } from "react";
import type { WebMeta } from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ErrorState,
  LoadingState,
} from "../../ui/kit/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { errorMessage } from "./utils.ts";

type PushPermissionState = NotificationPermission | "unsupported";
type PushStatus = Awaited<ReturnType<typeof api.pushStatus>>;

function detectPushSupport(): { ok: boolean; reason?: string } {
  if (typeof window === "undefined") return { ok: false, reason: "当前环境不可用" };
  if (!window.isSecureContext) return { ok: false, reason: "需要通过 HTTPS 访问" };
  if (!("serviceWorker" in navigator)) {
    return { ok: false, reason: "当前浏览器不支持 Service Worker" };
  }
  if (typeof Notification === "undefined") {
    return { ok: false, reason: "当前浏览器不支持通知" };
  }
  if (typeof PushManager === "undefined") {
    return { ok: false, reason: "当前浏览器不支持 Web Push" };
  }
  if (navigator.userAgent.includes("Electron")) {
    return { ok: false, reason: "桌面端请使用系统通知" };
  }
  if (isIosDevice() && !isStandaloneMode()) {
    if (isIosAlternativeBrowser()) {
      return { ok: false, reason: "请用 Safari 打开本页面并添加到主屏幕，再从主屏幕打开后开启通知" };
    }
    return { ok: false, reason: "请先添加到主屏幕，再从主屏幕图标打开后开启通知" };
  }
  return { ok: true };
}

const PUSH_DISABLED_KEY = "hl.push.disabled";

function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function isIosAlternativeBrowser(): boolean {
  if (!isIosDevice()) return false;
  return /CriOS|FxiOS|EdgiOS|OPiOS|MicroMessenger|MQQBrowser|QQ\/|Weibo|DingTalk|AlipayClient|UCBrowser|baiduboxapp|SogouMobile/i.test(
    navigator.userAgent,
  );
}

function isStandaloneMode(): boolean {
  if (typeof window === "undefined") return false;
  const standaloneFlag = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return standaloneFlag || window.matchMedia("(display-mode: standalone)").matches;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) {
    bytes[index] = raw.charCodeAt(index);
  }
  return bytes;
}

async function currentPushSubscription(): Promise<PushSubscription | null> {
  try {
    if (!("serviceWorker" in navigator)) return null;
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
      <div className="text-[11px] text-[var(--text-3)]">{label}</div>
      <div className="mt-0.5 break-words text-[12.5px] font-medium text-[var(--text-1)]">
        {value}
      </div>
    </div>
  );
}

export function PwaPage() {
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const [pushStatus, setPushStatus] = useState<PushStatus | null>(null);
  const [support, setSupport] = useState(() => detectPushSupport());
  const [ios, setIos] = useState(() => isIosDevice());
  const [standalone, setStandalone] = useState(() => isStandaloneMode());
  const [permission, setPermission] = useState<PushPermissionState>(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );
  const [subscribed, setSubscribed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [metaRes, pushRes] = await Promise.all([api.meta(), api.pushStatus()]);
      setMeta(metaRes);
      setPushStatus(pushRes);
      setSupport(detectPushSupport());
      setIos(isIosDevice());
      setStandalone(isStandaloneMode());
      setPermission(
        typeof Notification === "undefined" ? "unsupported" : Notification.permission,
      );
      setSubscribed(Boolean(await currentPushSubscription()));
    } catch (caught) {
      setLoadError(errorMessage(caught, "无法读取推送状态"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const enable = async (): Promise<void> => {
    if (busy) return;
    setBusy("enable");
    setError(null);
    setMessage(null);
    try {
      const supportNow = detectPushSupport();
      setSupport(supportNow);
      if (!supportNow.ok) throw new Error(supportNow.reason ?? "当前环境不支持通知");
      const nextPermission = await Notification.requestPermission();
      setPermission(nextPermission);
      if (nextPermission !== "granted") {
        throw new Error(
          nextPermission === "denied"
            ? "通知权限已被拒绝，请到系统设置里允许"
            : "没有获得通知权限",
        );
      }
      const status = await api.pushStatus();
      setPushStatus(status);
      if (!status.publicKey) throw new Error("服务端尚未准备好推送密钥");
      let registration = await navigator.serviceWorker.getRegistration();
      if (!registration) registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(status.publicKey),
        });
      }
      const json = subscription.toJSON();
      const endpoint = json.endpoint ?? subscription.endpoint;
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!endpoint || !p256dh || !auth) throw new Error("推送订阅缺少必要字段");
      const nextStatus = await api.pushSubscribe({ endpoint, keys: { p256dh, auth } });
      try {
        localStorage.removeItem(PUSH_DISABLED_KEY);
      } catch {
        // 忽略隐私模式写入失败
      }
      setPushStatus(nextStatus);
      setSubscribed(true);
      setMessage("通知已开启：锁屏或后台时，任务完成/需要审批会通过系统通知提醒。");
    } catch (caught) {
      setError(errorMessage(caught, "开启通知失败"));
    } finally {
      setBusy(null);
    }
  };

  const disable = async (): Promise<void> => {
    if (busy) return;
    setBusy("disable");
    setError(null);
    setMessage(null);
    try {
      try {
        localStorage.setItem(PUSH_DISABLED_KEY, "1");
      } catch {
        // 忽略隐私模式写入失败
      }
      const subscription = await currentPushSubscription();
      if (subscription) {
        await api.pushUnsubscribe(subscription.endpoint).catch(() => undefined);
        await subscription.unsubscribe().catch(() => undefined);
      }
      const nextStatus = await api.pushStatus();
      setPushStatus(nextStatus);
      setSubscribed(false);
      setMessage("已关闭当前设备的通知。");
    } catch (caught) {
      setError(errorMessage(caught, "关闭通知失败"));
    } finally {
      setBusy(null);
    }
  };

  const test = async (): Promise<void> => {
    if (busy) return;
    setBusy("test");
    setError(null);
    setMessage(null);
    try {
      const result = await api.pushTest();
      if (result.sent > 0) setMessage("已发送测试通知，请查看手机通知中心。");
      else if (result.failed > 0) setError("推送服务发送失败，请稍后重试");
      else setError("当前账号没有可用订阅，请先开启通知");
    } catch (caught) {
      setError(errorMessage(caught, "发送测试通知失败"));
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <PageHeader
      title="手机端与通知"
      subtitle="把应用安装到手机主屏幕，并开启锁屏/后台的任务完成与审批通知。"
      actions={
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void refresh()}
          disabled={loading || busy !== null}
          aria-label="刷新"
          title="刷新"
        >
          刷新
        </Button>
      }
    />
  );

  if (loading && !meta && !pushStatus) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在读取推送状态…" />
      </PageLayout>
    );
  }

  if (loadError && !meta) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="无法读取推送状态"
          message={loadError}
          onRetry={() => void refresh()}
        />
      </PageLayout>
    );
  }

  const permissionLabel =
    permission === "unsupported"
      ? "不支持"
      : permission === "granted"
        ? "已允许"
        : permission === "denied"
          ? "已拒绝"
          : "未授权";
  const subscriptionCount = pushStatus?.subscriptionCount ?? 0;
  const hasPublicKey = Boolean(pushStatus?.publicKey);
  const canEnable = support.ok && permission !== "denied" && hasPublicKey;

  return (
    <PageLayout header={header}>
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>安装到主屏幕</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                {meta?.host.publicUrl
                  ? `当前访问入口：${meta.host.publicUrl}`
                  : "通过 Gateway 用户入口访问时可用"}
              </p>
            </div>
            <Badge tone={standalone ? "success" : "neutral"}>
              {standalone ? "已从主屏幕运行" : "尚未安装"}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-2">
            <ol className="space-y-1 text-[12px] leading-5 text-[var(--text-2)]">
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
            <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
              主屏幕应用与浏览器标签页的登录态、通知订阅相互独立，请在主屏幕应用里重新登录并开启通知。
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>锁屏 / 后台通知</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                通过浏览器 Web Push 接收任务完成与审批提醒。
              </p>
            </div>
            <Badge
              tone={
                !support.ok ? "warning" : subscribed ? "success" : "neutral"
              }
            >
              {!support.ok ? "当前环境不支持" : subscribed ? "已开启" : "未开启"}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            {!support.ok ? (
              <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_28%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2.5 text-[12px] leading-5 text-[var(--warning)]">
                {support.reason ?? "当前环境不支持通知"}
              </div>
            ) : (
              <>
                {permission === "denied" ? (
                  <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_28%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2.5 text-[12px] leading-5 text-[var(--warning)]">
                    系统已拒绝通知：请到系统通知设置中允许本应用，再回到这里重试。
                  </div>
                ) : null}
                <p className="text-[12px] leading-5 text-[var(--text-2)]">
                  锁屏或切到后台时实时连接会暂停；任务完成、失败或需要审批时会发送不包含聊天内容/命令/路径的通用通知，点击通知回到对应对话。
                </p>
                <div className="grid gap-2 sm:grid-cols-3">
                  <InfoTile label="通知权限" value={permissionLabel} />
                  <InfoTile
                    label="本设备订阅"
                    value={subscribed ? "已订阅" : "未订阅"}
                  />
                  <InfoTile
                    label="账号已绑定设备"
                    value={subscriptionCount > 0 ? `${subscriptionCount} 台` : "暂无"}
                  />
                </div>
                {!hasPublicKey ? (
                  <div className="rounded-lg bg-[var(--surface-2)] px-3 py-2 text-[11.5px] leading-4 text-[var(--text-3)]">
                    服务端尚未配置推送密钥（VAPID public key），暂时无法开启 Web Push。
                  </div>
                ) : null}
              </>
            )}

            {support.ok ? (
              <div className="flex flex-wrap items-center gap-2">
                {subscribed ? (
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busy === "test"}
                      disabled={busy !== null}
                      onClick={() => void test()}
                    >
                      发送测试通知
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={busy === "disable"}
                      disabled={busy !== null}
                      onClick={() => void disable()}
                    >
                      关闭本设备通知
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={busy === "enable"}
                    disabled={busy !== null || !canEnable}
                    onClick={() => void enable()}
                  >
                    开启通知
                  </Button>
                )}
                {permission === "default" ? (
                  <span className="text-[11.5px] text-[var(--text-3)]">
                    点击后将请求浏览器通知权限
                  </span>
                ) : null}
              </div>
            ) : null}

            {message ? (
              <div className="rounded-lg bg-[color-mix(in_srgb,var(--success)_8%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--success)]">
                {message}
              </div>
            ) : null}
            {error ? (
              <div className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--danger)]">
                {error}
              </div>
            ) : null}
          </CardContent>
        </Card>

        {ios ? (
          <Card>
            <CardHeader>
              <div>
                <CardTitle>自签证书（IP 访问）</CardTitle>
                <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  通过纯 IP 自签 HTTPS 访问时需要先信任 Gateway 根证书。
                </p>
              </div>
            </CardHeader>
            <CardContent className="space-y-2">
              <ol className="space-y-1 text-[12px] leading-5 text-[var(--text-2)]">
                <li>1. 把桌面端保存的 Gateway 根证书（默认 ~/.hl/gateway-ca.crt）传到 iPhone，或用下方链接下载。</li>
                <li>2. 设置 → 通用 → VPN 与设备管理 → 安装描述文件。</li>
                <li>3. 设置 → 通用 → 关于本机 → 证书信任设置 → 打开对该根证书的完全信任。</li>
                <li>4. 重新用 Safari 打开当前地址，确认无证书警告后再添加到主屏幕。</li>
              </ol>
              <a
                href="/ca.crt"
                download="gateway-ca.crt"
                className="inline-flex h-8 items-center rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-3 text-[12px] font-medium text-[var(--text-1)] transition hover:bg-[var(--surface-2)]"
              >
                下载 Gateway 根证书
              </a>
            </CardContent>
          </Card>
        ) : null}

        {meta ? (
          <Card>
            <CardHeader>
              <div>
                <CardTitle>运行环境</CardTitle>
                <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  当前 Host 与 PWA 基础状态
                </p>
              </div>
            </CardHeader>
            <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <InfoTile label="Host" value={meta.host.name} />
              <InfoTile label="版本" value={meta.host.version} />
              <InfoTile label="系统" value={meta.host.os} />
              <InfoTile label="API 版本" value={`v${meta.apiVersion}`} />
              <InfoTile
                label="访问地址"
                value={meta.host.publicUrl ?? "未配置公网地址"}
              />
              <InfoTile
                label="Gateway 模式"
                value={meta.gatewayMode === false ? "本地匿名模式" : "Gateway 统一账号"}
              />
            </CardContent>
          </Card>
        ) : null}
      </div>
    </PageLayout>
  );
}

