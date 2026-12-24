import { Component, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App, DesktopOverlay } from "@hl/client/ui";
import "@xterm/xterm/css/xterm.css";
// 设计令牌（primitive → semantic）先于组件样式加载；主题只覆盖 semantic 层。
import "../../../packages/client/src/ui/design/tokens.css";
import "./styles.css";

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("ui crash", error, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, fontFamily: "system-ui", color: "#18181b" }} role="alert">
          <h1 style={{ fontSize: 18, fontWeight: 600 }}>界面加载失败</h1>
          <p style={{ marginTop: 8, fontSize: 13 }}>{this.state.error.message}</p>
          <button
            type="button"
            style={{ marginTop: 12, padding: "8px 12px", borderRadius: 8, border: "1px solid #d4d4d8", cursor: "pointer" }}
            onClick={() => window.location.reload()}
          >
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");
// Electron 悬浮远程桌面窗：只渲染面板，不加载完整 App。
const isOverlay = new URLSearchParams(window.location.search).get("overlay") === "desktop";
createRoot(root).render(
  <AppErrorBoundary>{isOverlay ? <DesktopOverlay /> : <App />}</AppErrorBoundary>,
);

// PWA 只走生产构建：Vite 开发环境不注册 SW，避免热更新被缓存。
if (!isOverlay && import.meta.env.PROD && "serviceWorker" in navigator && !navigator.userAgent.includes("Electron")) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.warn("service worker registration failed", error);
    });
  });
}
