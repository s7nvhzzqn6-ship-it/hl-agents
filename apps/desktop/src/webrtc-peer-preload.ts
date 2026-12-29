import { contextBridge, ipcRenderer } from "electron";

/**
 * Minimal preload for the hidden WebRTC peer window.
 *
 * The page only gets a narrow request/command bridge; ipcRenderer itself is
 * never exposed. Binary DataChannel frames pass as cloneable Uint8Array
 * values (no base64 encoding).
 */
type RequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>;
type CommandHandler = (method: string, params: unknown) => void;

let requestHandler: RequestHandler | null = null;
let commandHandler: CommandHandler | null = null;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

ipcRenderer.on("hl:webrtc-peer:request", (_event, raw: unknown) => {
  const message = asRecord(raw);
  const id = typeof message.id === "string" ? message.id : "";
  if (!id) return;
  const method = typeof message.method === "string" ? message.method : "";
  const params = message.params;
  void (async () => {
    const handler = requestHandler;
    if (!handler) {
      ipcRenderer.send("hl:webrtc-peer:response", {
        id,
        ok: false,
        error: "WebRTC peer page is not ready",
      });
      return;
    }
    try {
      const value = await handler(method, params);
      ipcRenderer.send("hl:webrtc-peer:response", { id, ok: true, value });
    } catch (error) {
      ipcRenderer.send("hl:webrtc-peer:response", {
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});

ipcRenderer.on("hl:webrtc-peer:command", (_event, raw: unknown) => {
  const message = asRecord(raw);
  const method = typeof message.method === "string" ? message.method : "";
  const handler = commandHandler;
  if (!handler) return;
  try {
    handler(method, message.params);
  } catch {
    // command handler failures must not break the preload bridge
  }
});

contextBridge.exposeInMainWorld("hlWebRtcPeer", {
  ready: (): void => {
    ipcRenderer.send("hl:webrtc-peer:ready");
  },
  onRequest: (handler: RequestHandler): void => {
    requestHandler = typeof handler === "function" ? handler : null;
  },
  onCommand: (handler: CommandHandler): void => {
    commandHandler = typeof handler === "function" ? handler : null;
  },
  emit: (event: unknown): void => {
    ipcRenderer.send("hl:webrtc-peer:event", event);
  },
});
