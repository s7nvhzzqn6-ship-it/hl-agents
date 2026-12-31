import { contextBridge, ipcRenderer } from "electron";
import type { DesktopPreferences, DesktopPreferencesPatch } from "@hl/contracts";

// 桌面壳注入页面的最小桥接；主窗口和连接/设置页都使用这份 preload
contextBridge.exposeInMainWorld("hlDesktop", {
  /** 系统媒体权限：麦克风 / 摄像头（桌面端可检测、请求并打开系统隐私设置） */
  media: {
    status: (kind: "microphone" | "camera" | "screen") =>
      ipcRenderer.invoke("hl:media-status", kind),
    requestAccess: (kind: "microphone" | "camera") =>
      ipcRenderer.invoke("hl:media-request-access", kind),
    openSystemSettings: (kind: "microphone" | "camera" | "screen") =>
      ipcRenderer.invoke("hl:media-open-settings", kind),
  },
  connect: (input: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:connect", input),
  /** 桌面端本机偏好：截屏自动隐藏、内置浏览器代理；只影响当前电脑 */
  preferences: {
    get: (): Promise<{
      ok: boolean;
      preferences?: DesktopPreferences;
      message?: string;
    }> => ipcRenderer.invoke("hl:desktop-preferences-get"),
    update: (patch: DesktopPreferencesPatch): Promise<{
      ok: boolean;
      preferences?: DesktopPreferences;
      message?: string;
    }> => ipcRenderer.invoke("hl:desktop-preferences-update", patch),
  },
  gateway: {
    status: (): Promise<unknown> => ipcRenderer.invoke("hl:gateway-status"),
    save: (input: unknown): Promise<{ ok: boolean; message?: string; restarting?: boolean }> =>
      ipcRenderer.invoke("hl:gateway-save", input),
    chooseCa: (): Promise<{ ok: boolean; canceled: boolean; path: string }> =>
      ipcRenderer.invoke("hl:gateway-choose-ca"),
    reset: (): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke("hl:gateway-reset"),
  },
  saveSetup: (input: unknown): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:save-setup", input),
  setupTestGateway: (input: unknown): Promise<{
    ok: boolean;
    message?: string;
    url?: string;
    caCertPath?: string;
    user?: { name: string; role: string };
  }> => ipcRenderer.invoke("hl:setup-test-gateway", input),
  connectExisting: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("hl:connect-existing"),
  /** 打开 Gateway 远程客户端登录 / 选择电脑窗口 */
  openRemoteClient: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:remote-open"),
  /** 切换到本机本地匿名模式并重启桌面端 */
  useLocalMode: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:use-local-mode"),
  /** 从本地匿名模式切回 Gateway 本机 Host 模式并重启桌面端 */
  useGatewayHostMode: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:use-gateway-host-mode"),
  /** 仅远程客户端登录/选电脑窗口使用的控制接口 */
  remoteClient: {
    status: (): Promise<unknown> => ipcRenderer.invoke("hl:remote-status"),
    login: (input: unknown): Promise<unknown> => ipcRenderer.invoke("hl:remote-login", input),
    selectHost: (hostId: string): Promise<unknown> =>
      ipcRenderer.invoke("hl:remote-select-host", hostId),
    logout: (): Promise<unknown> => ipcRenderer.invoke("hl:remote-logout"),
    useLocal: (): Promise<unknown> => ipcRenderer.invoke("hl:remote-use-local"),
    close: (): Promise<unknown> => ipcRenderer.invoke("hl:remote-close"),
  },
  /** 让窗口边框与页面内主题保持一致 */
  setTheme: (source: "light" | "dark" | "system"): void =>
    ipcRenderer.send("hl:set-theme", source),
  /** 界面字号 → 当前窗口缩放（1 为标准，1.08 较大，1.16 特大） */
  setZoom: (factor: number): void => ipcRenderer.send("hl:set-zoom", factor),
  /** 系统文件关联 / 命令行打开的文件 */
  onOpenFile: (
    callback: (file: { path: string; name: string; bytes: number }) => void,
  ): void => {
    ipcRenderer.on("hl:open-file", (_event, file) => callback(file));
  },
  /** 告诉主进程产物面板已就绪，可以推送排队中的文件 */
  notifyFileReady: (): void => ipcRenderer.send("hl:file-ready"),
  /** 弹出系统目录选择器；WSL 环境返回 Linux 绝对路径 */
  selectDirectory: (
    env?: "windows" | "wsl",
  ): Promise<{ ok: boolean; canceled: boolean; path: string; error?: string }> =>
    ipcRenderer.invoke("hl:select-directory", { env }),
  /** 无边框主窗口的自绘控制 */
  windowControls: {
    minimize: (): void => ipcRenderer.send("hl:window-minimize"),
    maximize: (): void => ipcRenderer.send("hl:window-maximize"),
    close: (): void => ipcRenderer.send("hl:window-close"),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke("hl:window-is-maximized"),
  },
  /** 桌面悬浮远程桌面窗（Skydive 风格置顶小窗） */
  overlay: {
    toggle: (): void => ipcRenderer.send("hl:overlay-toggle"),
    close: (): void => ipcRenderer.send("hl:overlay-close"),
  },
  /** 桌面端原生全屏截图（冻结整个桌面后框选、标注，结果回传本窗口） */
  screenshot: {
    capture: (): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke("hl-screenshot-capture"),
    onCapture: (
      callback: (payload: { base64: string; name: string; mime: string }) => void,
    ): (() => void) => {
      const listener = (
        _event: unknown,
        payload: { base64: string; name: string; mime: string },
      ): void => callback(payload);
      ipcRenderer.on("hl-screenshot-captured", listener);
      return () => ipcRenderer.removeListener("hl-screenshot-captured", listener);
    },
  },
  /** 右侧原生浏览器面板；页面只画工具栏，真实网页由主进程的 WebContentsView 渲染 */
  browser: {
    open: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-open"),
    close: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-close"),
    state: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-state"),
    navigate: (url: string): Promise<unknown> => ipcRenderer.invoke("hl:browser-navigate", url),
    back: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-back"),
    forward: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-forward"),
    reload: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-reload"),
    newTab: (url?: string): Promise<unknown> => ipcRenderer.invoke("hl:browser-new-tab", url),
    selectTab: (id: string): Promise<unknown> => ipcRenderer.invoke("hl:browser-select-tab", id),
    closeTab: (id: string): Promise<unknown> => ipcRenderer.invoke("hl:browser-close-tab", id),
    openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("hl:browser-open-external", url),
    setBounds: (bounds: { x: number; y: number; width: number; height: number }): Promise<boolean> =>
      ipcRenderer.invoke("hl:browser-set-bounds", bounds),
    listSpaces: (): Promise<unknown> => ipcRenderer.invoke("hl:browser-spaces"),
    selectSpace: (id: string): Promise<unknown> => ipcRenderer.invoke("hl:browser-space-select", id),
    pauseSpace: (id: string): Promise<boolean> => ipcRenderer.invoke("hl:browser-space-pause", id),
    resumeSpace: (id: string): Promise<boolean> => ipcRenderer.invoke("hl:browser-space-resume", id),
    takeoverSpace: (id: string): Promise<boolean> =>
      ipcRenderer.invoke("hl:browser-space-takeover", id),
    closeSpace: (id: string): Promise<boolean> => ipcRenderer.invoke("hl:browser-space-close", id),
    resolveHandoff: (id: string): Promise<boolean> =>
      ipcRenderer.invoke("hl:browser-handoff-resolve", id),
    cancelHandoff: (id?: string): Promise<boolean> =>
      ipcRenderer.invoke("hl:browser-handoff-cancel", id),
    onOpened: (callback: () => void): (() => void) => {
      const listener = (): void => callback();
      ipcRenderer.on("hl:browser-opened", listener);
      return () => ipcRenderer.removeListener("hl:browser-opened", listener);
    },
    onState: (callback: (state: unknown) => void): (() => void) => {
      const listener = (_event: unknown, state: unknown): void => callback(state);
      ipcRenderer.on("hl:browser-state-changed", listener);
      return () => ipcRenderer.removeListener("hl:browser-state-changed", listener);
    },
    onSpaces: (callback: (spaces: unknown) => void): (() => void) => {
      const listener = (_event: unknown, spaces: unknown): void => callback(spaces);
      ipcRenderer.on("hl:browser-spaces-changed", listener);
      return () => ipcRenderer.removeListener("hl:browser-spaces-changed", listener);
    },
    onHandoff: (callback: (handoff: { id: string; reason: string }) => void): (() => void) => {
      const listener = (_event: unknown, handoff: { id: string; reason: string }): void =>
        callback(handoff);
      ipcRenderer.on("hl:browser-handoff", listener);
      return () => ipcRenderer.removeListener("hl:browser-handoff", listener);
    },
  },
});
