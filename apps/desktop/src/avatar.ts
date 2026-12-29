import { app, ipcMain, Menu, screen, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DesktopPreferences, DesktopPreferencesPatch } from "@hl/contracts";
import { createAvatarWindow } from "./windows.ts";

export const AVATAR_SIZES: Record<DesktopPreferences["avatarSize"], { width: number; height: number }> = {
  sm: { width: 220, height: 300 },
  md: { width: 280, height: 380 },
  lg: { width: 360, height: 480 },
};

export interface SavedAvatarPosition {
  x: number;
  y: number;
}

export interface AvatarControllerDeps {
  preloadPath: string;
  getBaseUrl: () => string | null;
  getPreferences: () => DesktopPreferences;
  updatePreferences: (patch: DesktopPreferencesPatch) => Promise<DesktopPreferences>;
  showMainWindow: () => void;
  refreshTrayMenu?: () => void;
}

export interface AvatarController {
  ensureWindow: () => void;
  onPreferencesChanged: () => void;
  toggleVisible: () => Promise<void>;
  resetPosition: () => Promise<void>;
  sendVoiceToggle: () => void;
  trayMenuItems: () => MenuItemConstructorOptions[];
  getWindowUrl: () => string | null;
  dispose: () => void;
}

export function avatarSizeFor(size: DesktopPreferences["avatarSize"]): { width: number; height: number } {
  return AVATAR_SIZES[size] ?? AVATAR_SIZES.md;
}

function avatarConfigPath(): string {
  return path.join(app.getPath("userData"), "avatar.json");
}

async function readSavedPosition(): Promise<SavedAvatarPosition | null> {
  try {
    const parsed = JSON.parse(await readFile(avatarConfigPath(), "utf8")) as {
      x?: unknown;
      y?: unknown;
    };
    if (
      typeof parsed.x === "number" &&
      Number.isFinite(parsed.x) &&
      typeof parsed.y === "number" &&
      Number.isFinite(parsed.y)
    ) {
      return { x: Math.round(parsed.x), y: Math.round(parsed.y) };
    }
  } catch {
    // 首次启动或配置损坏时回退默认位置
  }
  return null;
}

async function writeSavedPosition(position: SavedAvatarPosition): Promise<void> {
  try {
    const file = avatarConfigPath();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ x: position.x, y: position.y }, null, 2) + "\n", {
      mode: 0o600,
    });
  } catch {
    // 位置保存失败不影响本次使用
  }
}

/** 把窗口位置夹到最近的显示器工作区内，兼容多显示器 / 负坐标 / 分辨率变化。 */
export function clampAvatarPosition(
  x: number,
  y: number,
  width: number,
  height: number,
): SavedAvatarPosition {
  const displays = screen.getAllDisplays();
  let target = displays[0];
  if (displays.length > 1) {
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const display of displays) {
      const area = display.workArea;
      const clampedX = Math.min(Math.max(x, area.x), area.x + area.width - width);
      const clampedY = Math.min(Math.max(y, area.y), area.y + area.height - height);
      const distance = Math.hypot(x - clampedX, y - clampedY);
      if (distance < bestDistance) {
        bestDistance = distance;
        target = display;
      }
    }
  }
  const area = (target ?? screen.getPrimaryDisplay()).workArea;
  return {
    x: Math.round(Math.min(Math.max(x, area.x), Math.max(area.x, area.x + area.width - width))),
    y: Math.round(Math.min(Math.max(y, area.y), Math.max(area.y, area.y + area.height - height))),
  };
}

export function defaultAvatarPosition(width: number, height: number): SavedAvatarPosition {
  const area = screen.getPrimaryDisplay().workArea;
  return clampAvatarPosition(area.x + area.width - width - 24, area.y + area.height - height - 24, width, height);
}

