/**
 * 界面外观偏好：桌面壳模式、界面密度与强调色。
 *
 * 这些偏好属于「本机 UI」而不是账号配置，因此保存在 localStorage，
 * 并通过一个极小的外部 store 在 App 与设置页之间同步。
 */
import { useEffect, useSyncExternalStore } from "react";

export type ShellMode = "redesign" | "classic";
export type DensityMode = "simple" | "advanced";
export type AccentPreset = "warm" | "teal" | "indigo" | "rose";

export interface AppearanceState {
  shell: ShellMode;
  density: DensityMode;
  accent: AccentPreset;
  /** 回复底部是否显示 token 用量与费用；耗时与执行步数始终显示 */
  showTurnUsage: boolean;
}

const KEYS = {
  shell: "hl.ui.shell",
  density: "hl.ui.density",
  accent: "hl.ui.accent",
  showTurnUsage: "hl.ui.showTurnUsage",
} as const;

const DEFAULT_STATE: AppearanceState = {
  shell: "redesign",
  density: "simple",
  accent: "warm",
  showTurnUsage: false,
};

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 存储不可用时仅在本次会话生效
  }
}

function initialShell(): ShellMode {
  if (typeof window === "undefined") return DEFAULT_STATE.shell;
  try {
    const param = new URLSearchParams(window.location.search).get("shell");
    if (param === "classic" || param === "redesign") return param;
  } catch {
    // ignore
  }
  return readStorage(KEYS.shell) === "classic" ? "classic" : "redesign";
}

function initialDensity(): DensityMode {
  if (typeof window === "undefined") return DEFAULT_STATE.density;
  try {
    const param = new URLSearchParams(window.location.search).get("density");
    if (param === "simple" || param === "advanced") return param;
  } catch {
    // ignore
  }
  return readStorage(KEYS.density) === "advanced" ? "advanced" : "simple";
}

function initialAccent(): AccentPreset {
  const stored = typeof window === "undefined" ? null : readStorage(KEYS.accent);
  return stored === "teal" || stored === "indigo" || stored === "rose" || stored === "warm"
    ? stored
    : DEFAULT_STATE.accent;
}

function initialShowTurnUsage(): boolean {
  return typeof window !== "undefined" && readStorage(KEYS.showTurnUsage) === "1";
}

let currentState: AppearanceState | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): AppearanceState {
  if (!currentState) {
    currentState = {
      shell: initialShell(),
      density: initialDensity(),
      accent: initialAccent(),
      showTurnUsage: initialShowTurnUsage(),
    };
  }
  return currentState;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function commit(patch: Partial<AppearanceState>): void {
  const base = getSnapshot();
  const next = { ...base, ...patch };
  if (
    next.shell === base.shell &&
    next.density === base.density &&
    next.accent === base.accent &&
    next.showTurnUsage === base.showTurnUsage
  ) {
    return;
  }
  currentState = next;
  if (patch.shell) writeStorage(KEYS.shell, patch.shell);
  if (patch.density) writeStorage(KEYS.density, patch.density);
  if (patch.accent) writeStorage(KEYS.accent, patch.accent);
  if (patch.showTurnUsage !== undefined) {
    writeStorage(KEYS.showTurnUsage, patch.showTurnUsage ? "1" : "0");
  }
  for (const listener of listeners) listener();
}

export function applyAppearanceToDocument(state: AppearanceState): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.accent = state.accent;
  root.dataset.density = state.density;
  root.dataset.shell = state.shell;
}

/** 读取并订阅外观偏好；跨组件修改会同步到所有使用方。 */
export function useAppearance(): AppearanceState & {
  setShell: (shell: ShellMode) => void;
  setDensity: (density: DensityMode) => void;
  setAccent: (accent: AccentPreset) => void;
  setShowTurnUsage: (show: boolean) => void;
} {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    applyAppearanceToDocument(state);
  }, [state]);
  return {
    ...state,
    setShell: (shell) => commit({ shell }),
    setDensity: (density) => commit({ density }),
    setAccent: (accent) => commit({ accent }),
    setShowTurnUsage: (showTurnUsage) => commit({ showTurnUsage }),
  };
}
/** 只订阅「是否显示用量脚注」：避免每个历史 TurnBlock 都挂整份外观副作用。 */
export function useShowTurnUsage(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().showTurnUsage,
    () => DEFAULT_STATE.showTurnUsage,
  );
}
