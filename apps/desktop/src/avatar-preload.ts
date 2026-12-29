import { contextBridge, ipcRenderer } from "electron";

/** 桌面虚拟形象窗口专用 preload（与主窗口桥隔离，只暴露形象窗口需要的操作）。 */
contextBridge.exposeInMainWorld("hlAvatar", {
  getState: (): Promise<unknown> => ipcRenderer.invoke("hl-avatar-get-state"),
  dragStart: (): void => ipcRenderer.send("hl-avatar-drag-start"),
  dragEnd: (): void => ipcRenderer.send("hl-avatar-drag-end"),
  setInteractive: (interactive: boolean): void =>
    ipcRenderer.send("hl-avatar-set-interactive", interactive),
  showContextMenu: (): void => ipcRenderer.send("hl-avatar-context-menu"),
  hide: (): void => ipcRenderer.send("hl-avatar-hide"),
  openMain: (): void => ipcRenderer.send("hl-avatar-open-main"),
  onVoiceToggle: (callback: () => void): (() => void) => {
    const listener = (): void => callback();
    ipcRenderer.on("hl-avatar-voice-toggle", listener);
    return () => ipcRenderer.removeListener("hl-avatar-voice-toggle", listener);
  },
  onPreferences: (callback: (preferences: unknown) => void): (() => void) => {
    const listener = (_event: unknown, preferences: unknown): void => callback(preferences);
    ipcRenderer.on("hl-avatar-preferences", listener);
    return () => ipcRenderer.removeListener("hl-avatar-preferences", listener);
  },
});
