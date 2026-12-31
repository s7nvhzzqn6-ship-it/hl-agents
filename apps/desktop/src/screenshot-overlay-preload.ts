import { contextBridge, ipcRenderer } from "electron";

/** 桌面端原生截图覆盖层专用 preload（与主窗口桥隔离）。 */
contextBridge.exposeInMainWorld("hlScreenshot", {
  onFrame: (callback: (payload: unknown) => void): (() => void) => {
    const listener = (_event: unknown, payload: unknown): void => callback(payload);
    ipcRenderer.on("hl-screenshot-frame", listener);
    return () => ipcRenderer.removeListener("hl-screenshot-frame", listener);
  },
  confirm: (payload: { base64: string; name: string; mime: string }): void =>
    ipcRenderer.send("hl-screenshot-confirm", payload),
  cancel: (): void => ipcRenderer.send("hl-screenshot-cancel"),
  ready: (): void => ipcRenderer.send("hl-screenshot-ready"),
  presented: (): void => ipcRenderer.send("hl-screenshot-presented"),
});
