import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  type ReactNode,
} from "react";
import {
  readPanelWidth,
  writePanelWidth,
  sidebarStateKey,
  SIDE_PANEL_LABELS,
  type SidePanelKind,
  type SidePanelPayload,
  type SidePanelTab,
  type SidePanelTabKind,
} from "../types.ts";

export interface SidePanelContextValue {
  /** 当前上下文 Bot；缺省时面板展示空状态。 */
  botId: string | null;
  tabs: SidePanelTab[];
  activeTabId: string | null;
  activeTab: SidePanelTab | null;
  /** 兼容旧调用：当前激活标签的面板类型（新建标签为 null）。 */
  activeKind: SidePanelKind | null;
  payload: SidePanelPayload | null;
  isOpen: boolean;
  maximized: boolean;
  open: (kind: SidePanelKind, payload?: SidePanelPayload) => void;
  close: () => void;
  toggle: (kind: SidePanelKind, payload?: SidePanelPayload) => void;
  /** 新增一个「新建」空标签并激活（旧版工作区行为）。 */
  addTab: () => void;
  activateTab: (id: string) => void;
  closeTab: (id: string) => void;
  /** 把「新建」标签就地转成目标面板类型；若该类型已存在则合并到已有标签。 */
  setTabKind: (id: string, kind: SidePanelKind, payload?: SidePanelPayload) => void;
  toggleMaximized: () => void;
  getWidth: (kind: SidePanelKind) => number;
  setWidth: (kind: SidePanelKind, width: number) => void;
}

const SidePanelContext = createContext<SidePanelContextValue | null>(null);

interface PanelState {
  tabs: SidePanelTab[];
  activeTabId: string | null;
  isOpen: boolean;
  maximized: boolean;
  seq: number;
}

type PanelAction =
  | { type: "open"; kind: SidePanelKind; payload?: SidePanelPayload }
  | { type: "close" }
  | { type: "addBlank" }
  | { type: "activate"; id: string }
  | { type: "closeTab"; id: string }
  | { type: "setTabKind"; id: string; kind: SidePanelKind; payload?: SidePanelPayload }
  | { type: "toggleMaximized" };

function isTabKind(value: unknown): value is SidePanelTabKind {
  return typeof value === "string" && value in SIDE_PANEL_LABELS;
}

function isPanelKind(value: unknown): value is SidePanelKind {
  return typeof value === "string" && value in SIDE_PANEL_LABELS && value !== "new";
}

function loadState(botId: string | null): PanelState {
  const fallback: PanelState = {
    tabs: [],
    activeTabId: null,
    isOpen: false,
    maximized: false,
    seq: 1,
  };
  if (typeof sessionStorage === "undefined") return fallback;
  try {
    const raw = sessionStorage.getItem(sidebarStateKey(botId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as {
      tabs?: unknown;
      activeTabId?: unknown;
      isOpen?: unknown;
      maximized?: unknown;
    };
    const tabs: SidePanelTab[] = [];
    if (Array.isArray(parsed.tabs)) {
      for (const entry of parsed.tabs) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as { id?: unknown; kind?: unknown; title?: unknown };
        if (typeof record.id !== "string" || !isTabKind(record.kind)) continue;
        const title =
          typeof record.title === "string" && record.title.trim()
            ? record.title
            : SIDE_PANEL_LABELS[record.kind];
        tabs.push({ id: record.id, kind: record.kind, title, payload: null });
      }
    }
    const activeTabId =
      typeof parsed.activeTabId === "string" && tabs.some((tab) => tab.id === parsed.activeTabId)
        ? parsed.activeTabId
        : tabs[0]?.id ?? null;
    return {
      tabs,
      activeTabId,
      isOpen: parsed.isOpen === true,
      maximized: parsed.isOpen === true && parsed.maximized === true,
      seq: tabs.length + 1,
    };
  } catch {
    return fallback;
  }
}

function nextTabId(seq: number, kind: SidePanelTabKind): string {
  return `${kind}-${seq}`;
}

function openTab(state: PanelState, kind: SidePanelKind, payload?: SidePanelPayload): PanelState {
  const existing = state.tabs.find((tab) => tab.kind === kind);
  if (existing) {
    return {
      ...state,
      isOpen: true,
      activeTabId: existing.id,
      tabs: state.tabs.map((tab) =>
        tab.id === existing.id
          ? { ...tab, title: SIDE_PANEL_LABELS[kind], payload: payload ?? tab.payload }
          : tab,
      ),
    };
  }
  const id = nextTabId(state.seq, kind);
  const tab: SidePanelTab = {
    id,
    kind,
    title: SIDE_PANEL_LABELS[kind],
    payload: payload ?? null,
  };
  return {
    ...state,
    isOpen: true,
    activeTabId: id,
    tabs: [...state.tabs, tab],
    seq: state.seq + 1,
  };
}

function reducer(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case "open":
      return openTab(state, action.kind, action.payload);
    case "close":
      return {
        ...state,
        isOpen: false,
        maximized: false,
      };
    case "addBlank": {
      const existing = state.tabs.find((tab) => tab.kind === "new");
      if (existing) {
        return { ...state, isOpen: true, activeTabId: existing.id };
      }
      const id = nextTabId(state.seq, "new");
      return {
        ...state,
        isOpen: true,
        activeTabId: id,
        tabs: [...state.tabs, { id, kind: "new", title: SIDE_PANEL_LABELS.new, payload: null }],
        seq: state.seq + 1,
      };
    }
    case "activate":
      if (!state.tabs.some((tab) => tab.id === action.id)) return state;
      return { ...state, activeTabId: action.id, isOpen: true };
    case "closeTab": {
      const index = state.tabs.findIndex((tab) => tab.id === action.id);
      if (index < 0) return state;
      const tabs = state.tabs.filter((tab) => tab.id !== action.id);
      if (state.activeTabId !== action.id) return { ...state, tabs };
      const nextActive = tabs[Math.min(index, tabs.length - 1)] ?? null;
      return { ...state, tabs, activeTabId: nextActive?.id ?? null };
    }
    case "setTabKind": {
      const target = state.tabs.find((tab) => tab.id === action.id);
      if (!target) return state;
      const existing = state.tabs.find(
        (tab) => tab.id !== action.id && tab.kind === action.kind,
      );
      if (existing) {
        return {
          ...state,
          tabs: state.tabs
            .filter((tab) => tab.id !== action.id)
            .map((tab) =>
              tab.id === existing.id
                ? {
                    ...tab,
                    title: SIDE_PANEL_LABELS[action.kind],
                    payload: action.payload ?? tab.payload,
                  }
                : tab,
            ),
          activeTabId: existing.id,
          isOpen: true,
        };
      }
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          tab.id === action.id
            ? {
                ...tab,
                kind: action.kind,
                title: SIDE_PANEL_LABELS[action.kind],
                payload: action.payload ?? tab.payload,
              }
            : tab,
        ),
        activeTabId: action.id,
        isOpen: true,
      };
    }
    case "toggleMaximized":
      if (!state.isOpen) return state;
      return { ...state, maximized: !state.maximized };
    default:
      return state;
  }
}

