import { Component, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App, DesktopOverlay } from "@hl/client/ui";
import "@xterm/xterm/css/xterm.css";
// 设计令牌（primitive → semantic）先于组件样式加载；主题只覆盖 semantic 层。
import "../../../packages/client/src/ui/design/tokens.css";
import "./styles.css";
import { installDebugCapture } from "../../../packages/client/src/ui/app/debug.tsx";

const CHUNK_ERROR_PATTERNS = [
  /Importing a module script failed/i,
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Loading chunk [\w-]+ failed/i,
  /ChunkLoadError/i,
];
const CHUNK_RELOAD_KEY = "hl.chunkReloadAt";
let lastChunkReloadAt = 0;

function isChunkLoadError(error: Error | null): boolean {
  if (!error) return false;
  const text = `${error.name} ${error.message}`;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

/** 旧页面引用的懒加载 chunk 已被新构建替换（404）时，强制刷新取新资源；短时间内只自动刷新一次。 */
function reloadForUpdatedChunks(): boolean {
  const now = Date.now();
  try {
    const stored = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? "0");
    if (Number.isFinite(stored)) lastChunkReloadAt = Math.max(lastChunkReloadAt, stored);
    if (now - lastChunkReloadAt < 30_000) return false;
    lastChunkReloadAt = now;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    if (now - lastChunkReloadAt < 30_000) return false;
    lastChunkReloadAt = now;
  }
  return true;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; reloading: boolean }> {
  state = { error: null as Error | null, reloading: false };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("ui crash", error, info.componentStack);
    if (!isChunkLoadError(error) || !reloadForUpdatedChunks()) return;
    this.setState({ reloading: true });
    window.setTimeout(() => window.location.reload(), 60);
  }

  render(): ReactNode {
    if (this.state.error) {
      const chunkError = isChunkLoadError(this.state.error);
      return (
        <div style={{ padding: 24, fontFamily: "system-ui", color: "#18181b" }} role="alert">
          <h1 style={{ fontSize: 18, fontWeight: 600 }}>
            {this.state.reloading ? "应用已更新，正在重新加载…" : "界面加载失败"}
          </h1>
          <p style={{ marginTop: 8, fontSize: 13 }}>
            {this.state.reloading
              ? "检测到新版本资源，正在刷新页面。"
              : chunkError
                ? "页面资源已更新，请点击下方按钮重新加载。"
                : this.state.error.message}
          </p>
          {this.state.reloading ? null : (
            <button
              type="button"
              style={{ marginTop: 12, padding: "8px 12px", borderRadius: 8, border: "1px solid #d4d4d8", cursor: "pointer" }}
              onClick={() => window.location.reload()}
            >
              重新加载
            </button>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");
installDebugCapture();
// Electron 悬浮远程桌面窗：只渲染面板，不加载完整 App。
const isOverlay = new URLSearchParams(window.location.search).get("overlay") === "desktop";
createRoot(root).render(
  <AppErrorBoundary>{isOverlay ? <DesktopOverlay /> : <App />}</AppErrorBoundary>,
);

// PWA 只走生产构建：Vite 开发环境不注册 SW，避免热更新被缓存。
if (!isOverlay && import.meta.env.PROD && "serviceWorker" in navigator && !navigator.userAgent.includes("Electron")) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js")
      .then((registration) => {
        // 首次安装不提示；已有 SW 控制时，新版本激活后提示刷新（sw.js install 里会 skipWaiting）。
        const hadController = Boolean(navigator.serviceWorker.controller);
        let notified = false;
        const notifyUpdateReady = (): void => {
          if (!hadController || notified) return;
          notified = true;
          window.dispatchEvent(new CustomEvent("hl:update-ready"));
        };
        if (registration.waiting) notifyUpdateReady();
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" || installing.state === "activated") notifyUpdateReady();
          });
        });
        if (hadController) {
          navigator.serviceWorker.addEventListener("controllerchange", notifyUpdateReady);
        }
        let lastUpdateCheckAt = 0;
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState !== "visible") return;
          const now = Date.now();
          if (now - lastUpdateCheckAt < 10 * 60 * 1000) return;
          lastUpdateCheckAt = now;
          void registration.update().catch(() => undefined);
        });
      })
      .catch((error) => {
        console.warn("service worker registration failed", error);
      });
  });
}
