import { Component, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App, DesktopOverlay, ScreenshotOverlayApp, installDebugCapture } from "@hl/client-next";
import "../../../packages/client-next/src/ui/design/tokens.css";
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
        <div role="alert" style={{ padding: 24, fontFamily: "system-ui", color: "#1f1e1c" }}>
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

installDebugCapture();
const overlayMode = new URLSearchParams(window.location.search).get("overlay");
createRoot(document.getElementById("root")!).render(
  <AppErrorBoundary>
    {overlayMode === "desktop" ? (
      <DesktopOverlay />
    ) : overlayMode === "screenshot" ? (
      <ScreenshotOverlayApp />
    ) : (
      <App />
    )}
  </AppErrorBoundary>,
);
