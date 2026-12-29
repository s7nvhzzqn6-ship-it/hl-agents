import type { CSSProperties } from "react";
import { X } from "lucide-react";
import { RemoteDesktopPanel } from "../panels/index.tsx";
import { desktopBridge } from "./desktop-bridge.ts";

const dragStyle: CSSProperties = {
  WebkitAppRegion: "drag",
} as CSSProperties;

const noDragStyle: CSSProperties = {
  WebkitAppRegion: "no-drag",
} as CSSProperties;

/**
 * 桌面悬浮窗视图：由 Electron 主进程以 `?overlay=desktop&botId=...` 打开，
 * 只渲染远程桌面面板 + 一条可拖动标题栏，不加载完整 App。
 * 窗口本身开启内容保护（WDA_EXCLUDEFROMCAPTURE），不会被本机截图拍到，
 * 因此抓取本机桌面时不会出现"画面里套着面板"的递归镜像。
 */
export function DesktopOverlay(): React.JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const botId = params.get("botId") || "main";

  const closeOverlay = (): void => {
    desktopBridge()?.overlay?.close?.();
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]">
      <div
        className="flex h-[30px] shrink-0 cursor-move select-none items-center justify-between border-b border-[var(--hairline)] bg-[var(--surface-2)] px-2"
        style={dragStyle}
        onDoubleClick={closeOverlay}
      >
        <span className="text-[12px] text-[var(--text-2)]">远程桌面 · 悬浮窗</span>
        <button
          type="button"
          title="关闭悬浮窗"
          aria-label="关闭悬浮窗"
          onClick={closeOverlay}
          style={noDragStyle}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-2)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_8%,transparent)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
        >
          <X size={14} />
        </button>
      </div>
      <div className="min-h-0 flex-1 bg-[var(--surface-1)]">
        <RemoteDesktopPanel botId={botId} />
      </div>
    </div>
  );
}

