import { createRoot } from "react-dom/client";
import { App, DesktopOverlay } from "@hl/client/ui";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");
// Electron 悬浮远程桌面窗：只渲染面板，不加载完整 App。
const isOverlay = new URLSearchParams(window.location.search).get("overlay") === "desktop";
createRoot(root).render(isOverlay ? <DesktopOverlay /> : <App />);
