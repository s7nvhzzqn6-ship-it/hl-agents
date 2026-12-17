import { RemoteDesktopPanel } from "./remote-desktop-panel.tsx";
import { desktopBridge } from "./desktop-bridge.ts";

/**
 * 桌面悬浮窗视图：由 Electron 主进程以 ?overlay=desktop 打开，
 * 只渲染远程桌面面板 + 一条可拖动标题栏，不加载完整 App。
 * 窗口本身开启内容保护（WDA_EXCLUDEFROMCAPTURE），不会被本机截图拍到，
 * 因此抓取本机桌面时不会出现"画面里套着面板"的递归镜像。
 */
export function DesktopOverlay(): React.JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const botId = params.get("botId") || "main";

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100vw",
        height: "100vh",
        background: "#18181b",
        color: "#fafafa",
        fontFamily: "system-ui, sans-serif",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          flex: "0 0 auto",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          height: 30,
          padding: "0 8px",
          background: "#27272a",
          borderBottom: "1px solid #3f3f46",
          cursor: "move",
          userSelect: "none",
          WebkitAppRegion: "drag",
        } as React.CSSProperties}
        onDoubleClick={() => desktopBridge()?.overlay?.close?.()}
      >
        <span style={{ fontSize: 12, opacity: 0.85 }}>远程桌面 · 悬浮窗</span>
        <button
          type="button"
          title="关闭悬浮窗"
          onClick={() => desktopBridge()?.overlay?.close?.()}
          style={{
            WebkitAppRegion: "no-drag",
            border: "none",
            background: "transparent",
            color: "#fafafa",
            cursor: "pointer",
            fontSize: 16,
            lineHeight: 1,
            padding: "2px 6px",
          } as React.CSSProperties}
        >
          ×
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, background: "#09090b" }}>
        <RemoteDesktopPanel botId={botId} />
      </div>
    </div>
  );
}
