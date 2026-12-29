/**
 * Main-process controller for the hidden WebRTC peer renderer window.
 *
 * The window is created lazily on the first peer request (and only when the
 * embedded host feature flag asks for a P2P peer), sandboxed with a minimal
 * preload, and destroyed together with all peers on shutdown. All peer
 * control requests are correlated with renderer responses; renderer events
 * (ICE candidates, DataChannel open/data/close, connection state) are
 * forwarded to the embedded-host utilityProcess.
 */
import { randomUUID } from "node:crypto";
import { BrowserWindow, ipcMain } from "electron";
import type { IpcMainEvent } from "electron";
import {
  coerceP2pBytes,
  normalizeP2pIceServers,
  type P2pMainEvent,
  type P2pPeerCreateResult,
} from "./p2p-rpc.ts";

export interface WebRtcPeerControllerOptions {
  preloadPath: string;
  pagePath: string;
  onEvent: (event: P2pMainEvent) => void;
  logger?: (event: Record<string, unknown>) => void;
  /** Request timeout for renderer RPCs (ms). */
  requestTimeoutMs?: number;
  /** Timeout for the hidden page to signal readiness (ms). */
  readyTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PeerRecord {
  peerId: string;
  sessionId: string;
}

interface RendererRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export class WebRtcPeerController {
  private readonly preloadPath: string;
  private readonly pagePath: string;
  private readonly onEvent: (event: P2pMainEvent) => void;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly requestTimeoutMs: number;
  private readonly readyTimeoutMs: number;

  private window: BrowserWindow | null = null;
  private readyPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readySettled = false;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;

  private sequence = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly peers = new Map<string, PeerRecord>();
  private disposed = false;

  constructor(options: WebRtcPeerControllerOptions) {
    this.preloadPath = options.preloadPath;
    this.pagePath = options.pagePath;
    this.onEvent = options.onEvent;
    this.logger = options.logger;
    const timeout = options.requestTimeoutMs ?? 15_000;
    this.requestTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : 15_000;
    const readyTimeout = options.readyTimeoutMs ?? 10_000;
    this.readyTimeoutMs = Number.isFinite(readyTimeout) && readyTimeout > 0 ? Math.floor(readyTimeout) : 10_000;

    ipcMain.on("hl:webrtc-peer:ready", this.handleReady);
    ipcMain.on("hl:webrtc-peer:response", this.handleResponse);
    ipcMain.on("hl:webrtc-peer:event", this.handleRendererEvent);
  }

  // ---- public peer RPC methods (called from embedded-client) ----

  async createPeer(input: unknown): Promise<P2pPeerCreateResult> {
    if (this.disposed) throw new Error("WebRTC peer controller is disposed");
    const params = asRecord(input);
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (!sessionId) throw new Error("p2p.peerCreate requires a sessionId");
    const iceServers = normalizeP2pIceServers(params.iceServers);
    const config = params.config && typeof params.config === "object" && !Array.isArray(params.config)
      ? (params.config as Record<string, unknown>)
      : undefined;

    await this.ensureWindowReady();
    if (this.disposed) throw new Error("WebRTC peer controller is disposed");

    const peerId = `p2p-${randomUUID()}`;
    this.peers.set(peerId, { peerId, sessionId });
    try {
      const request: Record<string, unknown> = { peerId, iceServers };
      if (config) request.config = config;
      await this.requestRenderer("createPeer", request);
    } catch (error) {
      this.peers.delete(peerId);
      this.sendCommand("closePeer", { peerId });
      throw new Error(
        "failed to create WebRTC peer: " + errorText(error),
        error instanceof Error ? { cause: error } : undefined,
      );
    }
    if (this.disposed) {
      this.peers.delete(peerId);
      throw new Error("WebRTC peer controller is disposed");
    }
    return { peerId };
  }

  async setRemote(input: unknown): Promise<void> {
    const params = asRecord(input);
    const peerId = this.requirePeer(params.peerId);
    const kind = params.kind;
    if (kind !== "offer" && kind !== "answer") {
      throw new Error("p2p.peerSetRemote requires kind offer|answer");
    }
    const sdp = typeof params.sdp === "string" ? params.sdp : "";
    if (!sdp) throw new Error("p2p.peerSetRemote requires a non-empty sdp");
    this.requireActivePeer(peerId);
    await this.requestRenderer("setRemote", { peerId, kind, sdp });
  }

  async createAnswer(input: unknown): Promise<string> {
    const params = asRecord(input);
    const peerId = this.requirePeer(params.peerId);
    this.requireActivePeer(peerId);
    const answer = await this.requestRenderer("createAnswer", { peerId });
    if (typeof answer !== "string" || answer.length === 0) {
      throw new Error("WebRTC peer renderer returned no SDP answer");
    }
    return answer;
  }

