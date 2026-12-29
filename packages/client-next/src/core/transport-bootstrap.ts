/**
 * Feature-flagged client transport bootstrap.
 *
 * When enabled in Gateway mode via:
 * - `localStorage["hl.transport.v2"] === "1"`, or
 * - `window.__HL_TRANSPORT_V2__ === true`, or
 * - query parameter `?transport=v2`,
 *
 * installs a relay v2 `TransportManager` bridge into `@hl/client/core` so
 * Host API requests/SSE flow over the Gateway relay WebSocket. Local host mode
 * (`meta.gatewayMode === false`) is left untouched and all other cases keep the
 * existing native `fetch` behavior.
 */
import { isClientTransportEligiblePath, setClientTransport } from "@hl/client/core";
import type { ClientTransportBridge } from "@hl/client/core";
import { TransportManager } from "./transport/manager.ts";
import type { TransportAdapterFactories } from "./transport/manager.ts";
import { createRelayTransport } from "./transport/relay-adapter.ts";
import { createP2PTransport } from "./transport/p2p-adapter.ts";
import { readableToStream } from "./transport/streams.ts";
import type {
  HttpResponse,
  SseRequest,
  SseStream,
  TransportKind,
} from "./transport/types.ts";

export interface ClientTransportMeta {
  gatewayMode?: boolean;
  host?: { id?: string };
}

