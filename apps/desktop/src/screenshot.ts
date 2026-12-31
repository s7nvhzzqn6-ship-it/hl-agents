import { BrowserWindow, desktopCapturer, ipcMain, screen } from "electron";

export interface ScreenshotControllerOptions {
  preloadPath: string;
  /** 当前界面基址（与主窗口同源，复用登录态与静态资源） */
  getUiBaseUrl: () => string | null;
  /** 截图结果回传的目标窗口（主窗口） */
  getTargetWindow: () => BrowserWindow | null;
  showMainWindow: () => void;
}

export interface ScreenshotController {
  /** 提前创建隐藏的截图覆盖层窗口，首次点击截图无需等待页面加载 */
  warmUp: () => void;
  capture: (target?: BrowserWindow | null) => Promise<{ ok: boolean; message?: string }>;
  dispose: () => void;
}

interface OverlayDisplay {
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string;
}

interface OverlayFramePayload {
  id: number;
  /** 当前显示器 DIP 尺寸（与覆盖层窗口 innerWidth/innerHeight 一致） */
  width: number;
  height: number;
  displays: OverlayDisplay[];
}

interface OverlayEntry {
  window: BrowserWindow;
  displayId: number;
  ready: boolean;
  readyWaiters: Array<() => void>;
  presentedWaiters: Array<() => void>;
}

const MAX_CONFIRM_BASE64 = 64 * 1024 * 1024;

