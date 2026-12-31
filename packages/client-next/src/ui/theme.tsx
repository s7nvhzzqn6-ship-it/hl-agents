import { create } from "zustand";
import { Sun, Moon } from "lucide-react";
import { useEffect } from "react";
import type { UiFontSize } from "@hl/contracts";
import { api } from "../core/index.ts";
import { IconButton } from "./kit/IconButton.tsx";

type ThemeMode = "light" | "dark";
type Accent = "copper" | "teal" | "indigo" | "rose";
type FontSize = UiFontSize;

const THEME_KEY = "hl.theme";
const ACCENT_KEY = "hl.accent";
const FONT_SIZE_KEY = "hl.fontSize";

function readInitialTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // ignore
  }
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readInitialAccent(): Accent {
  try {
    const stored = localStorage.getItem(ACCENT_KEY);
    if (stored === "copper" || stored === "teal" || stored === "indigo" || stored === "rose") return stored;
  } catch {
    // ignore
  }
  return "copper";
}

function readInitialFontSize(): FontSize {
  try {
    const stored = localStorage.getItem(FONT_SIZE_KEY);
    if (stored === "sm" || stored === "md" || stored === "lg") return stored;
  } catch {
    // ignore
  }
  return "md";
}

function persistFontSize(fontSize: FontSize): void {
  try {
    localStorage.setItem(FONT_SIZE_KEY, fontSize);
  } catch {
    // ignore
  }
}

export const useThemeStore = create<{
  theme: ThemeMode;
  accent: Accent;
  fontSize: FontSize;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setAccent: (accent: Accent) => void;
  setFontSize: (fontSize: FontSize) => void;
}>((set) => ({
  theme: typeof window === "undefined" ? "light" : readInitialTheme(),
  accent: typeof window === "undefined" ? "copper" : readInitialAccent(),
  fontSize: typeof window === "undefined" ? "md" : readInitialFontSize(),
  setTheme: (theme) => {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore
    }
    set({ theme });
  },
  toggleTheme: () =>
    set((state) => {
      const theme = state.theme === "dark" ? "light" : "dark";
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch {
        // ignore
      }
      return { theme };
    }),
  setAccent: (accent) => {
    try {
      localStorage.setItem(ACCENT_KEY, accent);
    } catch {
      // ignore
    }
    set({ accent });
  },
  setFontSize: (fontSize) => {
    persistFontSize(fontSize);
    set({ fontSize });
  },
}));

/** 将主题、强调色与界面字号同步到 <html>（字号由 CSS zoom 统一缩放全部硬编码像素字号）。 */
export function ThemeEffect() {
  const theme = useThemeStore((state) => state.theme);
  const accent = useThemeStore((state) => state.accent);
  const fontSize = useThemeStore((state) => state.fontSize);
  const setFontSize = useThemeStore((state) => state.setFontSize);
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    if (accent === "copper") root.removeAttribute("data-accent");
    else root.setAttribute("data-accent", accent);
  }, [theme, accent]);
  // 同步浏览器/PWA 顶部状态栏颜色。
  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#141413" : "#f9f8f6");
  }, [theme]);
  useEffect(() => {
    const root = document.documentElement;
    const factor = fontSize === "lg" ? 1.16 : fontSize === "md" ? 1.08 : 1;
    const bridge = (window as Window & { hlDesktop?: { setZoom?: (factor: number) => void } })
      .hlDesktop;
    if (bridge?.setZoom) {
      // 桌面端用 Electron 窗口缩放，视口与 100dvh 会一起重算，不产生溢出。
      root.removeAttribute("data-font-size");
      bridge.setZoom(factor);
    } else {
      // 浏览器端用根级 CSS zoom 兜底，覆盖组件内全部像素字号。
      root.setAttribute("data-font-size", fontSize);
    }
  }, [fontSize]);
  // 启动时从服务端同步字号偏好（跨设备）；离线或网关模式失败时沿用本机缓存。
  useEffect(() => {
    let cancelled = false;
    void api
      .settings()
      .then((settings) => {
        if (cancelled) return;
        const remote = settings.uiFontSize;
        if (remote === "sm" || remote === "md" || remote === "lg") setFontSize(remote);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [setFontSize]);
  return null;
}

export function ThemeToggle() {
  const theme = useThemeStore((state) => state.theme);
  const toggleTheme = useThemeStore((state) => state.toggleTheme);
  return (
    <IconButton label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"} onClick={toggleTheme}>
      {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
    </IconButton>
  );
}
