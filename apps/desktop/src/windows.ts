import { BrowserWindow, nativeTheme, shell } from "electron";

const WINDOW_TITLE = "hl";

function attachGuards(win: BrowserWindow, allowedOrigins: Set<string>): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    // 工作区文件下载必须留在 Electron 会话里：系统浏览器没有 host 的登录 Cookie，
    // 直接 openExternal 会得到 AUTH_REQUIRED。其余链接仍交给系统浏览器。
    try {
      const parsed = new URL(url);
      const isWorkspaceDownload =
        allowedOrigins.has(parsed.origin) &&
        parsed.pathname.startsWith("/api/bots/") &&
        parsed.pathname.endsWith("/workspace/file");
      if (isWorkspaceDownload) {
        win.webContents.downloadURL(parsed.toString());
        return { action: "deny" };
      }
    } catch {
      // 非法 URL 继续走下面的外部打开判断
    }
    if (url.startsWith("http://") || url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    try {
      if (!allowedOrigins.has(new URL(url).origin)) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
}

/** 主窗口：加载 host 提供的 UI；preload 只暴露主题同步等必要桥接 */
export function createAppWindow(
  baseUrl: string,
  devUrl?: string,
  preloadPath?: string,
  iconPath?: string,
): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: WINDOW_TITLE,
    frame: false,
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#fbfbfd",
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  const origins = new Set<string>([new URL(baseUrl).origin]);
  if (devUrl) origins.add(new URL(devUrl).origin);
  attachGuards(win, origins);
  win.once("ready-to-show", () => {
    // Windows 任务栏图标可能在窗口初始化后才解析，显示前再显式设一次，
    // 避免回退到 electron.exe 的默认图标。
    if (iconPath && process.platform === "win32") win.setIcon(iconPath);
    win.show();
  });
  return win;
}

/** 首次启动设置窗口：只服务本地配置创建；完成后关闭。 */
export function createSetupWindow(preloadPath: string, pagePath: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 620,
    height: 640,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: "初始化",
    backgroundColor: "#0b0b0c",
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  attachGuards(win, new Set<string>());
  win.once("ready-to-show", () => win.show());
  void win.loadFile(pagePath);
  return win;
}

/** 连接页窗口：preload 只服务这一页，连上后关闭，主窗口不再带桥 */
export function createConnectWindow(
  preloadPath: string,
  pagePath: string,
  query: Record<string, string> = {},
): BrowserWindow {
  const win = new BrowserWindow({
    width: 560,
    height: 480,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: "连接到 Host",
    backgroundColor: "#0b0b0c",
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  attachGuards(win, new Set<string>());
  win.once("ready-to-show", () => win.show());
  void win.loadFile(pagePath, { query });
  return win;
}