  async addIce(input: unknown): Promise<void> {
    const params = asRecord(input);
    const peerId = this.requirePeer(params.peerId);
    const candidate = params.candidate;
    if (candidate === undefined || candidate === null) return;
    if (typeof candidate === "string" && candidate.length === 0) return;
    this.requireActivePeer(peerId);
    await this.requestRenderer("addIce", { peerId, candidate });
  }

  async closePeer(input: unknown): Promise<void> {
    const params = asRecord(input);
    const peerId = typeof params.peerId === "string" ? params.peerId : "";
    if (!peerId) return;
    const existed = this.peers.delete(peerId);
    if (!existed) return;
    const win = this.window;
    if (!win || win.isDestroyed() || !this.readyPromise) return;
    await this.requestRenderer("closePeer", { peerId }).catch(() => undefined);
  }

  /** One-way DataChannel send (called from utilityProcess notification). */
  sendData(peerIdRaw: unknown, data: unknown): void {
    const peerId = typeof peerIdRaw === "string" ? peerIdRaw : "";
    if (!peerId || this.disposed) return;
    if (!this.peers.has(peerId)) {
      this.emit({ kind: "error", peerId, message: "unknown WebRTC peer for send" });
      return;
    }
    const bytes = coerceP2pBytes(data);
    if (!bytes) {
      this.emit({ kind: "error", peerId, message: "invalid binary frame for WebRTC peer send" });
      return;
    }
    const win = this.window;
    if (!win || win.isDestroyed()) {
      this.emit({ kind: "error", peerId, message: "WebRTC peer window is not available" });
      return;
    }
    try {
      win.webContents.send("hl:webrtc-peer:command", {
        method: "sendData",
        params: { peerId, data: bytes },
      });
    } catch (error) {
      this.emit({ kind: "error", peerId, message: errorText(error) });
    }
  }

  /** One-way DataChannel close command. */
  closeDataChannel(peerIdRaw: unknown, codeRaw?: unknown, reasonRaw?: unknown): void {
    const peerId = typeof peerIdRaw === "string" ? peerIdRaw : "";
    if (!peerId || this.disposed || !this.peers.has(peerId)) return;
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const code = typeof codeRaw === "number" && Number.isFinite(codeRaw) ? codeRaw : 1000;
    const reason = typeof reasonRaw === "string" ? reasonRaw : "";
    try {
      win.webContents.send("hl:webrtc-peer:command", {
        method: "closeChannel",
        params: { peerId, code, reason },
      });
    } catch {
      // peer/window likely closing already
    }
  }

