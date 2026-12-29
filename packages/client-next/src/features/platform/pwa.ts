import { api } from "../../core/index.ts";
import { desktopBridge } from "./desktop-bridge.ts";

/** 推送状态视图类型由 core api 返回值推导（新 core 尚未直接导出该类型）。 */
export type PushStatusView = Awaited<ReturnType<typeof api.pushStatus>>;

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

/** iOS 上非 Safari 浏览器（含 App 内置 WebView）：无法添加到主屏幕，也不会以 standalone 运行。 */
export function isIOSAlternativeBrowser(): boolean {
  if (!isIOSDevice()) return false;
  return /CriOS|FxiOS|EdgiOS|OPiOS|MicroMessenger|MQQBrowser|QQ\/|Weibo|DingTalk|AlipayClient|UCBrowser|baiduboxapp|SogouMobile/i.test(
    navigator.userAgent,
  );
}

export function pushSupport(): { ok: boolean; reason?: string } {
  if (typeof window === "undefined") return { ok: false, reason: "当前环境不可用" };
  if (!window.isSecureContext) return { ok: false, reason: "需要通过 HTTPS 访问" };
  if (!("serviceWorker" in navigator)) return { ok: false, reason: "当前浏览器不支持 Service Worker" };
  if (typeof Notification === "undefined") return { ok: false, reason: "当前浏览器不支持通知" };
  if (typeof PushManager === "undefined") return { ok: false, reason: "当前浏览器不支持 Web Push" };
  if (navigator.userAgent.includes("Electron")) return { ok: false, reason: "桌面端请使用系统通知" };
  if (isIOSDevice() && !isStandaloneMode()) {
    if (isIOSAlternativeBrowser()) {
      return { ok: false, reason: "请用 Safari 打开本页面并添加到主屏幕，再从主屏幕打开后开启通知" };
    }
    return { ok: false, reason: "请先添加到主屏幕，再从主屏幕图标打开后开启通知" };
  }
  return { ok: true };
}

/** 当前浏览器通知权限；不支持 Notification 时返回 "unsupported"。 */
export function notificationPermission(): NotificationPermission | "unsupported" {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

/** 请求浏览器通知权限（需在用户手势中调用）。 */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (typeof Notification === "undefined") throw new Error("当前浏览器不支持通知");
  return Notification.requestPermission();
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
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
  const subscribedStatus = await api.pushSubscribe({ endpoint, keys: { p256dh, auth } });
  try {
    localStorage.removeItem(PUSH_DISABLED_KEY);
  } catch {
    // 忽略隐私模式写入失败
  }
  return subscribedStatus;
}

const PUSH_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const PUSH_DISABLED_KEY = "hl.push.disabled";
let lastPushSyncAt = 0;

/**
 * 静默对齐推送订阅：iOS 上 `getSubscription()` 可能拿到旧端点、`pushsubscriptionchange` 也不可靠，
 * 所以启动/回前台时主动检查一次。无权限、用户手动关闭过通知或环境不支持时直接跳过，不阻塞界面。
 */
export async function syncPushSubscription(force = false): Promise<PushStatusView | null> {
  if (typeof window === "undefined" || !window.isSecureContext) return null;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return null;
  if (!("serviceWorker" in navigator) || typeof PushManager === "undefined") return null;
  if (navigator.userAgent.includes("Electron")) return null;
  if (isIOSDevice() && (!isStandaloneMode() || isIOSAlternativeBrowser())) return null;
  try {
    // 用户之前主动点过“关闭本设备通知”时不要自动重新订阅
    if (localStorage.getItem(PUSH_DISABLED_KEY) === "1") return null;
  } catch {
    // localStorage 不可用时按未关闭处理
  }
  const now = Date.now();
  if (!force && now - lastPushSyncAt < PUSH_SYNC_INTERVAL_MS) return null;
  lastPushSyncAt = now;
  try {
    const registration = await activeRegistration();
    if (!registration) return null;
    let subscription = await registration.pushManager.getSubscription().catch(() => null);
    if (!subscription) {
      const status = await api.pushStatus();
      if (!status.publicKey) return null;
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(status.publicKey),
      });
    }
    const json = subscription.toJSON();
    const endpoint = json.endpoint ?? subscription.endpoint;
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!endpoint || !p256dh || !auth) return null;
    return await api.pushSubscribe({ endpoint, keys: { p256dh, auth } });
  } catch {
    return null;
  }
}

export async function disablePushNotifications(): Promise<PushStatusView> {
  try {
    localStorage.setItem(PUSH_DISABLED_KEY, "1");
  } catch {
    // 忽略隐私模式写入失败
  }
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

type BadgeNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/** 主屏 PWA 图标角标（iOS 16.4+ / Android Chrome 支持；不支持时静默忽略） */
export function setAppBadgeCount(count: number): void {
  if (typeof navigator === "undefined") return;
  const nav = navigator as BadgeNavigator;
  if (typeof nav.setAppBadge !== "function" && typeof nav.clearAppBadge !== "function") return;
  try {
    if (count > 0 && typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(count).catch(() => undefined);
    } else if (typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => undefined);
    } else if (typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(0).catch(() => undefined);
    }
  } catch {
    // 角标失败不影响主流程
  }
}

/** 旧 `new Notification` 在 iOS PWA 上不可用：优先走 Service Worker 展示。 */
export async function showWebNotification(
  title: string,
  body: string,
  url = "/",
): Promise<void> {
  const bridge = desktopBridge();
  if (bridge?.notify) {
    bridge.notify(title, body);
    return;
  }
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
