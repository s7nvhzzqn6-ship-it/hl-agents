import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { PluginRuntimeStatus } from "@hl/contracts";
import { useHostEvent } from "../../core/index.ts";
import { pluginApi } from "./shared.tsx";

/** 插件 UI 事件（来自宿主 SSE 的 plugin.event，已按 pluginId 过滤） */
export interface PluginUiEvent {
  type: string;
  payload: unknown;
}

/**
 * 统一 UI Bridge：内置 component 适配器与外置 iframe 适配器都实现这一层，
 * 插件界面只依赖 Bridge（invoke 白名单 uiApi + 事件 + 状态），不直接访问宿主接口。
 */
export interface PluginUiBridge {
  pluginId: string;
  invoke<T = unknown>(method: string, params?: unknown): Promise<T>;
  onEvent(handler: (event: PluginUiEvent) => void): () => void;
  onStatus(handler: (status: PluginRuntimeStatus) => void): () => void;
  host: { theme: "light" | "dark" };
}

const PluginUiBridgeContext = createContext<PluginUiBridge | null>(null);

function currentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark" || attr === "light") return attr;
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function PluginUiProvider({
  pluginId,
  initialStatus,
  children,
}: {
  pluginId: string;
  initialStatus: PluginRuntimeStatus;
  children: ReactNode;
}) {
  const eventListeners = useRef(new Set<(event: PluginUiEvent) => void>());
  const statusListeners = useRef(new Set<(status: PluginRuntimeStatus) => void>());
  const statusRef = useRef<PluginRuntimeStatus>(initialStatus);
  const [theme, setTheme] = useState<"light" | "dark">(currentTheme);

  useEffect(() => {
    statusRef.current = initialStatus;
    for (const listener of statusListeners.current) listener(initialStatus);
  }, [initialStatus]);

  useEffect(() => {
    const observer = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => setTheme(currentTheme()))
      : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer?.disconnect();
  }, []);

  useHostEvent("plugin.event", (event) => {
    if (event.pluginId !== pluginId) return;
    for (const listener of [...eventListeners.current]) listener(event.event);
  });

  useHostEvent("plugin.status", (event) => {
    if (event.pluginId !== pluginId) return;
    statusRef.current = event.status;
    for (const listener of [...statusListeners.current]) listener(event.status);
  });

  const bridge = useMemo<PluginUiBridge>(
    () => ({
      pluginId,
      invoke: async <T = unknown,>(method: string, params?: unknown): Promise<T> => {
        const response = await pluginApi.pluginRpc<T>(pluginId, method, params);
        return response.result;
      },
      onEvent: (handler) => {
        eventListeners.current.add(handler);
        return () => {
          eventListeners.current.delete(handler);
        };
      },
      onStatus: (handler) => {
        statusListeners.current.add(handler);
        handler(statusRef.current);
        return () => {
          statusListeners.current.delete(handler);
        };
      },
      host: { theme },
    }),
    [pluginId, theme],
  );

  return <PluginUiBridgeContext.Provider value={bridge}>{children}</PluginUiBridgeContext.Provider>;
}

export function usePluginBridge(): PluginUiBridge {
  const bridge = useContext(PluginUiBridgeContext);
  if (!bridge) throw new Error("usePluginBridge must be used inside PluginUiProvider");
  return bridge;
}

export function usePluginInvoke(): <T = unknown>(method: string, params?: unknown) => Promise<T> {
  const bridge = usePluginBridge();
  return bridge.invoke;
}

/** 订阅某一类型的插件事件；handler 可为内联函数（内部用 ref 保持稳定） */
export function usePluginEvent<T = unknown>(type: string, handler: (payload: T) => void): void {
  const bridge = usePluginBridge();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(
    () =>
      bridge.onEvent((event) => {
        if (event.type === type) handlerRef.current(event.payload as T);
      }),
    [bridge, type],
  );
}

/** 当前插件运行状态（由 plugin.status 事件驱动） */
export function usePluginStatus(): PluginRuntimeStatus {
  const bridge = usePluginBridge();
  const [status, setStatus] = useState<PluginRuntimeStatus>("stopped");
  useEffect(() => bridge.onStatus(setStatus), [bridge]);
  return status;
}