export function createAvatarController(deps: AvatarControllerDeps): AvatarController {
  let win: BrowserWindow | null = null;
  let currentBaseUrl = "";
  let currentSizeKey: DesktopPreferences["avatarSize"] = "md";
  let interactive = false;
  let dragTimer: NodeJS.Timeout | null = null;
  let dragGrab: { dx: number; dy: number } | null = null;

  const isAvatarSender = (event: { sender: Electron.WebContents }): boolean =>
    Boolean(win && !win.isDestroyed() && event.sender.id === win.webContents.id);

  function resolveBaseUrl(): string | null {
    const base = deps.getBaseUrl();
    if (!base) return null;
    return base.replace(/\/+$/, "");
  }

  function syncMouseIgnore(): void {
    if (!win || win.isDestroyed()) return;
    const prefs = deps.getPreferences();
    win.setIgnoreMouseEvents(prefs.avatarClickThrough || !interactive, { forward: true });
  }

  function stopDrag(save: boolean): void {
    if (dragTimer) {
      clearInterval(dragTimer);
      dragTimer = null;
    }
    dragGrab = null;
    if (!save) return;
    const w = win;
    if (w && !w.isDestroyed()) {
      const [x, y] = w.getPosition();
      const [width, height] = w.getSize();
      const clamped = clampAvatarPosition(x, y, width, height);
      if (clamped.x !== x || clamped.y !== y) w.setPosition(clamped.x, clamped.y);
      void writeSavedPosition(clamped);
    }
  }

  function applyWindowState(): void {
    const w = win;
    if (!w || w.isDestroyed()) return;
    const prefs = deps.getPreferences();
    w.setContentProtection(prefs.hideFromCapture);
    w.setAlwaysOnTop(prefs.avatarAlwaysOnTop, "floating");
    if (prefs.avatarSize !== currentSizeKey) {
      const [x, y] = w.getPosition();
      const [oldWidth, oldHeight] = w.getSize();
      const next = avatarSizeFor(prefs.avatarSize);
      const clamped = clampAvatarPosition(x + oldWidth - next.width, y + oldHeight - next.height, next.width, next.height);
      w.setBounds({ x: clamped.x, y: clamped.y, width: next.width, height: next.height });
      currentSizeKey = prefs.avatarSize;
      void writeSavedPosition(clamped);
    }
    syncMouseIgnore();
    if (prefs.avatarEnabled) {
      if (!w.isVisible()) w.showInactive();
    } else if (w.isVisible()) {
      w.hide();
    }
    if (!w.isDestroyed()) w.webContents.send("hl-avatar-preferences", prefs);
  }

  async function ensureWindowAsync(): Promise<void> {
    const prefs = deps.getPreferences();
    if (!prefs.avatarEnabled) {
      if (win && !win.isDestroyed()) win.hide();
      return;
    }
    const base = resolveBaseUrl();
    if (!base) return;
    if (win && !win.isDestroyed()) {
      if (base !== currentBaseUrl) {
        stopDrag(false);
        win.destroy();
        win = null;
      } else {
        applyWindowState();
        return;
      }
    }
    const size = avatarSizeFor(prefs.avatarSize);
    const saved = await readSavedPosition();
    const fallback = defaultAvatarPosition(size.width, size.height);
    const position = clampAvatarPosition(saved?.x ?? fallback.x, saved?.y ?? fallback.y, size.width, size.height);
    currentBaseUrl = base;
    currentSizeKey = prefs.avatarSize;
    interactive = false;
    let created: BrowserWindow;
    try {
      created = createAvatarWindow({
        url: `${base}/avatar.html?bot=main`,
        preloadPath: deps.preloadPath,
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        alwaysOnTop: prefs.avatarAlwaysOnTop,
        hideFromCapture: prefs.hideFromCapture,
      });
    } catch {
      return;
    }
    win = created;
    created.once("ready-to-show", () => {
      if (!created.isDestroyed()) applyWindowState();
    });
    created.on("closed", () => {
      if (win === created) {
        win = null;
        stopDrag(false);
      }
    });
  }

  function ensureWindow(): void {
    void ensureWindowAsync();
  }

  function onPreferencesChanged(): void {
    const prefs = deps.getPreferences();
    if (prefs.avatarEnabled) {
      if (!win || win.isDestroyed()) {
        void ensureWindowAsync();
      } else {
        applyWindowState();
      }
    } else if (win && !win.isDestroyed()) {
      applyWindowState();
    }
  }

  async function setEnabled(enabled: boolean): Promise<void> {
    await deps.updatePreferences({ avatarEnabled: enabled });
    deps.refreshTrayMenu?.();
    if (enabled) void ensureWindowAsync();
  }

  async function toggleVisible(): Promise<void> {
    const prefs = deps.getPreferences();
    await setEnabled(!prefs.avatarEnabled);
  }

  async function resetPosition(): Promise<void> {
    const prefs = deps.getPreferences();
    const size = avatarSizeFor(prefs.avatarSize);
    const position = defaultAvatarPosition(size.width, size.height);
    await writeSavedPosition(position);
    if (win && !win.isDestroyed()) {
      win.setBounds({ x: position.x, y: position.y, width: size.width, height: size.height });
      currentSizeKey = prefs.avatarSize;
    } else if (prefs.avatarEnabled) {
      void ensureWindowAsync();
    }
  }

  function sendVoiceToggle(): void {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("hl-avatar-voice-toggle");
    }
  }

  function buildContextMenu(): Menu {
    const prefs = deps.getPreferences();
    return Menu.buildFromTemplate([
      { label: "和悦悦说话 / 结束通话", click: () => sendVoiceToggle() },
      {
        label: "隐藏悦悦",
        click: () => {
          void setEnabled(false);
        },
      },
      { label: "重置悦悦位置", click: () => void resetPosition() },
      { type: "separator" },
      {
        label: "锁定鼠标穿透",
        type: "checkbox",
        checked: prefs.avatarClickThrough,
        click: (item) => {
          void deps
            .updatePreferences({ avatarClickThrough: item.checked })
            .then(() => deps.refreshTrayMenu?.());
        },
      },
      {
        label: "始终置顶",
        type: "checkbox",
        checked: prefs.avatarAlwaysOnTop,
        click: (item) => {
          void deps
            .updatePreferences({ avatarAlwaysOnTop: item.checked })
            .then(() => deps.refreshTrayMenu?.());
        },
      },
      { type: "separator" },
      { label: "打开主窗口", click: () => deps.showMainWindow() },
    ]);
  }

  function trayMenuItems(): MenuItemConstructorOptions[] {
    const prefs = deps.getPreferences();
    return [
      {
        label: "桌面形象「悦悦」",
        type: "checkbox",
        checked: prefs.avatarEnabled,
        click: (item) => {
          void setEnabled(item.checked);
        },
      },
      {
        label: "悦悦始终置顶",
        type: "checkbox",
        checked: prefs.avatarAlwaysOnTop,
        enabled: prefs.avatarEnabled,
        click: (item) => {
          void deps
            .updatePreferences({ avatarAlwaysOnTop: item.checked })
            .then(() => deps.refreshTrayMenu?.());
        },
      },
      {
        label: "锁定鼠标穿透",
        type: "checkbox",
        checked: prefs.avatarClickThrough,
        enabled: prefs.avatarEnabled,
        click: (item) => {
          void deps
            .updatePreferences({ avatarClickThrough: item.checked })
            .then(() => deps.refreshTrayMenu?.());
        },
      },
      {
        label: "让悦悦说话",
        enabled: prefs.avatarEnabled,
        click: () => sendVoiceToggle(),
      },
      {
        label: "重置悦悦位置",
        enabled: prefs.avatarEnabled,
        click: () => void resetPosition(),
      },
    ];
  }

  function installIpc(): void {
    ipcMain.handle("hl-avatar-get-state", (event) => {
      if (!isAvatarSender(event)) return null;
      return { preferences: { ...deps.getPreferences() } };
    });

    ipcMain.on("hl-avatar-drag-start", (event) => {
      if (!isAvatarSender(event) || !win || win.isDestroyed() || dragTimer) return;
      const cursor = screen.getCursorScreenPoint();
      const [wx, wy] = win.getPosition();
      dragGrab = { dx: cursor.x - wx, dy: cursor.y - wy };
      dragTimer = setInterval(() => {
        const w = win;
        if (!w || w.isDestroyed() || !dragGrab) {
          stopDrag(false);
          return;
        }
        const point = screen.getCursorScreenPoint();
        w.setPosition(Math.round(point.x - dragGrab.dx), Math.round(point.y - dragGrab.dy));
      }, 16);
    });

    ipcMain.on("hl-avatar-drag-end", (event) => {
      if (!isAvatarSender(event)) return;
      stopDrag(true);
    });

    ipcMain.on("hl-avatar-set-interactive", (event, next: unknown) => {
      if (!isAvatarSender(event)) return;
      const value = next === true;
      if (value === interactive) return;
      interactive = value;
      syncMouseIgnore();
    });

    ipcMain.on("hl-avatar-context-menu", (event) => {
      if (!isAvatarSender(event) || !win || win.isDestroyed()) return;
      buildContextMenu().popup({ window: win });
    });

    ipcMain.on("hl-avatar-hide", (event) => {
      if (!isAvatarSender(event)) return;
      void setEnabled(false);
    });

    ipcMain.on("hl-avatar-open-main", (event) => {
      if (!isAvatarSender(event)) return;
      deps.showMainWindow();
    });
  }

  installIpc();

  return {
    ensureWindow,
    onPreferencesChanged,
    toggleVisible,
    resetPosition,
    sendVoiceToggle,
    trayMenuItems,
    getWindowUrl: () =>
      win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win.webContents.getURL() : null,
    dispose: () => {
      stopDrag(false);
      if (win && !win.isDestroyed()) {
        win.destroy();
        win = null;
      }
    },
  };
}
