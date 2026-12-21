import { createRoot } from "react-dom/client";
import { App, DesktopOverlay } from "@hl/client/ui";
import "@xterm/xterm/css/xterm.css";
// 设计令牌（primitive → semantic）先于组件样式加载；主题只覆盖 semantic 层。
import "../../../packages/client/src/ui/design/tokens.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");
// Electron 悬浮远程桌面窗：只渲染面板，不加载完整 App。
const isOverlay = new URLSearchParams(window.location.search).get("overlay") === "desktop";
createRoot(root).render(isOverlay ? <DesktopOverlay /> : <App />);