function sanitizeConfirmPayload(
  input: unknown,
): { base64: string; name: string; mime: string } | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  if (
    typeof raw.base64 !== "string" ||
    raw.base64.length === 0 ||
    raw.base64.length > MAX_CONFIRM_BASE64
  ) {
    return null;
  }
  const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
  const name = (rawName || "screenshot.png").slice(0, 120).replace(/[\\/:*?"<>|]/g, "_");
  const mime = raw.mime === "image/jpeg" || raw.mime === "image/webp" ? raw.mime : "image/png";
  return { base64: raw.base64, name, mime };
}

/**
 * 桌面端原生截图流程（对齐微信截图体验）：
 * 1. 主进程用 desktopCapturer 只抓屏幕（不枚举窗口），瞬间冻结桌面；
 * 2. 每个显示器各创建一个真全屏无边框窗口（不是工作区大小），按物理像素 1:1 显示冻结画面，
 *    避免普通窗口被 Windows 限制到工作区后压缩重采样导致画面发糊；
 * 3. 用户框选、标注、确认后，把选区原始像素 PNG 回传给主窗口输入框作为附件。
 */
export function createScreenshotController(
  options: ScreenshotControllerOptions,
): ScreenshotController {
  const overlays = new Map<number, OverlayEntry>();
  let overlayUrl = "";
  let targetWindow: BrowserWindow | null = null;
  let frameSequence = 0;
  let capturing = false;
  let disposed = false;
  let anyOverlayVisible = false;

  const destroyAllOverlays = (): void => {
    for (const entry of overlays.values()) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    overlays.clear();
    anyOverlayVisible = false;
  };

  const resolveOverlayUrl = (): string | null => {
    const base = options.getUiBaseUrl();
    if (!base) return null;
    try {
      const url = new URL(base);
      url.searchParams.set("overlay", "screenshot");
      return url.toString();
    } catch {
      return null;
    }
  };

  const createOverlayEntry = (
    display: Electron.Display,
    targetUrl: string,
    origin: string,
  ): OverlayEntry => {
    const bounds = display.bounds;
    const entry: OverlayEntry = {
      window: null as unknown as BrowserWindow,
      displayId: display.id,
      ready: false,
      readyWaiters: [],
      presentedWaiters: [],
    };
    // Windows/Linux 用真全屏才能盖住任务栏并拿到完整显示器高度；macOS 用屏幕大小的普通窗口避免全屏动画
    const fullscreenOptions =
      process.platform === "darwin" ? {} : { fullscreen: true as const };
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      ...fullscreenOptions,
      show: false,
      frame: false,
      backgroundColor: "#000000",
      hasShadow: false,
      skipTaskbar: true,
      autoHideMenuBar: true,
      enableLargerThanScreen: true,
      title: "截图",
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // 截图覆盖层自身不参与抓屏，避免后续截图拍到上一帧覆盖层
    win.setContentProtection(true);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, nextUrl) => {
      try {
        if (new URL(nextUrl).origin !== origin) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });
    win.webContents.on("render-process-gone", () => {
      if (entry.window === win) entry.ready = false;
    });
    win.on("close", (event) => {
      // 覆盖层窗口被关闭（如 Alt+F4）时只退出截图，不销毁预热好的窗口
      if (!disposed && overlays.get(display.id)?.window === win) {
        event.preventDefault();
        targetWindow = null;
        hideAllOverlays();
      }
    });
    win.on("closed", () => {
      if (overlays.get(display.id)?.window === win) overlays.delete(display.id);
    });
    entry.window = win;
    overlayUrl = targetUrl;
    void win.loadURL(targetUrl);
    return entry;
  };

  const ensureOverlays = (displays: Electron.Display[]): boolean => {
    const targetUrl = resolveOverlayUrl();
    if (!targetUrl) return false;
    let origin = "";
    try {
      origin = new URL(targetUrl).origin;
    } catch {
      return false;
    }
    if (overlayUrl !== targetUrl) {
      destroyAllOverlays();
      overlayUrl = targetUrl;
    }
    const displayIds = new Set(displays.map((display) => display.id));
    for (const [displayId, entry] of overlays) {
      if (!displayIds.has(displayId) || entry.window.isDestroyed()) {
        if (!entry.window.isDestroyed()) entry.window.destroy();
        overlays.delete(displayId);
      }
    }
    for (const display of displays) {
      if (!overlays.has(display.id)) {
        overlays.set(display.id, createOverlayEntry(display, targetUrl, origin));
      }
    }
    return overlays.size > 0;
  };

  const markReady = (entry: OverlayEntry): void => {
    entry.ready = true;
    for (const resolve of entry.readyWaiters.splice(0)) resolve();
  };

  const whenReady = (entry: OverlayEntry, timeoutMs: number): Promise<void> => {
    if (entry.ready && !entry.window.isDestroyed()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("截图界面加载超时"));
      }, timeoutMs);
      entry.readyWaiters.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });
  };

  const waitPresented = (entry: OverlayEntry, timeoutMs: number): Promise<void> => {
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = entry.presentedWaiters.indexOf(done);
        if (index >= 0) entry.presentedWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      entry.presentedWaiters.push(done);
      if (entry.window.isDestroyed()) done();
    });
  };

  const hideAllOverlays = (): void => {
    for (const entry of overlays.values()) {
      if (!entry.window.isDestroyed() && entry.window.isVisible()) entry.window.hide();
    }
    anyOverlayVisible = false;
  };

  const entryForSender = (sender: Electron.WebContents): OverlayEntry | null => {
    for (const entry of overlays.values()) {
      if (!entry.window.isDestroyed() && entry.window.webContents === sender) return entry;
    }
    return null;
  };

  const capture = async (
    explicitTarget?: BrowserWindow | null,
  ): Promise<{ ok: boolean; message?: string }> => {
    if (disposed) return { ok: false, message: "应用正在退出" };
    if (capturing) return { ok: true };
    if (anyOverlayVisible) {
      const cursor = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(cursor);
      const entry = overlays.get(display.id);
      entry?.window.focus();
      return { ok: true };
    }
    capturing = true;
    try {
      const target = explicitTarget ?? options.getTargetWindow();
      if (!target || target.isDestroyed()) return { ok: false, message: "没有可用的窗口" };
      const displays = screen.getAllDisplays();
      if (displays.length === 0) throw new Error("未检测到可用屏幕");
      if (!ensureOverlays(displays)) {
        return { ok: false, message: "界面尚未就绪，请稍后再试" };
      }
      const entries = displays
        .map((display) => overlays.get(display.id))
        .filter((entry): entry is OverlayEntry => Boolean(entry));
      if (entries.length === 0) throw new Error("截图界面不可用");

      // 先全部隐藏，确保抓屏不会拍到自己
      hideAllOverlays();
      targetWindow = target;
      await Promise.all(entries.map((entry) => whenReady(entry, 10_000)));

      // 向下取整拿显示器的原生物理分辨率（Electron 的 DIP bounds 会四舍五入，
      // 例如 2560x1600@150% 会给出 1707x1067，乘 1.5 变 2561x1601，
      // 直接请求会让 desktopCapturer 把原生画面重采样一次，导致发糊）
      const maxPixelWidth = Math.max(
        1,
        ...displays.map((display) =>
          Math.floor(display.bounds.width * (display.scaleFactor || 1) + 1e-6),
        ),
      );
      const maxPixelHeight = Math.max(
        1,
        ...displays.map((display) =>
          Math.floor(display.bounds.height * (display.scaleFactor || 1) + 1e-6),
        ),
      );
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: maxPixelWidth, height: maxPixelHeight },
        fetchWindowIcons: false,
      });
      if (sources.length === 0) throw new Error("无法获取屏幕画面");
      const ordered = [...displays].sort(
        (a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y,
      );
      const usedSources = new Set<string>();
      const frameId = (frameSequence += 1);
      const presentedPromises: Array<Promise<void>> = [];

      for (let index = 0; index < ordered.length; index += 1) {
        const display = ordered[index];
        if (!display) continue;
        const entry = overlays.get(display.id);
        if (!entry || entry.window.isDestroyed()) continue;
        let source = sources.find(
          (candidate) => candidate.display_id && candidate.display_id === String(display.id),
        );
        if (!source) source = sources.find((candidate) => !usedSources.has(candidate.id));
        if (!source) source = sources[index] ?? sources[0];
        if (!source) continue;
        usedSources.add(source.id);
        const thumbnail = source.thumbnail;
        if (!thumbnail || thumbnail.isEmpty()) {
          throw new Error("屏幕画面为空，请检查系统的屏幕录制权限");
        }
        const png = thumbnail.toPNG();
        if (!png || png.length === 0) throw new Error("屏幕截图编码失败");
        const payload: OverlayFramePayload = {
          id: frameId,
          width: display.bounds.width,
          height: display.bounds.height,
          displays: [
            {
              x: 0,
              y: 0,
              width: display.bounds.width,
              height: display.bounds.height,
              dataUrl: `data:image/png;base64,${png.toString("base64")}`,
            },
          ],
        };
        presentedPromises.push(waitPresented(entry, 500));
        entry.window.webContents.send("hl-screenshot-frame", payload);
        if (entry.window.isDestroyed()) continue;
        entry.window.setAlwaysOnTop(true, "screen-saver");
      }
      await Promise.all(presentedPromises);

      const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      // 先把非鼠标所在屏显示出来（不抢焦点），最后显示并聚焦鼠标所在屏
      for (const entry of entries) {
        if (entry.window.isDestroyed() || entry.displayId === cursorDisplay.id) continue;
        entry.window.setAlwaysOnTop(true, "screen-saver");
        entry.window.showInactive();
      }
      const focused = overlays.get(cursorDisplay.id) ?? entries[0];
      if (focused && !focused.window.isDestroyed()) {
        focused.window.setAlwaysOnTop(true, "screen-saver");
        focused.window.show();
        focused.window.focus();
      }
      anyOverlayVisible = true;
      return { ok: true };
    } catch (error) {
      targetWindow = null;
      hideAllOverlays();
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    } finally {
      capturing = false;
    }
  };

  const warmUp = (): void => {
    if (disposed) return;
    try {
      const displays = screen.getAllDisplays();
      if (displays.length > 0) ensureOverlays(displays);
    } catch {
      // 屏幕信息尚未就绪时忽略，捕获时再创建
    }
  };

  const dispose = (): void => {
    disposed = true;
    destroyAllOverlays();
    overlayUrl = "";
    targetWindow = null;
  };

  ipcMain.handle("hl-screenshot-capture", async (event) => {
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    const target = options.getTargetWindow();
    if (!senderWindow || !target || target.isDestroyed() || senderWindow.id !== target.id) {
      return { ok: false, message: "非法请求" };
    }
    return capture(target);
  });

  ipcMain.on("hl-screenshot-ready", (event) => {
    const entry = entryForSender(event.sender);
    if (!entry) return;
    markReady(entry);
  });

  ipcMain.on("hl-screenshot-presented", (event) => {
    const entry = entryForSender(event.sender);
    if (!entry) return;
    for (const done of entry.presentedWaiters.splice(0)) done();
  });

  ipcMain.on("hl-screenshot-cancel", (event) => {
    const entry = entryForSender(event.sender);
    if (!entry) return;
    targetWindow = null;
    hideAllOverlays();
  });

  ipcMain.on("hl-screenshot-confirm", (event, input: unknown) => {
    const entry = entryForSender(event.sender);
    if (!entry) return;
    const payload = sanitizeConfirmPayload(input);
    if (!payload) return;
    const requested = targetWindow;
    targetWindow = null;
    hideAllOverlays();
    const target =
      requested && !requested.isDestroyed() ? requested : options.getTargetWindow();
    if (!target || target.isDestroyed()) return;
    if (!target.isVisible() || target.isMinimized()) options.showMainWindow();
    else target.focus();
    if (target.webContents.isDestroyed()) return;
    target.webContents.send("hl-screenshot-captured", payload);
  });

  return { warmUp, capture, dispose };
}
