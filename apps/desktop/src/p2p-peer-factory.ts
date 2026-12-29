/**
 * UtilityProcess-side HostPeerFactory backed by the Electron main process
 * hidden WebRTC peer window.
 *
 * Control calls are request/response (`callMain`), while host→client frames
 * and channel closes use one-way notifications (`notifyMain`) to avoid a
 * round-trip per DataChannel message. Main→Host events arrive via
 * `handleMainEvent`.
 */
import {
  createByteChannelCarrier,
  type HostPeerByteChannel,
  type HostPeerCreateOptions,
  type HostPeerFactory,
  type HostPeerHandle,
  type HostPeerIceServer,
  type HostPeerLogger,
} from "../../../packages/host/src/transport/p2p-peer.ts";
import type { TransportCarrier, TransportCarrierCloseInfo } from "../../../packages/host/src/transport/carrier.ts";
import {
  coerceP2pBytes,
  type P2pMainEvent,
  type P2pPeerCreateResult,
} from "./p2p-rpc.ts";

export interface P2pRpcBridge {
  callMain<T>(method: string, ...args: unknown[]): Promise<T>;
  notifyMain(method: string, ...args: unknown[]): void;
}

interface ByteChannelHooks {
  sendBytes(peerId: string, bytes: Uint8Array): void;
  closeChannel(peerId: string, code: number, reason: string): void;
}

class RpcPeerByteChannel implements HostPeerByteChannel {
  private readonly peerId: string;
  private readonly hooks: ByteChannelHooks;
  private open = true;
  private closed = false;
  private closeInfo: TransportCarrierCloseInfo | null = null;
  private disposed = false;
  private readonly messageListeners = new Set<(frame: Uint8Array) => void>();
  private readonly closeListeners = new Set<(info: TransportCarrierCloseInfo) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private pendingMessages: Uint8Array[] = [];

  constructor(peerId: string, hooks: ByteChannelHooks) {
    this.peerId = peerId;
    this.hooks = hooks;
  }

  get isOpen(): boolean {
    return this.open && !this.closed && !this.disposed;
  }

  send(frame: Uint8Array): void {
    if (!this.isOpen) throw new Error("RTCDataChannel is not open");
    const copy = new Uint8Array(frame.byteLength);
    copy.set(frame);
    this.hooks.sendBytes(this.peerId, copy);
  }

