import { contextBridge, ipcRenderer } from "electron";

// 只挂给壳内的「连接到 Host」页；主窗口（远端 host UI）不加载 preload
contextBridge.exposeInMainWorld("hlDesktop", {
  connect: (input: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:connect", input),
  saveSetup: (input: unknown): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:save-setup", input),
  connectExisting: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("hl:connect-existing"),
  /** 让窗口边框与页面内主题保持一致 */
  setTheme: (source: "light" | "dark" | "system"): void =>
    ipcRenderer.send("hl:set-theme", source),
  /** 无边框主窗口的自绘控制 */
  windowControls: {
    minimize: (): void => ipcRenderer.send("hl:window-minimize"),
    maximize: (): void => ipcRenderer.send("hl:window-maximize"),
    close: (): void => ipcRenderer.send("hl:window-close"),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke("hl:window-is-maximized"),
  },
});
