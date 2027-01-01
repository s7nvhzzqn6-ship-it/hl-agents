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
import type { ClientTransportBody, ClientTransportBridge } from "@hl/client/core";
import { TransportManager } from "./transport/manager.ts";
import type {
  TransportAdapterFactories,
  TransportManagerSnapshot,
  TransportManagerStateChange,
} from "./transport/manager.ts";
import { createRelayTransport } from "./transport/relay-adapter.ts";
import { createP2PTransport } from "./transport/p2p-adapter.ts";
import { readableToStream } from "./transport/streams.ts";
import { TransportError } from "./transport/types.ts";
import type {
  HttpResponse,
  SseRequest,
  SseStream,
  Transport,
  TransportKind,
  WsCloseEventLike,
  WsErrorEventLike,
  WsLike,
  WsMessageEventLike,
} from "./transport/types.ts";

export interface ClientTransportMeta {
  gatewayMode?: boolean;
  host?: { id?: string };
  /** Gateway 中注册的当前 Host id；经入口代理/本地模式时用于 P2P 信令目标 */
  gatewayHostId?: string | null;
}

interface TransportBootstrapGlobals {
  localStorage?: { getItem(key: string): string | null };
  location?: { protocol?: string; host?: string; hostname?: string; search?: string };
  __HL_TRANSPORT_V2__?: unknown;
  __hlTransportManager?: TransportManager;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  document?: {
    visibilityState?: string;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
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
  // 默认开启：Gateway 模式下手机无需手动配置；仅当用户显式关闭时停用。
  const stored = readLocalStorage("hl.transport.v2");
  if (stored === "0" || stored === "off") return false;
  if (bootstrapGlobals.__HL_TRANSPORT_V2__ === false) return false;
  if (stored === "1") return true;
  if (bootstrapGlobals.__HL_TRANSPORT_V2__ === true) return true;
  const search = bootstrapGlobals.location?.search;
  if (typeof search === "string" && search.length > 0) {
    try {
      const param = new URLSearchParams(search).get("transport");
      if (param === "off" || param === "v1") return false;
    } catch {
      // ignore malformed query strings
    }
  }
  return true;
}

function isDirectLocalOrigin(): boolean {
  const hostname = bootstrapGlobals.location?.hostname?.trim().toLowerCase();
  if (!hostname) return false;
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname === "0.0.0.0"
  );
}

function isP2PRequested(): boolean {
  // 默认优先尝试 P2P；失败/不可用时 TransportManager 自动回退 Relay。
  const stored = readLocalStorage("hl.transport.p2p");
  return stored !== "0" && stored !== "off";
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
  // 走传输层的请求绕过了浏览器的自动解压（原生 fetch 才会透明处理 Content-Encoding），
  // 这里按响应头手动解压；解压失败由上层请求错误/回退逻辑处理。
  const contentEncoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (body && (contentEncoding === "gzip" || contentEncoding === "x-gzip")) {
    if (typeof DecompressionStream !== "undefined") {
      body = body.pipeThrough(
        new DecompressionStream("gzip") as unknown as ReadableWritablePair<
          Uint8Array,
          Uint8Array
        >,
      );
      headers.delete("content-encoding");
      headers.delete("content-length");
    }
  }
  return new Response(body, {
    status,
    statusText: response.statusText ?? "",
    headers,
  });
}

/** 断线后自动重连的退避参数：500ms 起，指数增长到 8s。 */
const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 8_000;
/** 请求路径等待传输层就绪的最长时间，超时才回退到原生 HTTP。
 *  5000ms：覆盖一次 P2P 尝试（默认 4s 超时）后回退中继建链的时间。 */
const CONNECT_WAIT_TIMEOUT_MS = 5_000;

/**
 * 确保传输层正在连接/已连接（幂等）。注意：`closed` 不再视为终态，
 * 中继被网关以 1000 正常关闭后同样需要重新连接。
 */
