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
      const parsed = new URL(url);
      // SPA 自身用前端路由；同源 /api/ 请求（例如文件下载链接指向已删除文件）绝不能把整个应用窗口导航成 JSON 错误页
      if (!allowedOrigins.has(parsed.origin) || parsed.pathname.startsWith("/api/")) {
        event.preventDefault();
      }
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
  hideFromCapture = true,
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
  // 与悬浮窗一致：主窗口是否排除在抓屏之外由桌面端偏好决定，避免本机远程桌面画面里套着主窗口形成递归镜像。
  win.setContentProtection(hideFromCapture);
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

/** Gateway 远程客户端登录 / 选择电脑窗口（本地页面，使用完整桌面 preload） */
export function createRemoteWindow(preloadPath: string, pagePath: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 720,
    height: 820,
    minWidth: 560,
    minHeight: 520,
    resizable: true,
    maximizable: false,
    show: false,
    title: "连接其他电脑 · HL Agents",
    backgroundColor: "#fbfbfd",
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

/**
 * Gateway 远程客户端主窗口：加载远端 Host 提供的工作台（经 Gateway 用户入口）。
 * 使用系统原生边框 + 最小 preload，避免 Gateway 登录/等待页在无边框窗口里缺少窗口控制，
 * 也避免把本机文件/Gateway 绑定能力暴露给远端页面。
 */
export function createRemoteAppWindow(
  baseUrl: string,
  preloadPath: string,
  iconPath?: string,
  hideFromCapture = true,
): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: WINDOW_TITLE,
    frame: true,
    autoHideMenuBar: true,
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#fbfbfd",
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  attachGuards(win, new Set<string>([new URL(baseUrl).origin]));
  win.setContentProtection(hideFromCapture);
  win.once("ready-to-show", () => {
    if (iconPath && process.platform === "win32") win.setIcon(iconPath);
    win.show();
  });
  return win;
}

/** 桌面虚拟形象「悦悦」：透明置顶、无边框、无阴影、不占任务栏；加载同源 avatar.html。 */
export function createAvatarWindow(options: {
  url: string;
  preloadPath: string;
  x: number;
  y: number;
  width: number;
  height: number;
  alwaysOnTop: boolean;
  hideFromCapture: boolean;
}): BrowserWindow {
  const win = new BrowserWindow({
    x: options.x,
    y: options.y,
    width: options.width,
    height: options.height,
    show: false,
    title: "悦悦 · 桌面形象",
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    skipTaskbar: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  attachGuards(win, new Set<string>([new URL(options.url).origin]));
  win.setAlwaysOnTop(options.alwaysOnTop, "floating");
  win.setSkipTaskbar(true);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setContentProtection(options.hideFromCapture);
  // 默认让透明区域穿透鼠标，页面在悬停到角色时再通过 IPC 切回可交互。
  win.setIgnoreMouseEvents(true, { forward: true });
  void win.loadURL(options.url);
  return win;
}

/**
 * 桌面悬浮远程桌面窗：置顶、无边框、可缩放，加载带 ?overlay=desktop 的精简视图。
 * 关键是 setContentProtection(true)：Windows 下等价于 WDA_EXCLUDEFROMCAPTURE，
 * 让本机 GDI 抓屏（CopyFromScreen）拍不到这个窗口，避免"画面里套着面板"的递归镜像。
 * 页面标题栏用 -webkit-app-region: drag 提供拖动，无需自绘鼠标事件。
 */
export function createDesktopOverlay(
  url: string,
  preloadPath: string,
  allowedOrigin: string,
  hideFromCapture = true,
): BrowserWindow {
  const win = new BrowserWindow({
    width: 720,
    height: 480,
    minWidth: 360,
    minHeight: 260,
    show: false,
    title: "远程桌面 · 悬浮窗",
    frame: false,
    transparent: false,
    backgroundColor: "#09090b",
    autoHideMenuBar: true,
    resizable: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  attachGuards(win, new Set<string>([allowedOrigin]));
  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // 与主窗口共用桌面端偏好：默认排除抓屏，关闭开关后允许截屏/录屏
  win.setContentProtection(hideFromCapture);
  win.once("ready-to-show", () => win.show());
  void win.loadURL(url);
  return win;
}