interface TransportBootstrapGlobals {
  localStorage?: { getItem(key: string): string | null };
  location?: { protocol?: string; host?: string; search?: string };
  __HL_TRANSPORT_V2__?: unknown;
  __hlTransportManager?: TransportManager;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

const bootstrapGlobals = globalThis as unknown as TransportBootstrapGlobals;

function readLocalStorage(key: string): string | null {
  try {
    return bootstrapGlobals.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function isTransportV2Requested(): boolean {
  if (readLocalStorage("hl.transport.v2") === "1") return true;
  if (bootstrapGlobals.__HL_TRANSPORT_V2__ === true) return true;
  const search = bootstrapGlobals.location?.search;
  if (typeof search === "string" && search.length > 0) {
    try {
      if (new URLSearchParams(search).get("transport") === "v2") return true;
    } catch {
      // ignore malformed query strings
    }
  }
  return false;
}

function isP2PRequested(): boolean {
  return readLocalStorage("hl.transport.p2p") === "1";
}

function isTransportDebug(): boolean {
  return readLocalStorage("hl.transport.debug") === "1";
}

function debugWarn(...args: unknown[]): void {
  if (!isTransportDebug()) return;
  try {
    console.warn(...args);
  } catch {
    // ignore console failures
  }
}

function resolveRelayUrl(): string {
  const loc = bootstrapGlobals.location;
  if (
    loc &&
    typeof loc.protocol === "string" &&
    typeof loc.host === "string" &&
    loc.host.length > 0 &&
    (loc.protocol === "http:" || loc.protocol === "https:")
  ) {
    const wsProtocol = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProtocol}//${loc.host}/api/transport/relay?transport=v2`;
  }
  return "/api/transport/relay?transport=v2";
}

function toResponse(response: HttpResponse): Response {
  const headers = new Headers();
  for (const [key, value] of Object.entries(response.headers ?? {})) {
    try {
      headers.set(key, value);
    } catch {
      // skip header names/values rejected by the browser
    }
  }
  const status =
    typeof response.status === "number" && response.status >= 200 && response.status <= 599
      ? response.status
      : 502;
  const nullBody = status === 204 || status === 205 || status === 304;
  let body: ReadableStream<Uint8Array> | null = null;
  if (!nullBody) {
    const source = response.body;
    if (
      source !== null &&
      typeof source === "object" &&
      typeof (source as ReadableStream<Uint8Array>).getReader === "function"
    ) {
      body = source as ReadableStream<Uint8Array>;
    } else if (
      source !== null &&
      typeof source === "object" &&
      typeof (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"
    ) {
      body = readableToStream(source as AsyncIterable<Uint8Array>);
    } else {
      body = readableToStream(new Uint8Array());
    }
  }
  return new Response(body, {
    status,
    statusText: response.statusText ?? "",
    headers,
  });
}

function ensureConnecting(manager: TransportManager): void {
  if (
    manager.state === "connected" ||
    manager.state === "connecting" ||
    manager.state === "reconnecting" ||
    manager.state === "closed"
  ) {
    return;
  }
  try {
    const attempt = manager.connect();
    attempt.catch((error: unknown) => {
      debugWarn("[transport] connect failed", error);
    });
  } catch (error) {
    debugWarn("[transport] connect failed", error);
  }
}

function createClientTransportBridge(manager: TransportManager): ClientTransportBridge {
  return {
    isEligible: isClientTransportEligiblePath,
    request: async (input) => {
      ensureConnecting(manager);
      const response = await manager.request({
        method: input.method,
        path: input.path,
        headers: input.headers,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      return toResponse(response);
    },
    openSse: async (input): Promise<SseStream> => {
      ensureConnecting(manager);
      const request: SseRequest = {
        path: input.path,
        method: input.method ?? "GET",
        headers: { Accept: "text/event-stream", ...(input.headers ?? {}) },
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.lastEventId !== undefined ? { lastEventId: input.lastEventId } : {}),
        ...(input.withCredentials !== undefined ? { withCredentials: input.withCredentials } : {}),
      };
      return manager.openSse(request);
    },
  };
}

let initialized = false;
let activeManager: TransportManager | null = null;
let unloadHandler: (() => void) | null = null;

/**
 * Initialize the feature-flagged client transport once. Safe to call
 * repeatedly; only the first call attempts installation.
 *
 * @param meta Host `/api/meta` result; when omitted or local mode, no transport is installed.
 * @returns `true` when the transport bridge was installed.
 */
export function initClientTransport(meta?: ClientTransportMeta): boolean {
  if (initialized) return activeManager !== null;
  initialized = true;
  if (!meta) return false;
  if (meta.gatewayMode === false) return false;
  if (!isTransportV2Requested()) return false;

  const relayUrl = resolveRelayUrl();
  const factories: TransportAdapterFactories = {
    relay: () => createRelayTransport({ url: relayUrl }),
  };
  const priority: TransportKind[] = ["relay"];
  const hostId = meta.host?.id;
  if (isP2PRequested() && typeof hostId === "string" && hostId.length > 0) {
    factories.p2p = () => createP2PTransport({ hostId });
    priority.unshift("p2p");
  }

  const manager = new TransportManager(factories, {
    priority,
    onStateChange: (change) => {
      debugWarn(
        `[transport] ${change.previousState} -> ${change.state}` +
          (change.activeKind ? ` (${change.activeKind})` : ""),
        change.error ?? "",
      );
    },
  });
  activeManager = manager;

  setClientTransport(createClientTransportBridge(manager));
  bootstrapGlobals.__hlTransportManager = manager;

  unloadHandler = () => {
    disposeClientTransport();
  };
  bootstrapGlobals.addEventListener?.("beforeunload", unloadHandler);

  try {
    const attempt = manager.connect();
    attempt.catch((error: unknown) => {
      debugWarn("[transport] initial connect failed", error);
    });
  } catch (error) {
    debugWarn("[transport] initial connect failed", error);
  }
  debugWarn("[transport] initialized", { relayUrl, priority });
  return true;
}

/** Clear the bridge and close the active transport manager (unload/tests). */
export function disposeClientTransport(): void {
  const manager = activeManager;
  activeManager = null;
  setClientTransport(null);
  if (bootstrapGlobals.__hlTransportManager === manager) {
    bootstrapGlobals.__hlTransportManager = undefined;
  }
  if (unloadHandler) {
    bootstrapGlobals.removeEventListener?.("beforeunload", unloadHandler);
    unloadHandler = null;
  }
  initialized = false;
  if (manager) {
    try {
      void Promise.resolve(manager.close()).catch(() => {});
    } catch {
      // ignore close errors during teardown
    }
  }
}