function ensureConnecting(manager: TransportManager): void {
  if (
    manager.state === "connected" ||
    manager.state === "connecting" ||
    manager.state === "reconnecting"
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

/**
 * 等待传输层可用（最多 `timeoutMs`）：已连接立即返回 true；否则触发连接并
 * 等待变成 connected；连接失败（所有适配器都失败）或超时返回 false，由调用方
 * 决定是否回退到原生 HTTP。
 */
function waitForConnection(manager: TransportManager, timeoutMs: number): Promise<boolean> {
  if (manager.state === "connected") return Promise.resolve(true);
  ensureConnecting(manager);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(ok);
    };
    const unsubscribe = manager.onStateChange((change: TransportManagerStateChange) => {
      if (change.state === "connected") finish(true);
      else if (change.state === "failed" || change.state === "closed") finish(false);
    });
    const timer = setTimeout(() => finish(manager.state === "connected"), Math.max(1, timeoutMs));
    // 订阅前状态可能已变化，补一次检查
    if (manager.state === "connected") finish(true);
  });
}

/**
 * Transport v2/P2P requests travel outside the browser HTTP stack, so the
 * browser never attaches the HttpOnly Gateway session cookie automatically.
 * Fetch the current session token once (same-origin authenticated endpoint)
 * and inject it as a Cookie header in transport channel metadata so Host's
 * existing Gateway cookie validation keeps working unchanged.
 */
