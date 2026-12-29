import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  readPanelWidth,
  writePanelWidth,
  type SidePanelKind,
  type SidePanelPayload,
} from "../types.ts";

export interface SidePanelContextValue {
  /** 当前上下文 Bot；缺省时面板展示空状态。 */
  botId: string | null;
  activeKind: SidePanelKind | null;
  payload: SidePanelPayload | null;
  isOpen: boolean;
  open: (kind: SidePanelKind, payload?: SidePanelPayload) => void;
  close: () => void;
  toggle: (kind: SidePanelKind, payload?: SidePanelPayload) => void;
  getWidth: (kind: SidePanelKind) => number;
  setWidth: (kind: SidePanelKind, width: number) => void;
}

const SidePanelContext = createContext<SidePanelContextValue | null>(null);

export function SidePanelProvider({
  botId = null,
  children,
}: {
  botId?: string | null;
  children: ReactNode;
}) {
  const [activeKind, setActiveKind] = useState<SidePanelKind | null>(null);
  const [payload, setPayload] = useState<SidePanelPayload | null>(null);
  const activeKindRef = useRef<SidePanelKind | null>(null);
  activeKindRef.current = activeKind;

  const open = useCallback((kind: SidePanelKind, nextPayload?: SidePanelPayload) => {
    activeKindRef.current = kind;
    setActiveKind(kind);
    setPayload(nextPayload ?? null);
  }, []);

  const close = useCallback(() => {
    activeKindRef.current = null;
    setActiveKind(null);
    setPayload(null);
  }, []);

  const toggle = useCallback((kind: SidePanelKind, nextPayload?: SidePanelPayload) => {
    if (activeKindRef.current === kind) {
      activeKindRef.current = null;
      setActiveKind(null);
      setPayload(null);
      return;
    }
    activeKindRef.current = kind;
    setActiveKind(kind);
    setPayload(nextPayload ?? null);
  }, []);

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
      activeKind,
      payload,
      isOpen: activeKind !== null,
      open,
      close,
      toggle,
      getWidth,
      setWidth,
    }),
    [botId, activeKind, payload, open, close, toggle, getWidth, setWidth],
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
