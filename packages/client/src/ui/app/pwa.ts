import { api, type PushStatusView } from "../../core/index.ts";

/** iOS / iPadOS 判定（iPadOS 13+ 桌面模式伪装成 MacIntel）。 */
export function isIOSDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

/** 是否从主屏幕以独立 App 模式运行。 */
export function isStandaloneMode(): boolean {
  if (typeof window === "undefined") return false;
  const standaloneFlag = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return standaloneFlag || window.matchMedia("(display-mode: standalone)").matches;
}

export function pushSupport(): { ok: boolean; reason?: string } {
  if (typeof window === "undefined") return { ok: false, reason: "当前环境不可用" };
  if (!window.isSecureContext) return { ok: false, reason: "需要通过 HTTPS 访问" };
  if (!("serviceWorker" in navigator)) return { ok: false, reason: "当前浏览器不支持 Service Worker" };
  if (typeof Notification === "undefined") return { ok: false, reason: "当前浏览器不支持通知" };
  if (typeof PushManager === "undefined") return { ok: false, reason: "当前浏览器不支持 Web Push" };
  if (navigator.userAgent.includes("Electron")) return { ok: false, reason: "桌面端请使用系统通知" };
  if (isIOSDevice() && !isStandaloneMode()) {
    return { ok: false, reason: "请先添加到主屏幕，再从主屏幕图标打开后开启通知" };
  }
  return { ok: true };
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

async function activeRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration();
  if (existing) return existing;
  return await navigator.serviceWorker.ready.catch(() => null);
}

export async function currentPushSubscription(): Promise<PushSubscription | null> {
  try {
    const registration = await activeRegistration();
    if (!registration) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function enablePushNotifications(): Promise<PushStatusView> {
  const support = pushSupport();
  if (!support.ok) throw new Error(support.reason ?? "当前环境不支持通知");
  const registration = await activeRegistration();
  if (!registration) throw new Error("Service Worker 尚未就绪，请刷新页面后重试");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(permission === "denied" ? "通知权限已被拒绝，请到系统设置里允许" : "没有获得通知权限");
  }
  const status = await api.pushStatus();
  if (!status.publicKey) throw new Error("服务端尚未准备好推送密钥");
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
  return await api.pushSubscribe({ endpoint, keys: { p256dh, auth } });
}

export async function disablePushNotifications(): Promise<PushStatusView> {
  const subscription = await currentPushSubscription();
  if (!subscription) return await api.pushStatus();
  const status = await api.pushUnsubscribe(subscription.endpoint);
  try {
    await subscription.unsubscribe();
  } catch {
    // 服务端未记录时仍尽力退订浏览器侧
  }
  return status;
}

/** 旧 `new Notification` 在 iOS PWA 上不可用：优先走 Service Worker 展示。 */
export async function showWebNotification(
  title: string,
  body: string,
  url = "/",
): Promise<void> {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration) {
      await registration.showNotification(title, {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        data: { url },
      });
      return;
    }
    new Notification(title, { body });
  } catch {
    // 通知展示失败不影响对话
  }
}
