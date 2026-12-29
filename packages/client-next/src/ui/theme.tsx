import { create } from "zustand";
import { Sun, Moon } from "lucide-react";
import { useEffect } from "react";
import { IconButton } from "./kit/IconButton.tsx";

type ThemeMode = "light" | "dark";
type Accent = "copper" | "teal" | "indigo" | "rose";

const THEME_KEY = "hl.theme";
const ACCENT_KEY = "hl.accent";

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

export const useThemeStore = create<{
  theme: ThemeMode;
  accent: Accent;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setAccent: (accent: Accent) => void;
}>((set) => ({
  theme: typeof window === "undefined" ? "light" : readInitialTheme(),
  accent: typeof window === "undefined" ? "copper" : readInitialAccent(),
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
}));

/** 将主题状态同步到 <html data-theme data-accent>（兼容既有 tokens.css）。 */
export function ThemeEffect() {
  const theme = useThemeStore((state) => state.theme);
  const accent = useThemeStore((state) => state.accent);
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    if (accent === "copper") root.removeAttribute("data-accent");
    else root.setAttribute("data-accent", accent);
  }, [theme, accent]);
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