  /** Destroy hidden window, reject pending calls and remove IPC listeners. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ipcMain.removeListener("hl:webrtc-peer:ready", this.handleReady);
    ipcMain.removeListener("hl:webrtc-peer:response", this.handleResponse);
    ipcMain.removeListener("hl:webrtc-peer:event", this.handleRendererEvent);
    this.clearReadyTimer();
    const error = new Error("WebRTC peer controller disposed");
    this.rejectReady(error);
    this.readyPromise = null;
    this.readySettled = false;
    this.rejectAllPending(error);
    this.peers.clear();
    const win = this.window;
    this.window = null;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // ignore destroy failures during shutdown
      }
    }
  }

  // ---- hidden window lifecycle ----

  private ensureWindowReady(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("WebRTC peer controller is disposed"));
    const existing = this.window;
    if (existing && !existing.isDestroyed() && this.readyPromise) return this.readyPromise;

    let win: BrowserWindow;
    try {
      win = new BrowserWindow({
        width: 1,
        height: 1,
        show: false,
        frame: false,
        skipTaskbar: true,
        title: "HL WebRTC Peer",
        webPreferences: {
          preload: this.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          spellcheck: false,
        },
      });
    } catch (error) {
      return Promise.reject(new Error("failed to create WebRTC peer window: " + errorText(error)));
    }
    this.window = win;
    this.readySettled = false;
    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.readyPromise = readyPromise;

    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (!this.readySettled && this.window === win) {
        this.handleWindowGone(win, "WebRTC peer page ready timeout");
      }
    }, this.readyTimeoutMs);
    this.readyTimer.unref?.();

    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.on("render-process-gone", (_event, details) => {
      this.handleWindowGone(win, "WebRTC peer renderer gone: " + details.reason);
    });
    win.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame) return;
      this.handleWindowGone(win, `WebRTC peer page load failed (${code}): ${description}`);
    });
    win.on("closed", () => {
      this.handleWindowGone(win, "WebRTC peer window closed");
    });
    void win.loadFile(this.pagePath).catch((error: unknown) => {
      this.handleWindowGone(win, "WebRTC peer page load failed: " + errorText(error));
    });
    return readyPromise;
  }

  private resolveReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.clearReadyTimer();
    const resolve = this.readyResolve;
    this.readyResolve = null;
    this.readyReject = null;
    try {
      resolve?.();
    } catch {
      // ignore
    }
  }

  private rejectReady(error: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.clearReadyTimer();
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    try {
      reject?.(error);
    } catch {
      // ignore
    }
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private handleWindowGone(win: BrowserWindow, reason: string): void {
    if (this.window !== win) return;
    this.window = null;
    this.readyPromise = null;
    const error = new Error(reason);
    this.rejectReady(error);
    this.readySettled = false;
    this.rejectAllPending(error);
    const peerIds = Array.from(this.peers.keys());
    this.peers.clear();
    if (!this.disposed) {
      this.logger?.({ event: "desktop.p2p.window.closed", reason, peers: peerIds.length });
      for (const peerId of peerIds) {
        this.emit({ kind: "state", peerId, state: "closed" });
      }
    }
    if (!win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // ignore
      }
    }
  }

  private rejectAllPending(error: Error): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      try {
        waiter.reject(error);
      } catch {
        // ignore
      }
    }
  }

  // ---- renderer requests ----

  private async requestRenderer(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.ensureWindowReady();
    const win = this.window;
    if (!win || win.isDestroyed()) throw new Error("WebRTC peer window is not available");
    if (!this.readyPromise) throw new Error("WebRTC peer page is not ready");
    const id = `wr-${(this.sequence += 1)}`;
    const message: RendererRequest = { id, method, params };
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`WebRTC peer request timed out: ${method}`));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        win.webContents.send("hl:webrtc-peer:request", message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private sendCommand(method: string, params: Record<string, unknown>): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send("hl:webrtc-peer:command", { method, params });
    } catch {
      // ignore
    }
  }

  private isPeerWindowSender(event: IpcMainEvent): boolean {
    const win = this.window;
    return Boolean(win && !win.isDestroyed() && event.sender.id === win.webContents.id);
  }

  private handleReady = (event: IpcMainEvent): void => {
    if (!this.isPeerWindowSender(event)) return;
    this.resolveReady();
  };

  private handleResponse = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isPeerWindowSender(event)) return;
    const record = asRecord(raw);
    const id = typeof record.id === "string" ? record.id : "";
    if (!id) return;
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    clearTimeout(waiter.timer);
    if (record.ok === true) {
      waiter.resolve(record.value);
    } else {
      const message =
        typeof record.error === "string" && record.error.length > 0
          ? record.error
          : "WebRTC peer request failed";
      waiter.reject(new Error(message));
    }
  };

  private handleRendererEvent = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isPeerWindowSender(event)) return;
    const record = asRecord(raw);
    const peerId = typeof record.peerId === "string" ? record.peerId : "";
    if (!peerId || !this.peers.has(peerId)) return;
    const type = typeof record.type === "string" ? record.type : "";
    let forwarded: P2pMainEvent | null = null;
    switch (type) {
      case "icecandidate": {
        const candidate = record.candidate;
        if (candidate === undefined || candidate === null) return;
        forwarded = { kind: "ice", peerId, candidate };
        break;
      }
      case "datachannel":
        forwarded = { kind: "datachannel", peerId };
        break;
      case "data": {
        const bytes = coerceP2pBytes(record.data);
        if (!bytes) return;
        forwarded = { kind: "data", peerId, data: bytes };
        break;
      }
      case "channelClose": {
        const code =
          typeof record.code === "number" && Number.isFinite(record.code) ? record.code : 1000;
        const reason = typeof record.reason === "string" ? record.reason : "";
        const wasClean = typeof record.wasClean === "boolean" ? record.wasClean : true;
        forwarded = { kind: "channelClose", peerId, code, reason, wasClean };
        break;
      }
      case "channelError": {
        const message =
          typeof record.message === "string" && record.message.length > 0
            ? record.message
            : "RTCDataChannel error";
        forwarded = { kind: "channelError", peerId, message };
        break;
      }
      case "state": {
        const state = typeof record.state === "string" ? record.state : "";
        if (!state) return;
        forwarded = { kind: "state", peerId, state };
        break;
      }
      case "error": {
        const message =
          typeof record.message === "string" && record.message.length > 0
            ? record.message
            : "WebRTC peer error";
        forwarded = { kind: "error", peerId, message };
        break;
      }
      default:
        return;
    }
    if (forwarded) this.emit(forwarded);
  };

  private emit(event: P2pMainEvent): void {
    if (this.disposed) return;
    try {
      this.onEvent(event);
    } catch (error) {
      this.logger?.({ event: "desktop.p2p.emit.error", error: errorText(error) });
    }
  }

  private requirePeer(value: unknown): string {
    const peerId = typeof value === "string" ? value : "";
    if (!peerId) throw new Error("p2p peer request requires peerId");
    if (!this.peers.has(peerId)) throw new Error("unknown WebRTC peer: " + peerId);
    return peerId;
  }

  private requireActivePeer(peerId: string): void {
    if (this.disposed) throw new Error("WebRTC peer controller is disposed");
    if (!this.peers.has(peerId)) throw new Error("unknown WebRTC peer: " + peerId);
  }
}
