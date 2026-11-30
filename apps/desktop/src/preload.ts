import { contextBridge, ipcRenderer } from "electron";

// 只挂给壳内的「连接到 Host」页；主窗口（远端 host UI）不加载 preload
contextBridge.exposeInMainWorld("hlDesktop", {
  connect: (input: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke("hl:connect", input),
});