export function SidePanelProvider({
  botId = null,
  children,
}: {
  botId?: string | null;
  children: ReactNode;
}) {
  const [state, dispatch] = useReducer(reducer, botId, loadState);

  useEffect(() => {
    if (typeof sessionStorage === "undefined") return;
    try {
      const tabs = state.tabs.map(({ id, kind, title }) => ({ id, kind, title }));
      sessionStorage.setItem(
        sidebarStateKey(botId),
        JSON.stringify({
          tabs,
          activeTabId: state.activeTabId,
          isOpen: state.isOpen,
          maximized: state.maximized,
        }),
      );
    } catch {
      // 存储不可用时只在当前会话保留
    }
  }, [botId, state.tabs, state.activeTabId, state.isOpen, state.maximized]);

  const open = useCallback((kind: SidePanelKind, payload?: SidePanelPayload) => {
    dispatch({ type: "open", kind, payload });
  }, []);
  const close = useCallback(() => dispatch({ type: "close" }), []);
  const addTab = useCallback(() => dispatch({ type: "addBlank" }), []);
  const activateTab = useCallback((id: string) => dispatch({ type: "activate", id }), []);
  const closeTab = useCallback((id: string) => dispatch({ type: "closeTab", id }), []);
  const setTabKindAction = useCallback(
    (id: string, kind: SidePanelKind, payload?: SidePanelPayload) =>
      dispatch({ type: "setTabKind", id, kind, payload }),
    [],
  );
  const toggleMaximized = useCallback(() => dispatch({ type: "toggleMaximized" }), []);

  const activeTab = useMemo(
    () => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null,
    [state.tabs, state.activeTabId],
  );

  const toggle = useCallback(
    (kind: SidePanelKind, payload?: SidePanelPayload) => {
      if (state.isOpen && activeTab?.kind === kind) {
        dispatch({ type: "close" });
        return;
      }
      dispatch({ type: "open", kind, payload });
    },
    [state.isOpen, activeTab],
  );

  const getWidth = useCallback(
    (kind: SidePanelKind) => readPanelWidth(botId, kind),
    [botId],
  );
  const setWidth = useCallback(
    (kind: SidePanelKind, width: number) => writePanelWidth(botId, kind, width),
    [botId],
  );

  const value = useMemo<SidePanelContextValue>(
    () => ({
      botId,
      tabs: state.tabs,
      activeTabId: state.activeTabId,
      activeTab,
      activeKind: activeTab && isPanelKind(activeTab.kind) ? activeTab.kind : null,
      payload: activeTab?.payload ?? null,
      isOpen: state.isOpen,
      maximized: state.maximized,
      open,
      close,
      toggle,
      addTab,
      activateTab,
      closeTab,
      setTabKind: setTabKindAction,
      toggleMaximized,
      getWidth,
      setWidth,
    }),
    [
      botId,
      state.tabs,
      state.activeTabId,
      activeTab,
      state.isOpen,
      state.maximized,
      open,
      close,
      toggle,
      addTab,
      activateTab,
      closeTab,
      setTabKindAction,
      toggleMaximized,
      getWidth,
      setWidth,
    ],
  );

  return <SidePanelContext.Provider value={value}>{children}</SidePanelContext.Provider>;
}

export function useSidePanel(): SidePanelContextValue {
  const context = useContext(SidePanelContext);
  if (!context) throw new Error("useSidePanel 必须在 SidePanelProvider 内使用");
  return context;
}

/** 可选读取：在 Provider 外调用时返回 null，方便独立嵌入面板组件的场景。 */
export function useOptionalSidePanel(): SidePanelContextValue | null {
  return useContext(SidePanelContext);
}
