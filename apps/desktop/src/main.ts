import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme } from "electron";
import type { RunningWebServer } from "@hl/host";
import {
  connectToHost,
  ensureSession,
  parseHostInput,
  readClientConfig,
  writeClientConfig,
} from "./client.ts";
import { startEmbeddedHost } from "./host.ts";
import { createAppWindow, createConnectWindow } from "./windows.ts";

const DIST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONNECT_PAGE = path.join(DIST_DIR, "connect.html");
const PRELOAD = path.join(DIST_DIR, "preload.cjs");
const WINDOW_TITLE = "HL Agents";

/** 开发模式：界面走 Vite（热更新），仅内嵌模式有效 */
const devUiUrl = process.env.HL_DESKTOP_UI_URL?.replace(/\/$/, "");

let embeddedHost: RunningWebServer | null = null;
let mainWindow: BrowserWindow | null = null;
let connectWindow: BrowserWindow | null = null;
let quitting = false;

app.setName(WINDOW_TITLE);
// 便携/冒烟场景把 Electron userData 指到别处，避免和正式安装的实例抢锁
const customUserData = process.env.HL_DESKTOP_USER_DATA;
if (customUserData) app.setPath("userData", customUserData);
// Web UI 是浅色主题；强制浅色，避免 Windows 深色模式下出现一条黑色标题栏
nativeTheme.themeSource = "light";

type Mode = "embedded" | "client";

/** 本机是否有可用的 hl 配置（有则可以直接内嵌 host） */
function hasLocalConfig(): boolean {
  const explicit = process.env.HL_DESKTOP_CONFIG;
  if (explicit) return existsSync(explicit);
  return ["config.yaml", "config.yml"].some((name) =>
    existsSync(path.join(os.homedir(), ".hl", name)),
  );
}

async function resolveMode(): Promise<Mode> {
  const explicit = process.env.HL_DESKTOP_MODE;
  if (explicit === "client" || explicit === "embedded") return explicit;
  if (process.env.HL_DESKTOP_HOST_URL) return "client";
  if ((await readClientConfig()).hostUrl) return "client";
  // 有本地配置就自带 host（Windows 也可以，host 本身不依赖 POSIX shell）；
  // 没有配置就打开连接页，连已经运行的 host。
  return hasLocalConfig() ? "embedded" : "client";
}

function openMain(baseUrl: string, targetUrl: string, allowDevOrigin = false): void {
  const win = createAppWindow(baseUrl, allowDevOrigin ? devUiUrl : undefined);
  mainWindow = win;
  win.on("closed", () => {
    mainWindow = null;
  });
  void win.loadURL(targetUrl);
}

function openConnect(initial: string, message?: string): void {
  if (connectWindow) {
    connectWindow.focus();
    return;
  }
  const query: Record<string, string> = {};
  if (initial) query.initial = initial;
  if (message) query.message = message;
  const win = createConnectWindow(PRELOAD, CONNECT_PAGE, query);
  connectWindow = win;
  win.on("closed", () => {
    connectWindow = null;
  });
}

/** 连接成功：记住 host 地址，关掉连接页，打开主窗口 */
async function finishConnect(baseUrl: string): Promise<void> {
  await writeClientConfig({ hostUrl: baseUrl });
  const win = connectWindow;
  connectWindow = null;
  if (win && !win.isDestroyed()) win.close();
  openMain(baseUrl, baseUrl + "/");
}

async function runEmbedded(): Promise<void> {
  const host = await startEmbeddedHost({ devUiUrl });
  embeddedHost = host;
  // 局域网模式下 host.url 是 http://0.0.0.0:<port>，不能用于本机请求和 Host 校验；
  // 桌面内部一律走 loopback，手机可访问的地址由 /api/remote 单独提供。
  const localUrl = "http://127.0.0.1:" + host.port;
  const status = await ensureSession(localUrl, host.bootstrapUrl);
  if (status !== "ok") throw new Error("本地会话建立失败（bootstrap 未生效）");
  openMain(localUrl, devUiUrl ? devUiUrl + "/" : localUrl + "/", true);
}

async function runClient(): Promise<void> {
  const saved = await readClientConfig();
  const target = process.env.HL_DESKTOP_HOST_URL ?? saved.hostUrl ?? "";
  const bootstrapUrl = process.env.HL_DESKTOP_BOOTSTRAP;

  if (!target) {
    openConnect("");
    return;
  }

  const parsed = parseHostInput(target);
  if (!parsed.ok) {
    openConnect(target, parsed.message);
    return;
  }

  const status = await ensureSession(parsed.baseUrl, bootstrapUrl ?? parsed.bootstrapUrl);
  if (status === "ok") {
    await finishConnect(parsed.baseUrl);
    return;
  }
  openConnect(
    target,
    status === "offline"
      ? "连不上 " + parsed.baseUrl + "：请先在本机或远程机器上运行 pnpm web"
      : "会话无效或已过期：请粘贴新的 bootstrap 链接（带 token）",
  );
}

async function bootstrap(): Promise<void> {
  const mode = await resolveMode();
  if (mode === "client") await runClient();
  else await runEmbedded();
}

ipcMain.handle("hl:connect", async (event, input: unknown) => {
  if (!connectWindow || event.sender.id !== connectWindow.webContents.id) {
    return { ok: false, message: "非法请求" };
  }
  const result = await connectToHost(typeof input === "string" ? input : "");
  if (!result.ok) return result;
  await finishConnect(result.baseUrl);
  return { ok: true };
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = mainWindow ?? connectWindow;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.on("window-all-closed", () => app.quit());

  app.on("before-quit", (event) => {
    if (quitting || !embeddedHost) return;
    event.preventDefault();
    quitting = true;
    const closing = embeddedHost;
    embeddedHost = null;
    void closing.close().finally(() => app.quit());
  });

  app.whenReady().then(async () => {
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    try {
      await bootstrap();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write("[desktop] startup failed: " + message + "\n");
      dialog.showErrorBox("HL Agents 启动失败", message);
      quitting = true;
      if (embeddedHost) {
        const closing = embeddedHost;
        embeddedHost = null;
        await closing.close().catch(() => undefined);
      }
      app.quit();
    }
  });
}