  onMessage(listener: (frame: Uint8Array) => void): () => void {
    if (this.disposed) return () => {};
    this.messageListeners.add(listener);
    if (this.pendingMessages.length > 0) {
      const queued = this.pendingMessages;
      this.pendingMessages = [];
      for (const bytes of queued) {
        try {
          listener(bytes);
        } catch (error) {
          this.emitError(toError(error));
        }
      }
    }
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onClose(listener: (info: TransportCarrierCloseInfo) => void): () => void {
    if (this.closeInfo) {
      const info = this.closeInfo;
      queueMicrotask(() => {
        if (this.closeListeners.has(listener)) listener(info);
      });
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.open = false;
    try {
      this.hooks.closeChannel(this.peerId, code, reason);
    } catch {
      // ignore notification failures; main closes the peer/connection anyway
    }
    this.emitClose({ code, reason, wasClean: true });
    this.disposed = true;
    this.messageListeners.clear();
    this.errorListeners.clear();
  }

  deliverData(value: unknown): void {
    if (this.closed || this.disposed) return;
    const bytes = coerceP2pBytes(value);
    if (!bytes) return;
    if (this.messageListeners.size === 0) {
      this.pendingMessages.push(bytes);
      return;
    }
    for (const listener of Array.from(this.messageListeners)) {
      try {
        listener(bytes);
      } catch (error) {
        this.emitError(toError(error));
      }
    }
  }

  deliverRemoteClose(info: TransportCarrierCloseInfo): void {
    if (this.closed) return;
    this.open = false;
    this.pendingMessages = [];
    this.emitClose(info);
  }

  deliverRemoteError(message: string): void {
    if (this.closed || this.disposed) return;
    this.emitError(new Error(message));
  }

  private emitError(error: Error): void {
    for (const listener of Array.from(this.errorListeners)) {
      try {
        listener(error);
      } catch {
        // ignore listener failures
      }
    }
  }

  private emitClose(info: TransportCarrierCloseInfo): void {
    if (this.closeInfo) return;
    this.closed = true;
    this.open = false;
    this.closeInfo = info;
    this.pendingMessages = [];
    const listeners = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener(info);
      } catch (error) {
        this.emitError(toError(error));
      }
    }
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

class RpcPeerHandle implements HostPeerHandle {
  private readonly peerId: string;
  private readonly bridge: P2pRpcBridge;
  private readonly logger?: HostPeerLogger;
  private readonly onClosed: () => void;
  private closed = false;
  private lastState = "";
  private channel: RpcPeerByteChannel | null = null;
  private carrier: TransportCarrier | null = null;
  private pendingCarrier: TransportCarrier | null = null;
  private pendingChannelData: Uint8Array[] = [];
  private pendingChannelClose: TransportCarrierCloseInfo | null = null;
  private readonly iceListeners = new Set<(candidate: unknown) => void>();
  private readonly dataChannelListeners = new Set<(carrier: TransportCarrier) => void>();
  private readonly stateListeners = new Set<(state: string) => void>();

  constructor(
    peerId: string,
    bridge: P2pRpcBridge,
    onClosed: () => void,
    logger?: HostPeerLogger,
  ) {
    this.peerId = peerId;
    this.bridge = bridge;
    this.onClosed = onClosed;
    this.logger = logger;
  }

  dispatchEvent(event: P2pMainEvent): void {
    if (this.closed) return;
    switch (event.kind) {
      case "ice": {
        if (event.candidate === undefined || event.candidate === null) return;
        for (const listener of Array.from(this.iceListeners)) {
          try {
            listener(event.candidate);
          } catch {
            // ignore
          }
        }
        return;
      }
      case "datachannel": {
        if (!this.channel) {
          this.channel = new RpcPeerByteChannel(this.peerId, {
            sendBytes: (peerId, bytes) => {
              if (this.closed) throw new Error("peer is closed");
              this.bridge.notifyMain("p2p.peerSendData", { peerId, data: bytes });
            },
            closeChannel: (peerId, code, reason) => {
              this.bridge.notifyMain("p2p.peerCloseChannel", { peerId, code, reason });
            },
          });
          const queued = this.pendingChannelData.splice(0);
          for (const bytes of queued) this.channel.deliverData(bytes);
          const closeInfo = this.pendingChannelClose;
          this.pendingChannelClose = null;
          if (closeInfo) this.channel.deliverRemoteClose(closeInfo);
          this.carrier = createByteChannelCarrier(this.channel);
        }
        const carrier = this.carrier;
        if (!carrier) return;
        if (this.dataChannelListeners.size === 0) {
          this.pendingCarrier = carrier;
          return;
        }
        for (const listener of Array.from(this.dataChannelListeners)) {
          try {
            listener(carrier);
          } catch {
            // ignore
          }
        }
        return;
      }
      case "data": {
        const bytes = coerceP2pBytes(event.data);
        if (!bytes) return;
        if (this.channel) this.channel.deliverData(bytes);
        else this.pendingChannelData.push(bytes);
        return;
      }
      case "channelClose": {
        const info: TransportCarrierCloseInfo = {
          code: typeof event.code === "number" ? event.code : 1000,
          reason: typeof event.reason === "string" ? event.reason : "",
          wasClean: Boolean(event.wasClean),
        };
        if (this.channel) this.channel.deliverRemoteClose(info);
        else this.pendingChannelClose = info;
        return;
      }
      case "channelError": {
        this.channel?.deliverRemoteError(event.message);
        return;
      }
      case "state": {
        this.emitState(event.state);
        return;
      }
      case "error": {
        this.logger?.({ event: "desktop.p2p.peer.error", peerId: this.peerId, error: event.message });
        this.channel?.deliverRemoteError(event.message);
        return;
      }
    }
  }

  async setRemoteDescription(kind: "offer" | "answer", sdp: string): Promise<void> {
    this.assertOpen();
    await this.bridge.callMain<void>("p2p.peerSetRemote", { peerId: this.peerId, kind, sdp });
  }

  async createAnswer(): Promise<string> {
    this.assertOpen();
    const answer = await this.bridge.callMain<unknown>("p2p.peerCreateAnswer", { peerId: this.peerId });
    if (typeof answer !== "string" || answer.length === 0) {
      throw new Error("RTC peer createAnswer returned no SDP");
    }
    return answer;
  }

  async addIceCandidate(candidate: unknown): Promise<void> {
    this.assertOpen();
    if (candidate === undefined || candidate === null) return;
    if (typeof candidate === "string" && candidate.length === 0) return;
    await this.bridge.callMain<void>("p2p.peerAddIce", { peerId: this.peerId, candidate });
  }

  onIceCandidate(cb: (candidate: unknown) => void): () => void {
    this.iceListeners.add(cb);
    return () => {
      this.iceListeners.delete(cb);
    };
  }

  onDataChannel(cb: (carrier: TransportCarrier) => void): () => void {
    this.dataChannelListeners.add(cb);
    if (this.pendingCarrier) {
      const carrier = this.pendingCarrier;
      this.pendingCarrier = null;
      queueMicrotask(() => {
        if (this.dataChannelListeners.has(cb) && !this.closed) cb(carrier);
      });
    }
    return () => {
      this.dataChannelListeners.delete(cb);
    };
  }

  onStateChange(cb: (state: string) => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emitState("closed");
    this.iceListeners.clear();
    this.dataChannelListeners.clear();
    this.stateListeners.clear();
    this.pendingCarrier = null;
    this.pendingChannelData = [];
    this.pendingChannelClose = null;
    const channel = this.channel;
    this.channel = null;
    this.carrier = null;
    if (channel) {
      channel.deliverRemoteClose({ code: 1000, reason: "peer closed", wasClean: true });
    }
    this.onClosed();
    void this.bridge.callMain<void>("p2p.peerClose", { peerId: this.peerId }).catch(() => undefined);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("WebRTC peer is closed");
  }

  private emitState(state: string): void {
    if (typeof state !== "string" || state.length === 0) return;
    if (state === this.lastState) return;
    this.lastState = state;
    for (const listener of Array.from(this.stateListeners)) {
      try {
        listener(state);
      } catch {
        // ignore
      }
    }
  }
}

export interface P2pPeerFactoryController {
  factory: HostPeerFactory;
  handleMainEvent(event: P2pMainEvent): void;
}

export function createP2pPeerFactory(bridge: P2pRpcBridge): P2pPeerFactoryController {
  const handles = new Map<string, RpcPeerHandle>();
  const factory: HostPeerFactory = {
    async createPeer(options: HostPeerCreateOptions): Promise<HostPeerHandle> {
      const iceServers: HostPeerIceServer[] = (options.iceServers ?? []).map((server) => ({ ...server }));
      const result = await bridge.callMain<P2pPeerCreateResult>("p2p.peerCreate", {
        sessionId: options.sessionId,
        hostId: options.hostId,
        iceServers,
      });
      if (!result || typeof result.peerId !== "string" || result.peerId.length === 0) {
        throw new Error("desktop peer factory did not return a peerId");
      }
      if (handles.has(result.peerId)) {
        throw new Error("duplicate desktop peer id: " + result.peerId);
      }
      const peerId = result.peerId;
      const handle = new RpcPeerHandle(
        peerId,
        bridge,
        () => {
          if (handles.get(peerId) === handle) handles.delete(peerId);
        },
        options.logger,
      );
      handles.set(peerId, handle);
      return handle;
    },
  };

  const handleMainEvent = (event: P2pMainEvent): void => {
    if (!event || typeof event !== "object" || typeof event.peerId !== "string") return;
    const handle = handles.get(event.peerId);
    if (!handle) return;
    handle.dispatchEvent(event);
  };

  return { factory, handleMainEvent };
}
