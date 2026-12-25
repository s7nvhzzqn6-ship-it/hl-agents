/* HL Agents PWA service worker: caches static shell/assets only, never API/auth/SSE data. */
const VERSION = "hl-pwa-v3";
const SHELL_CACHE = VERSION + "-shell";
const ASSET_CACHE = VERSION + "-assets";
const SHELL_URLS = [
  "/",
  "/manifest.webmanifest",
  "/favicon.png",
  "/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.all(
        SHELL_URLS.map(async (url) => {
          try {
            const response = await fetch(url, { cache: "no-cache" });
            if (response.ok) await cache.put(url, response);
          } catch {
            // 单个图标/壳资源失败不阻塞 SW 安装
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith("hl-pwa-") && name !== SHELL_CACHE && name !== ASSET_CACHE)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

function isAuthOrApi(url) {
  return url.pathname.startsWith("/api/") || url.pathname === "/auth";
}

function isStaticAsset(request, url) {
  if (request.destination === "font" || request.destination === "style") return true;
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/fonts/") || url.pathname.startsWith("/icons/")) {
    return true;
  }
  return ["/favicon.png", "/apple-touch-icon.png"].includes(url.pathname);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || isAuthOrApi(url)) return;
  if (request.headers.has("range")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok && url.pathname === "/" && !url.searchParams.has("token")) {
            const cache = await caches.open(SHELL_CACHE);
            await cache.put("/", response.clone());
          }
          return response;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          const cached = await cache.match("/");
          return cached || new Response("离线状态下页面不可用，请恢复网络后重试。", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
      })(),
    );
    return;
  }

  if (!isStaticAsset(request, url)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(ASSET_CACHE);
      const cached = await cache.match(request);
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      } catch {
        return cached || Response.error();
      }
    })(),
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = typeof payload.title === "string" && payload.title ? payload.title : "HL Agents";
  const options = {
    body: typeof payload.body === "string" ? payload.body : "",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { url: typeof payload.url === "string" && payload.url ? payload.url : "/" },
    tag: typeof payload.tag === "string" && payload.tag ? payload.tag : "hl-notification",
    renotify: false,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let targetUrl = "/";
  try {
    targetUrl = new URL(event.notification.data?.url || "/", self.location.origin).href;
  } catch {
    targetUrl = new URL("/", self.location.origin).href;
  }
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        try {
          await client.focus();
          // 已打开的 SPA 自己路由，避免整页刷新丢状态；由页面监听 hl:navigate 处理。
          client.postMessage({ type: "hl:navigate", url: targetUrl });
          return;
        } catch {
          // 无法 postMessage 时退回 navigate / openWindow
        }
        if (client.url !== targetUrl && "navigate" in client) {
          try {
            await client.navigate(targetUrl);
            return;
          } catch {
            // 继续尝试其它窗口
          }
        } else {
          return;
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

// 浏览器轮换推送订阅时尝试自动补报；不依赖该事件是否触发，页面启动/回前台也会主动对齐。
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const statusRes = await fetch("/api/push/status", { credentials: "same-origin", cache: "no-store" });
        if (!statusRes.ok) return;
        const status = await statusRes.json();
        if (!status || typeof status.publicKey !== "string" || !status.publicKey) return;
        const subscription =
          event.newSubscription ||
          (await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(status.publicKey),
          }));
        const json = typeof subscription.toJSON === "function" ? subscription.toJSON() : subscription;
        const endpoint = json.endpoint || subscription.endpoint;
        const p256dh = json.keys && json.keys.p256dh;
        const auth = json.keys && json.keys.auth;
        if (!endpoint || !p256dh || !auth) return;
        await fetch("/api/push/subscribe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ subscription: { endpoint, keys: { p256dh, auth } } }),
        });
      } catch {
        // 下次回前台由页面 syncPushSubscription 兜底
      }
    })(),
  );
});
