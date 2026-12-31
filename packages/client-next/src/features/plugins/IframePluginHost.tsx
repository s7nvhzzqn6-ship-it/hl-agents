import { useCallback, useEffect, useRef } from "react";
import type { PluginView } from "@hl/contracts";
import { ApiError, useHostEvent } from "../../core/index.ts";
import { errorMessage, pluginApi } from "./shared.tsx";

function hostTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark" || attr === "light") return attr;
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

interface PluginRpcRequest {
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

/**
 * 外置 iframe 插件宿主：
 * 1. 仅接受来自当前 iframe contentWindow 的 `{source:"hl-plugin", type:"ready"}`；
 * 2. 创建 MessageChannel，把 port2 随 init 消息转移给 iframe；
 * 3. port1 上处理插件 RPC 请求，并转发宿主 plugin.event / plugin.status 事件。
 */
export function IframePluginHost({ plugin }: { plugin: PluginView }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const readyHandledRef = useRef(false);

  const forwardToPort = useCallback((message: Record<string, unknown>) => {
    const port = portRef.current;
    if (!port) return;
    try {
      port.postMessage(message);
    } catch {
      // port 可能已随 iframe 卸载关闭
    }
  }, []);

  useHostEvent("plugin.event", (event) => {
    if (event.pluginId !== plugin.id) return;
    forwardToPort({
      source: "hl-host",
      type: "event",
      pluginId: event.pluginId,
      event: event.event,
    });
  });

  useHostEvent("plugin.status", (event) => {
    if (event.pluginId !== plugin.id) return;
    forwardToPort({
      source: "hl-host",
      type: "status",
      pluginId: event.pluginId,
      status: event.status,
      error: event.error,
    });
  });

  useEffect(() => {
    const pluginId = plugin.id;
    readyHandledRef.current = false;

    const handleMessage = (event: MessageEvent): void => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      const data = event.data as { source?: unknown; type?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.source !== "hl-plugin" || data.type !== "ready") return;
      if (readyHandledRef.current) return;
      readyHandledRef.current = true;

      const channel = new MessageChannel();
      const port = channel.port1;
      portRef.current?.close();
      portRef.current = port;
      port.onmessage = (messageEvent: MessageEvent) => {
        const request = messageEvent.data as PluginRpcRequest | null;
        if (!request || typeof request !== "object" || typeof request.method !== "string") return;
        const id = request.id;
        const method = request.method;
        const params = request.params;
        void (async () => {
          try {
            const response = await pluginApi.pluginRpc<unknown>(pluginId, method, params);
            port.postMessage({ id, ok: true, result: response.result });
          } catch (error) {
            const code = error instanceof ApiError ? error.code : "RPC_ERROR";
            port.postMessage({
              id,
              ok: false,
              error: { code, message: errorMessage(error) },
            });
          }
        })();
      };
      port.start();

      frameWindow.postMessage(
        {
          source: "hl-host",
          type: "init",
          pluginId,
          theme: hostTheme(),
          port: channel.port2,
        },
        "*",
        [channel.port2],
      );
    };

    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
      portRef.current?.close();
      portRef.current = null;
      readyHandledRef.current = false;
    };
  }, [plugin.id]);

  const handleLoad = (): void => {
    // iframe 加载完成：若尚未握手（ready 可能在监听器挂载前就发出），主动发 handshake 让页面重发 ready。
    // 已经握手成功则不动现有端口，避免把刚建立的 Bridge 关掉。
    if (readyHandledRef.current) return;
    try {
      iframeRef.current?.contentWindow?.postMessage({ source: "hl-host", type: "handshake" }, "*");
    } catch {
      // iframe 可能尚未就绪
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <iframe
        ref={iframeRef}
        title={plugin.name || plugin.id}
        src={`/api/plugins/${encodeURIComponent(plugin.id)}/ui/`}
        sandbox="allow-scripts"
        onLoad={handleLoad}
        className="h-full min-h-0 w-full flex-1 border-0 bg-[var(--canvas)]"
        data-testid="plugin-ui-iframe"
      />
    </div>
  );
}