async function ensureTransportSessionCookie(): Promise<string | null> {
  if (transportSessionCookie) return transportSessionCookie;
  if (transportSessionInflight) return transportSessionInflight;
  const job = (async () => {
    try {
      const res = await fetch("/api/transport/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) return null;
      const payload = (await res.json().catch(() => null)) as { token?: unknown } | null;
      const token = typeof payload?.token === "string" ? payload.token.trim() : "";
      if (!token) return null;
      transportSessionCookie = "hl_gw_session=" + token;
      return transportSessionCookie;
    } catch {
      return null;
    } finally {
      transportSessionInflight = null;
    }
  })();
  transportSessionInflight = job;
  return job;
}

function createClientTransportBridge(manager: TransportManager): ClientTransportBridge {
  return {
    isEligible: isClientTransportEligiblePath,
    request: async (input) => {
      await waitForConnection(manager, CONNECT_WAIT_TIMEOUT_MS);
      const cookie = await ensureTransportSessionCookie();
      const headers: Record<string, string> = {
        ...(cookie ? { cookie } : {}),
        ...(input.headers ?? {}),
      };
      // 走传输层的响应不经过浏览器自动解压（toResponse 里手动解），
      // 因此这里主动声明可接受 gzip，让 Host 把大快照/列表压缩后再下发。
      const hasAcceptEncoding = Object.keys(headers).some(
        (key) => key.toLowerCase() === "accept-encoding",
      );
      if (!hasAcceptEncoding && typeof DecompressionStream !== "undefined") {
        headers["accept-encoding"] = "gzip";
      }
      const response = await manager.request({
        method: input.method,
        path: input.path,
        headers,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      return toResponse(response);
    },
    openSse: async (input): Promise<SseStream> => {
      await waitForConnection(manager, CONNECT_WAIT_TIMEOUT_MS);
      const cookie = await ensureTransportSessionCookie();
      const request: SseRequest = {
        path: input.path,
        method: input.method ?? "GET",
        headers: {
          Accept: "text/event-stream",
          ...(cookie ? { cookie } : {}),
          ...(input.headers ?? {}),
        },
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
let transportSessionCookie: string | null = null;
let transportSessionInflight: Promise<string | null> | null = null;
let unloadHandler: (() => void) | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let resumeCleanup: (() => void) | null = null;
const transportStatusListeners = new Set<(snapshot: TransportManagerSnapshot | null) => void>();

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/** 连接断开（failed / closed）后按指数退避自动重连，直到再次 connected。 */
function scheduleReconnect(manager: TransportManager): void {
  if (activeManager !== manager) return;
  if (reconnectTimer !== null) return;
  if (
    manager.state === "connected" ||
    manager.state === "connecting" ||
    manager.state === "reconnecting"
  ) {
    return;
  }
  const base = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  const delay = Math.round(base * (0.8 + Math.random() * 0.4));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (activeManager !== manager) return;
    if (
      manager.state === "connected" ||
      manager.state === "connecting" ||
      manager.state === "reconnecting"
    ) {
      return;
    }
    debugWarn("[transport] auto reconnect attempt", reconnectAttempt);
    try {
      const attempt = manager.connect();
      attempt.catch((error: unknown) => {
        debugWarn("[transport] auto reconnect failed", error);
        // connect 失败会走 state=failed 的 onStateChange 再次调度；这里兜底
        scheduleReconnect(manager);
      });
    } catch (error) {
      debugWarn("[transport] auto reconnect failed", error);
      scheduleReconnect(manager);
    }
  }, delay);
}

/** 页面回到前台 / 网络恢复时立即重连（不等退避计时器）。 */
function triggerResume(manager: TransportManager): void {
  if (activeManager !== manager) return;
  if (
    manager.state === "connected" ||
    manager.state === "connecting" ||
    manager.state === "reconnecting"
  ) {
    return;
  }
  clearReconnectTimer();
  reconnectAttempt = 0;
  debugWarn("[transport] resume reconnect", manager.state);
  ensureConnecting(manager);
}

function notifyTransportStatus(): void {
  const snapshot = activeManager?.snapshot() ?? null;
  for (const listener of [...transportStatusListeners]) {
    try {
      listener(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

/** Snapshot of the active client transport (or null when native/local mode). */
export function getClientTransportSnapshot(): TransportManagerSnapshot | null {
  return activeManager?.snapshot() ?? null;
}

/** Subscribe to transport connection mode changes for UI indicators. */
export function subscribeClientTransport(
  listener: (snapshot: TransportManagerSnapshot | null) => void,
): () => void {
  transportStatusListeners.add(listener);
  try {
    listener(activeManager?.snapshot() ?? null);
  } catch {
    // ignore listener errors
  }
  return () => {
    transportStatusListeners.delete(listener);
  };
}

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
  // 桌面端本机直连（127.0.0.1 / localhost 访问内嵌 Host）不需要也不应启用 Gateway 传输层；
  // 只有经 Gateway 入口访问（手机 PWA/浏览器、桌面端远程窗口）才走 P2P/Relay。
  if (isDirectLocalOrigin()) return false;
  if (!isTransportV2Requested()) return false;

  const relayUrl = resolveRelayUrl();
  const factories: TransportAdapterFactories = {
    relay: () => createRelayTransport({ url: relayUrl }),
  };
  const priority: TransportKind[] = ["relay"];
  const hostId = meta.gatewayHostId || meta.host?.id;
  if (isP2PRequested() && typeof hostId === "string" && hostId.length > 0) {
    // P2P 熔断：连续多次失败（移动网络下 ICE/TURN 经常打不通）后短时间内跳过
    // P2P 直接走中继，避免每次重连都白等一整个 P2P 超时。
    let p2pFailureStreak = 0;
    let p2pCooldownUntil = 0;
    factories.p2p = (): Transport => {
      if (Date.now() < p2pCooldownUntil) {
        throw new TransportError("P2P 直连暂时熔断，先走中继", "p2p-failed", { kind: "p2p" });
      }
      const inner = createP2PTransport({ hostId });
      return {
        kind: inner.kind,
        get state() {
          return inner.state;
        },
        async connect(signal?: AbortSignal) {
          try {
            await inner.connect(signal);
            p2pFailureStreak = 0;
            p2pCooldownUntil = 0;
          } catch (error) {
            const code = (error as { code?: unknown } | null)?.code;
            if (code !== "superseded" && code !== "aborted") {
              p2pFailureStreak += 1;
              if (p2pFailureStreak >= 2) {
                p2pCooldownUntil = Date.now() + 5 * 60_000;
                p2pFailureStreak = 0;
              }
            }
            throw error;
          }
        },
        close: () => inner.close(),
        request: (request) => inner.request(request),
        openSse: (request) => inner.openSse(request),
        openWs: (request) => inner.openWs(request),
        onStateChange: (listener) => inner.onStateChange(listener),
      } satisfies Transport;
    };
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
      if (change.state === "connected") {
        reconnectAttempt = 0;
        clearReconnectTimer();
      } else if (change.state === "failed" || change.state === "closed") {
        scheduleReconnect(manager);
      }
      notifyTransportStatus();
    },
  });
  activeManager = manager;
  notifyTransportStatus();

  setClientTransport(createClientTransportBridge(manager));
  bootstrapGlobals.__hlTransportManager = manager;

  unloadHandler = () => {
    disposeClientTransport();
  };
  bootstrapGlobals.addEventListener?.("beforeunload", unloadHandler);

  // 移动端 PWA 从后台恢复 / 网络切换回来时，底层连接往往已经死了，
  // 立刻触发一次重连，而不是等退避计时器。
  const handleOnline = (): void => triggerResume(manager);
  const handlePageShow = (): void => triggerResume(manager);
  const handleVisibility = (): void => {
    if (bootstrapGlobals.document?.visibilityState === "visible") triggerResume(manager);
  };
  bootstrapGlobals.addEventListener?.("online", handleOnline);
  bootstrapGlobals.addEventListener?.("pageshow", handlePageShow);
  bootstrapGlobals.document?.addEventListener?.("visibilitychange", handleVisibility);
  resumeCleanup = () => {
    bootstrapGlobals.removeEventListener?.("online", handleOnline);
    bootstrapGlobals.removeEventListener?.("pageshow", handlePageShow);
    bootstrapGlobals.document?.removeEventListener?.("visibilitychange", handleVisibility);
    resumeCleanup = null;
  };

  try {
    const attempt = manager.connect();
    attempt
      .then(() => notifyTransportStatus())
      .catch((error: unknown) => {
        debugWarn("[transport] initial connect failed", error);
        notifyTransportStatus();
      });
  } catch (error) {
    debugWarn("[transport] initial connect failed", error);
    notifyTransportStatus();
  }
  debugWarn("[transport] initialized", { relayUrl, priority });
  return true;
}

/** Clear the bridge and close the active transport manager (unload/tests). */
export function disposeClientTransport(): void {
  const manager = activeManager;
  activeManager = null;
  transportSessionCookie = null;
  transportSessionInflight = null;
  clearReconnectTimer();
  reconnectAttempt = 0;
  resumeCleanup?.();
  notifyTransportStatus();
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

/** Whether the feature-flagged client transport bridge is currently installed. */
export function isClientTransportActive(): boolean {
  return activeManager !== null;
}

/** Return the active transport manager (or `null` when the flag is off). */
export function getClientTransportManager(): TransportManager | null {
  return activeManager;
}

/* -------------------------------------------------------------------------- */
/* Host WebSocket / fetch helpers with native fallback                        */
/* -------------------------------------------------------------------------- */

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

interface WsTarget {
  transportPath: string | null;
  nativeUrl: string;
}

function resolveWsTarget(pathOrUrl: string): WsTarget {
  const loc = bootstrapGlobals.location;
  const locProtocol = loc?.protocol;
  const locHost = loc?.host;
  if (/^[a-z][a-z0-9+.-]*:/i.test(pathOrUrl)) {
    let url: URL | null = null;
    try { url = new URL(pathOrUrl); } catch { url = null; }
    if (!url) return { transportPath: null, nativeUrl: pathOrUrl };
    const isWs = url.protocol === "ws:" || url.protocol === "wss:";
    const isHttp = url.protocol === "http:" || url.protocol === "https:";
    if (!isWs && !isHttp) return { transportPath: null, nativeUrl: pathOrUrl };
    const wsProtocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
    const nativeUrl = `${wsProtocol}//${url.host}${url.pathname}${url.search}${url.hash}`;
    let sameOrigin = false;
    if (locHost) {
      if (locProtocol === "https:") sameOrigin = wsProtocol === "wss:" && url.host === locHost;
      else if (locProtocol === "http:") sameOrigin = wsProtocol === "ws:" && url.host === locHost;
      else sameOrigin = url.host === locHost;
    }
    const path = `${url.pathname || "/"}${url.search}${url.hash}`;
    return {
      transportPath: sameOrigin && isClientTransportEligiblePath(path) ? path : null,
      nativeUrl,
    };
  }
  const normalizedPath = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
  const nativeUrl =
    locHost && (locProtocol === "http:" || locProtocol === "https:")
      ? `${locProtocol === "https:" ? "wss:" : "ws:"}//${locHost}${normalizedPath}`
      : normalizedPath;
  return {
    transportPath: isClientTransportEligiblePath(normalizedPath) ? normalizedPath : null,
    nativeUrl,
  };
}

function createNativeWebSocket(url: string, protocols?: string | string[]): WebSocket {
  return protocols !== undefined ? new WebSocket(url, protocols) : new WebSocket(url);
}

function dataToArrayBuffer(data: unknown): ArrayBuffer | null {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return view.slice().buffer;
  }
  if (Object.prototype.toString.call(data) === "[object ArrayBuffer]") {
    try { return (data as ArrayBuffer).slice(0); } catch { return null; }
  }
  return null;
}

function normalizeMessageData(data: unknown, binaryType: string): unknown {
  if (typeof data === "string") return data;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data;
  const buffer = dataToArrayBuffer(data);
  if (!buffer) return data;
  return binaryType === "blob" && typeof Blob !== "undefined" ? new Blob([buffer]) : buffer;
}

class HostWebSocketFacade {
  readonly url: string;
  readonly CONNECTING = WS_CONNECTING;
  readonly OPEN = WS_OPEN;
  readonly CLOSING = WS_CLOSING;
  readonly CLOSED = WS_CLOSED;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly transportPath: string;
  private readonly nativeUrl: string;
  private readonly manager: TransportManager;
  private readonly protocols: string | string[] | undefined;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  private transportSocket: WsLike | null = null;
  private nativeSocket: WebSocket | null = null;
  private binaryTypeValue = "arraybuffer";
  private internalReadyState: number = WS_CONNECTING;
  private openDispatched = false;
  private closeDispatched = false;
  private closeRequested = false;
  private closeCode: number | undefined;
  private closeReason: string | undefined;
  private fallbackAttempted = false;

  constructor(
    target: WsTarget & { transportPath: string },
    manager: TransportManager,
    protocols?: string | string[],
  ) {
    this.transportPath = target.transportPath;
    this.nativeUrl = target.nativeUrl;
    this.url = target.nativeUrl;
    this.manager = manager;
    this.protocols = protocols;
    this.begin();
  }

  get readyState(): number {
    if (this.nativeSocket) return this.nativeSocket.readyState;
    if (this.transportSocket && typeof this.transportSocket.readyState === "number") {
      return this.transportSocket.readyState;
    }
    return this.internalReadyState;
  }

  get binaryType(): string {
    return this.nativeSocket ? this.nativeSocket.binaryType : this.binaryTypeValue;
  }

  set binaryType(value: string) {
    this.binaryTypeValue = value;
    try { if (this.nativeSocket) this.nativeSocket.binaryType = value as BinaryType; } catch { /* ignore */ }
    try { if (this.transportSocket) this.transportSocket.binaryType = value; } catch { /* ignore */ }
  }

  get bufferedAmount(): number { return this.nativeSocket ? this.nativeSocket.bufferedAmount : 0; }
  get protocol(): string { return ""; }
  get extensions(): string { return ""; }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.nativeSocket) {
      this.nativeSocket.send(data as string);
      return;
    }
    const socket = this.transportSocket;
    if (!socket || this.readyState !== WS_OPEN) throw new Error("WebSocket is not open");
    if (typeof data === "string") { socket.send(data); return; }
    if (ArrayBuffer.isView(data)) {
      socket.send(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return;
    }
    const buffer = dataToArrayBuffer(data);
    if (!buffer) throw new Error("Unsupported WebSocket payload");
    socket.send(buffer);
  }

  close(code?: number, reason?: string): void {
    this.closeRequested = true;
    this.closeCode = code;
    this.closeReason = reason;
    if (this.nativeSocket) {
      try { this.nativeSocket.close(code, reason); } catch { /* ignore */ }
      return;
    }
    if (this.transportSocket) {
      this.internalReadyState = WS_CLOSING;
      try { this.transportSocket.close(code, reason); } catch { /* ignore */ }
      return;
    }
    if (this.internalReadyState !== WS_CLOSED && this.internalReadyState !== WS_CLOSING) {
      this.internalReadyState = WS_CLOSING;
    }
  }

  addEventListener(type: string, listener: ((event: unknown) => void) | null, options?: { once?: boolean }): void {
    if (!listener) return;
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    if (options?.once) {
      const onceListener = (event: unknown): void => { set?.delete(onceListener); listener(event); };
      set.add(onceListener);
      return;
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: ((event: unknown) => void) | null): void {
    if (listener) this.listeners.get(type)?.delete(listener);
  }

  private begin(): void {
    void (async () => {
      try {
        if (this.manager.state !== "connected") {
          // connect() 内部对进行中的连接去重；closed/failed 状态会重新发起连接
          await this.manager.connect();
        }
        if (this.closeRequested) { this.finishSyntheticClose(); return; }
        const cookie = await ensureTransportSessionCookie();
        const socket = await this.manager.openWs({
          path: this.transportPath,
          ...(cookie ? { headers: { cookie } } : {}),
          ...(this.protocols !== undefined ? { protocols: this.protocols } : {}),
        });
        if (this.closeRequested) {
          try { socket.close(this.closeCode, this.closeReason); } catch { /* ignore */ }
          this.finishSyntheticClose();
          return;
        }
        this.attachTransport(socket);
      } catch (error) {
        debugWarn("[transport] websocket open failed; falling back to native", error);
        if (this.closeRequested) { this.finishSyntheticClose(); return; }
        this.fallbackToNative();
      }
    })();
  }

  private attachTransport(socket: WsLike): void {
    this.transportSocket = socket;
    try { socket.binaryType = this.binaryTypeValue; } catch { /* ignore */ }
    socket.onopen = () => this.handleOpen();
    socket.onmessage = (event: WsMessageEventLike) => this.handleMessage(event);
    socket.onerror = (event: WsErrorEventLike) => this.handleError(event);
    socket.onclose = (event: WsCloseEventLike) => this.handleClose(event);
    if (!this.openDispatched && (socket.readyState === undefined || socket.readyState === WS_OPEN)) {
      this.handleOpen();
    }
  }

  private fallbackToNative(): void {
    if (this.fallbackAttempted) {
      this.handleError({ type: "error", message: "WebSocket fallback already attempted" });
      this.finishSyntheticClose();
      return;
    }
    this.fallbackAttempted = true;
    if (this.closeRequested) { this.finishSyntheticClose(); return; }
    let socket: WebSocket;
    try {
      socket = createNativeWebSocket(this.nativeUrl, this.protocols);
    } catch (error) {
      this.handleError({ type: "error", error });
      this.finishSyntheticClose();
      return;
    }
    this.nativeSocket = socket;
    try { socket.binaryType = this.binaryTypeValue as BinaryType; } catch { /* ignore */ }
    socket.onopen = (event) => this.handleOpen(event);
    socket.onmessage = (event) => this.handleMessage(event);
    socket.onerror = (event) => this.handleError(event);
    socket.onclose = (event) => this.handleClose(event);
    if (!this.openDispatched && socket.readyState === WS_OPEN) this.handleOpen();
  }

  private handleOpen(event?: unknown): void {
    if (this.closeRequested) return;
    this.internalReadyState = WS_OPEN;
    if (this.openDispatched) return;
    this.openDispatched = true;
    this.dispatch("open", event ?? ({ type: "open" } as unknown as Event));
  }

  private handleMessage(event: { data?: unknown } | WsMessageEventLike): void {
    const data = normalizeMessageData((event as { data?: unknown }).data, this.binaryTypeValue);
    this.dispatch("message", {
      type: "message", data, target: this, currentTarget: this,
    } as unknown as MessageEvent);
  }

  private handleError(event: unknown): void {
    const errorEvent = event && typeof event === "object"
      ? (event as unknown as Event)
      : ({ type: "error" } as unknown as Event);
    this.dispatch("error", errorEvent);
  }

  private handleClose(event: unknown): void {
    if (this.closeDispatched) return;
    this.closeDispatched = true;
    this.internalReadyState = WS_CLOSED;
    const raw = event as Partial<WsCloseEventLike> | null | undefined;
    this.dispatch("close", {
      type: "close",
      code: typeof raw?.code === "number" ? raw.code : 1000,
      reason: typeof raw?.reason === "string" ? raw.reason : "",
      wasClean: typeof raw?.wasClean === "boolean" ? raw.wasClean : false,
      target: this,
      currentTarget: this,
    } as unknown as CloseEvent);
  }

  private finishSyntheticClose(): void {
    this.internalReadyState = WS_CLOSED;
    if (this.closeDispatched) return;
    this.closeDispatched = true;
    this.dispatch("close", {
      type: "close",
      code: this.closeCode ?? 1000,
      reason: this.closeReason ?? "",
      wasClean: false,
      target: this,
      currentTarget: this,
    } as unknown as CloseEvent);
  }

  private dispatch(type: string, event: Event | unknown): void {
    try {
      if (type === "open") this.onopen?.(event as Event);
      else if (type === "message") this.onmessage?.(event as MessageEvent);
      else if (type === "close") this.onclose?.(event as CloseEvent);
      else if (type === "error") this.onerror?.(event as Event);
    } catch { /* ignore */ }
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of Array.from(set)) {
      try { listener(event); } catch { /* ignore */ }
    }
  }
}

/**
 * Open a Host WebSocket through the active client transport when enabled and
 * `pathOrUrl` is host-eligible; otherwise return a native `WebSocket` exactly
 * as before. If the transport fails before the channel opens, falls back to a
 * single native WebSocket connection. The returned object is WebSocket-shaped
 * for the subset used by client features.
 */
export function openHostWebSocket(pathOrUrl: string, protocols?: string | string[]): WebSocket {
  const target = resolveWsTarget(pathOrUrl);
  const manager = activeManager;
  if (!manager || !target.transportPath) {
    return createNativeWebSocket(target.nativeUrl, protocols);
  }
  const facade = new HostWebSocketFacade(
    { transportPath: target.transportPath, nativeUrl: target.nativeUrl },
    manager,
    protocols,
  );
  return facade as unknown as WebSocket;
}

const UNSUPPORTED_HOST_FETCH_BODY = Symbol("unsupported-host-fetch-body");

function toHostFetchBody(body: RequestInit["body"]): ClientTransportBody | undefined | typeof UNSUPPORTED_HOST_FETCH_BODY {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return body;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    return body as ReadableStream<Uint8Array>;
  }
  return UNSUPPORTED_HOST_FETCH_BODY;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => { record[key] = value; });
  return record;
}

function isSafeHostFetchFallback(error: unknown, method: string): boolean {
  if (method === "GET" || method === "HEAD") return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code === "not-connected" || code === "no-adapter" || code === "unsupported";
}

/** Raw Host API fetch preferring the active TransportManager when eligible; falls back to native fetch. */
export async function hostFetch(path: string, init?: RequestInit): Promise<Response> {
  const nativeFetch = (): Promise<Response> => fetch(path, { credentials: "same-origin", ...init });
  const manager = activeManager;
  const method = (init?.method ?? "GET").toUpperCase();
  // 非幂等方法只有确认“没发出过”时才允许回退原生 fetch；连接等待超时属于未发出
  // （waitForConnection 返回 false 后 request 抛 not-connected），因此也允许回退。
  if (!manager || !isClientTransportEligiblePath(path)) return nativeFetch();
  const body = toHostFetchBody(init?.body);
  if (body === UNSUPPORTED_HOST_FETCH_BODY) return nativeFetch();
  const headers = new Headers(init?.headers);
  // 手机网络下行有限：声明 gzip，让 Host 端把大快照/列表压缩后再经中继下发（toResponse 负责解压）。
  // DecompressionStream 不可用时保持不压缩，避免拿到无法解析的响应。
  if (!headers.has("accept-encoding") && typeof DecompressionStream !== "undefined") {
    headers.set("accept-encoding", "gzip");
  }
  try {
    const ready = await waitForConnection(manager, CONNECT_WAIT_TIMEOUT_MS);
    if (!ready) {
      debugWarn("[transport] hostFetch: transport not ready, fallback native", path);
      return nativeFetch();
    }
    const cookie = await ensureTransportSessionCookie();
    if (cookie && !headers.has("cookie")) headers.set("cookie", cookie);
    const response = await manager.request({
      method,
      path,
      headers: headersToRecord(headers),
      ...(body !== undefined ? { body } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    return toResponse(response);
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    if (isSafeHostFetchFallback(error, method)) return nativeFetch();
    throw error;
  }
}
