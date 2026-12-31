import { contextBridge, ipcRenderer } from "electron";

/**
 * Gateway 远程客户端主窗口的最小 preload。
 * 页面来自远端 Host（经 Gateway 隧道），只暴露连接管理与主题/通知，
 * 不暴露本机文件、目录选择、本机 Gateway 配置/解绑、浏览器面板等能力。
 */
contextBridge.exposeInMainWorld("hlDesktop", {
  mode: "remote",
  media: {
    status: (kind: "microphone" | "camera" | "screen") =>
      ipcRenderer.invoke("hl:media-status", kind),
    requestAccess: (kind: "microphone" | "camera") =>
      ipcRenderer.invoke("hl:media-request-access", kind),
    openSystemSettings: (kind: "microphone" | "camera" | "screen") =>
      ipcRenderer.invoke("hl:media-open-settings", kind),
  },
  remote: {
    status: () => ipcRenderer.invoke("hl:remote-status"),
    openSelector: () => ipcRenderer.invoke("hl:remote-selector-open"),
    logout: () => ipcRenderer.invoke("hl:remote-logout"),
    useLocal: () => ipcRenderer.invoke("hl:remote-use-local"),
  },
  notify: (title: string, body: string): void =>
    ipcRenderer.send("hl:notify", {
      title: String(title ?? ""),
      body: String(body ?? ""),
    }),
  setTheme: (source: "light" | "dark" | "system"): void =>
    ipcRenderer.send("hl:set-theme", source),
  setZoom: (factor: number): void => ipcRenderer.send("hl:set-zoom", factor),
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
});
