/**
 * Gateway transport v2 relay hub.
 *
 * - Hosts connect to `/api/host/tunnel?transport=v2` (or with subprotocol
 *   `hl-transport-v2`) and get one server-side `TransportMux` per host.
 * - Clients connect to `/api/transport/relay?transport=v2` (2026 entry) and
 *   get a relay bridge that maps each client channel to a channel opened on
 *   the host's mux, translating channel ids and forwarding DATA / CREDIT /
 *   CLOSE / RESET / CANCEL between the two hops.
 * - Credit flow control is terminated per hop by each `TransportMux`
 *   (`autoCredit: true`), which returns CREDIT frames to the sender as DATA is
 *   consumed; this keeps both hops backpressured independently.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import {
  ChannelType,
  TRANSPORT_DEFAULT_MAX_CHANNELS,
  TransportMux,
  decodeFrame,
  encodeFrame,
  isChannelType,
} from "@hl/transport";
import type {
  ChannelMetadata,
  ChannelSnapshot,
  ChannelType as ChannelTypeName,
  TransportFrame,
} from "@hl/transport";

function envPositiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? "");
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Buffer.concat((data as unknown[]).map((item) => toBuffer(item)));
  }
  if (typeof data === "string") return Buffer.from(data, "utf8");
  return Buffer.alloc(0);
}

function rawHttpError(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

function sendWsFrame(ws: WebSocket, frame: TransportFrame): void {
  if (ws.readyState !== ws.OPEN) return;
  let encoded: Uint8Array;
  try {
    encoded = encodeFrame(frame);
  } catch {
    return;
  }
  try {
    ws.send(encoded, { binary: true }, (error) => {
      if (error) {
        // Socket is closing; close handlers perform cleanup.
      }
    });
  } catch {
    // ignore send failures on a closing socket
  }
}

export interface RelayBridgeMetrics {
  activeChannels: number;
  pendingChannels: number;
  totalChannels: number;
  rejectedChannels: number;
  /** Client → Host bytes accepted by the bridge. */
  bytesIn: number;
  /** Host → Client bytes accepted by the bridge. */
  bytesOut: number;
  bytesClientToHost: number;
  bytesHostToClient: number;
  closes: number;
  resets: number;
  cancels: number;
  errors: number;
}

export interface RelayBridgeOptions {
  /** Gateway-side mux facing the client (role "server"). */
  clientMux: TransportMux;
  /** Gateway-side mux facing the host (role "client"). */
  hostMux: TransportMux;
  hostId: string;
  userId?: string;
  clientConnectionId?: string;
  /** Maximum concurrent channels for this client connection. */
  maxChannels?: number;
  /** Optional per-host channel reservation hooks. */
  reserveChannel?: () => boolean;
  releaseChannel?: () => void;
  /** Mid-stream traffic limit check. */
  trafficExceeded?: () => boolean;
  logger?: (event: Record<string, unknown>) => void;
  onClosed?: (reason: string) => void;
}

/**
 * Frame-level channel bridge between one client mux and one host mux.
 * Exported separately so unit tests can exercise bridging with in-memory mux
 * pairs without opening real WebSockets.
 */
export class RelayBridge {
  readonly hostId: string;
  readonly userId?: string;
  readonly clientConnectionId?: string;

  private readonly clientMux: TransportMux;
  private readonly hostMux: TransportMux;
  private readonly maxChannels: number;
  private readonly reserveChannel?: () => boolean;
  private readonly releaseChannel?: () => void;
  private readonly trafficExceeded?: () => boolean;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly onClosed?: (reason: string) => void;

  private readonly clientToHost = new Map<number, number>();
  private readonly hostToClient = new Map<number, number>();
  private readonly pendingHostIds = new Set<number>();
  private readonly pendingClientIds = new Set<number>();
  private readonly listeners: Array<() => void> = [];

  private closedFlag = false;
  private totalChannels = 0;
  private rejectedChannels = 0;
  private bytesIn = 0;
  private bytesOut = 0;
  private closes = 0;
  private resets = 0;
  private cancels = 0;
  private errors = 0;

  constructor(options: RelayBridgeOptions) {
    this.clientMux = options.clientMux;
    this.hostMux = options.hostMux;
    this.hostId = options.hostId;
    this.userId = options.userId;
    this.clientConnectionId = options.clientConnectionId;
    this.maxChannels = Math.max(1, options.maxChannels ?? envPositiveNumber("HL_GATEWAY_TRANSPORT_MAX_CHANNELS_PER_CLIENT", 64));
    this.reserveChannel = options.reserveChannel;
    this.releaseChannel = options.releaseChannel;
    this.trafficExceeded = options.trafficExceeded;
    this.logger = options.logger;
    this.onClosed = options.onClosed;

    this.listeners.push(
      this.clientMux.on("open", (channel, metadata) => this.handleClientOpen(channel, metadata)),
      this.clientMux.on("openAck", (channel) => {
        this.pendingClientIds.delete(channel.id);
      }),
      this.clientMux.on("data", (channel, payload) => this.handleClientData(channel, payload)),
      this.clientMux.on("close", (channel) => this.handleClientClose(channel)),
      this.clientMux.on("reset", (channel, reason) => this.handleClientReset(channel, reason)),
      this.clientMux.on("cancel", (channel) => this.handleClientCancel(channel)),
      this.clientMux.on("error", (error) => {
        this.errors += 1;
        this.logger?.({ event: "gateway.transport.relay.mux_error", side: "client", hostId: this.hostId, code: error.code, error: error.message });
      }),
    );
    this.listeners.push(
      this.hostMux.on("open", (channel, metadata) => this.handleHostOpen(channel, metadata)),
      this.hostMux.on("openAck", (channel) => {
        this.pendingHostIds.delete(channel.id);
      }),
      this.hostMux.on("data", (channel, payload) => this.handleHostData(channel, payload)),
      this.hostMux.on("close", (channel) => this.handleHostClose(channel)),
      this.hostMux.on("reset", (channel, reason) => this.handleHostReset(channel, reason)),
      this.hostMux.on("cancel", (channel) => this.handleHostCancel(channel)),
      this.hostMux.on("error", (error) => {
        this.errors += 1;
        this.logger?.({ event: "gateway.transport.relay.mux_error", side: "host", hostId: this.hostId, code: error.code, error: error.message });
      }),
    );
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  metrics(): RelayBridgeMetrics {
    return {
      activeChannels: this.clientToHost.size,
      pendingChannels: this.pendingHostIds.size + this.pendingClientIds.size,
      totalChannels: this.totalChannels,
      rejectedChannels: this.rejectedChannels,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      bytesClientToHost: this.bytesIn,
      bytesHostToClient: this.bytesOut,
      closes: this.closes,
      resets: this.resets,
      cancels: this.cancels,
      errors: this.errors,
    };
  }

  /** Closes the bridge, resets all mapped channels and releases reservations. */
  close(reason = "closed"): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    for (const off of this.listeners.splice(0)) {
      try {
        off();
      } catch {
        // ignore listener detach failures
      }
    }
    for (const [clientId, hostId] of [...this.clientToHost.entries()]) {
      this.removeMapping(clientId, hostId);
      this.safeReset(this.hostMux, hostId, reason);
      this.safeReset(this.clientMux, clientId, reason);
    }
    this.hostToClient.clear();
    this.pendingHostIds.clear();
    this.pendingClientIds.clear();
    this.logger?.({
      event: "gateway.transport.relay.closed",
      hostId: this.hostId,
      ...(this.userId ? { userId: this.userId } : {}),
      ...(this.clientConnectionId ? { clientConnectionId: this.clientConnectionId } : {}),
      reason,
      metrics: this.metrics(),
    });
    try {
      this.onClosed?.(reason);
    } catch {
      // ignore callback failures during cleanup
    }
  }

  private tryReserve(): boolean {
    if (!this.reserveChannel) return true;
    try {
      return this.reserveChannel();
    } catch {
      return false;
    }
  }

  private releaseReservation(): void {
    if (!this.releaseChannel) return;
    try {
      this.releaseChannel();
    } catch {
      // ignore
    }
  }

  private handleClientOpen(channel: ChannelSnapshot, metadata: ChannelMetadata | undefined): void {
    if (this.closedFlag || channel.id === 0) return;
    if (this.clientToHost.size >= this.maxChannels || !this.tryReserve()) {
      this.rejectChannel(this.clientMux, channel.id, "channel limit exceeded");
      return;
    }
    let hostId: number;
    try {
      hostId = this.hostMux.openChannel(channel.type, metadata).id;
    } catch (error) {
      this.releaseReservation();
      this.errors += 1;
      this.logger?.({ event: "gateway.transport.relay.open_failed", side: "host", hostId: this.hostId, error: error instanceof Error ? error.message : String(error) });
      this.rejectChannel(this.clientMux, channel.id, "host channel unavailable");
      return;
    }
    this.clientToHost.set(channel.id, hostId);
    this.hostToClient.set(hostId, channel.id);
    this.totalChannels += 1;
    if (this.hostMux.getChannel(hostId)?.state === "opening") this.pendingHostIds.add(hostId);
    this.hostMux.flush();
  }

  private handleHostOpen(channel: ChannelSnapshot, metadata: ChannelMetadata | undefined): void {
    if (this.closedFlag || channel.id === 0) return;
    if (this.clientToHost.size >= this.maxChannels || !this.tryReserve()) {
      this.rejectChannel(this.hostMux, channel.id, "channel limit exceeded");
      return;
    }
    let clientId: number;
    try {
      clientId = this.clientMux.openChannel(channel.type, metadata).id;
    } catch (error) {
      this.releaseReservation();
      this.errors += 1;
      this.logger?.({ event: "gateway.transport.relay.open_failed", side: "client", hostId: this.hostId, error: error instanceof Error ? error.message : String(error) });
      this.rejectChannel(this.hostMux, channel.id, "client channel unavailable");
      return;
    }
    this.clientToHost.set(clientId, channel.id);
    this.hostToClient.set(channel.id, clientId);
    this.totalChannels += 1;
    if (this.clientMux.getChannel(clientId)?.state === "opening") this.pendingClientIds.add(clientId);
    this.clientMux.flush();
  }

  private rejectChannel(mux: TransportMux, channelId: number, reason: string): void {
    this.rejectedChannels += 1;
    this.logger?.({ event: "gateway.transport.relay.channel_rejected", hostId: this.hostId, channelId, reason });
    this.safeReset(mux, channelId, reason);
  }

  private handleClientData(channel: ChannelSnapshot, payload: Uint8Array): void {
    const hostId = this.clientToHost.get(channel.id);
    if (hostId === undefined || this.closedFlag) return;
    if (this.trafficExceeded?.()) {
      this.abortPair(channel.id, hostId, "traffic limit reached");
      return;
    }
    try {
      const accepted = this.hostMux.sendData(hostId, payload);
      this.bytesIn += accepted;
      this.hostMux.flush();
    } catch (error) {
      this.errors += 1;
      this.logger?.({ event: "gateway.transport.relay.data_failed", side: "host", hostId: this.hostId, error: error instanceof Error ? error.message : String(error) });
      this.abortPair(channel.id, hostId, "relay send failed");
    }
  }

  private handleHostData(channel: ChannelSnapshot, payload: Uint8Array): void {
    const clientId = this.hostToClient.get(channel.id);
    if (clientId === undefined || this.closedFlag) return;
    if (this.trafficExceeded?.()) {
      this.abortPair(clientId, channel.id, "traffic limit reached");
      return;
    }
    try {
      const accepted = this.clientMux.sendData(clientId, payload);
      this.bytesOut += accepted;
      this.clientMux.flush();
    } catch (error) {
      this.errors += 1;
      this.logger?.({ event: "gateway.transport.relay.data_failed", side: "client", hostId: this.hostId, error: error instanceof Error ? error.message : String(error) });
      this.abortPair(clientId, channel.id, "relay send failed");
    }
  }

  private handleClientClose(channel: ChannelSnapshot): void {
    const hostId = this.clientToHost.get(channel.id);
    if (hostId === undefined) return;
    this.removeMapping(channel.id, hostId);
    this.closes += 1;
    try {
      this.hostMux.closeChannel(hostId);
    } catch {
      // host channel already gone
    }
  }

  private handleHostClose(channel: ChannelSnapshot): void {
    const clientId = this.hostToClient.get(channel.id);
    if (clientId === undefined) return;
    this.removeMapping(clientId, channel.id);
    this.closes += 1;
    try {
      this.clientMux.closeChannel(clientId);
    } catch {
      // client channel already gone
    }
  }

  private handleClientReset(channel: ChannelSnapshot, reason: string | undefined): void {
    const hostId = this.clientToHost.get(channel.id);
    if (hostId === undefined) return;
    this.removeMapping(channel.id, hostId);
    this.resets += 1;
    this.safeReset(this.hostMux, hostId, reason ?? "reset");
  }

  private handleHostReset(channel: ChannelSnapshot, reason: string | undefined): void {
    const clientId = this.hostToClient.get(channel.id);
    if (clientId === undefined) return;
    this.removeMapping(clientId, channel.id);
    this.resets += 1;
    this.safeReset(this.clientMux, clientId, reason ?? "reset");
  }

  private handleClientCancel(channel: ChannelSnapshot): void {
    const hostId = this.clientToHost.get(channel.id);
    if (hostId === undefined) return;
    this.removeMapping(channel.id, hostId);
    this.cancels += 1;
    try {
      this.hostMux.cancelChannel(hostId);
    } catch {
      // already gone
    }
  }

  private handleHostCancel(channel: ChannelSnapshot): void {
    const clientId = this.hostToClient.get(channel.id);
    if (clientId === undefined) return;
    this.removeMapping(clientId, channel.id);
    this.cancels += 1;
    try {
      this.clientMux.cancelChannel(clientId);
    } catch {
      // already gone
    }
  }

  private abortPair(clientId: number, hostId: number, reason: string): void {
    if (!this.removeMapping(clientId, hostId)) return;
    this.resets += 1;
    this.safeReset(this.hostMux, hostId, reason);
    this.safeReset(this.clientMux, clientId, reason);
  }

  private removeMapping(clientId: number, hostId: number): boolean {
    if (this.clientToHost.get(clientId) !== hostId) return false;
    this.clientToHost.delete(clientId);
    this.hostToClient.delete(hostId);
    this.pendingHostIds.delete(hostId);
    this.pendingClientIds.delete(clientId);
    this.releaseReservation();
    return true;
  }

  private safeReset(mux: TransportMux, channelId: number, reason: string): void {
    try {
      mux.resetChannel(channelId, reason);
    } catch {
      // channel already closed/reset
    }
  }
}

export interface HostRelaySession {
  readonly hostId: string;
  readonly channelId: number;
  readonly type: ChannelTypeName;
  readonly closed: boolean;
  send(payload: Uint8Array | string): number;
  close(reason?: string): void;
  reset(reason?: string): void;
  onData(listener: (payload: Uint8Array) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
}

const textEncoder = new TextEncoder();

class LocalHostRelaySession implements HostRelaySession {
  readonly hostId: string;
  readonly channelId: number;
  readonly type: ChannelTypeName;
  private readonly mux: TransportMux;
  private readonly onFinished: () => void;
  private readonly offs: Array<() => void> = [];
  private readonly dataListeners = new Set<(payload: Uint8Array) => void>();
  private readonly closeListeners = new Set<(reason?: string) => void>();
  private closedFlag = false;
  private closeReason?: string;

  constructor(mux: TransportMux, hostId: string, channelId: number, type: ChannelTypeName, onFinished: () => void) {
    this.mux = mux;
    this.hostId = hostId;
    this.channelId = channelId;
    this.type = type;
    this.onFinished = onFinished;
    this.offs.push(
      mux.on("data", (channel, payload) => {
        if (channel.id !== this.channelId || this.closedFlag) return;
        for (const listener of [...this.dataListeners]) {
          try {
            listener(payload);
          } catch {
            // listener exceptions must not break the mux
          }
        }
      }),
      mux.on("close", (channel) => {
        if (channel.id === this.channelId) this.finish(undefined);
      }),
      mux.on("reset", (channel, reason) => {
        if (channel.id === this.channelId) this.finish(reason);
      }),
      mux.on("cancel", (channel) => {
        if (channel.id === this.channelId) this.finish("canceled");
      }),
    );
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  send(payload: Uint8Array | string): number {
    if (this.closedFlag) throw new Error("channel is closed");
    const bytes = typeof payload === "string" ? textEncoder.encode(payload) : payload;
    const accepted = this.mux.sendData(this.channelId, bytes);
    this.mux.flush();
    return accepted;
  }

  close(reason?: string): void {
    if (this.closedFlag) return;
    try {
      this.mux.closeChannel(this.channelId, reason);
    } catch {
      // ignore
    }
    this.finish(reason);
  }

  reset(reason?: string): void {
    if (this.closedFlag) return;
    try {
      this.mux.resetChannel(this.channelId, reason);
    } catch {
      // ignore
    }
    this.finish(reason);
  }

  onData(listener: (payload: Uint8Array) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onClose(listener: (reason?: string) => void): () => void {
    this.closeListeners.add(listener);
    if (this.closedFlag) {
      const reason = this.closeReason;
      queueMicrotask(() => listener(reason));
    }
    return () => this.closeListeners.delete(listener);
  }

  private finish(reason: string | undefined): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.closeReason = reason;
    for (const off of this.offs.splice(0)) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    try {
      this.onFinished();
    } catch {
      // ignore
    }
    for (const listener of [...this.closeListeners]) {
      try {
        listener(reason);
      } catch {
        // ignore
      }
    }
  }
}

interface HostConnection {
  hostId: string;
  mux: TransportMux;
  ws?: WebSocket;
  bridges: Set<RelayBridge>;
  localSessions: Set<HostRelaySession>;
  activeChannels: number;
  closed: boolean;
  pingTimer?: ReturnType<typeof setInterval>;
  muxErrorOff?: () => void;
}

export interface TransportRelayHubOptions {
  logger?: (event: Record<string, unknown>) => void;
  onHostOnline?: (hostId: string) => void;
  onHostOffline?: (hostId: string) => void;
  maxChannelsPerClient?: number;
  maxChannelsPerHost?: number;
  maxClientConnectionsPerHost?: number;
  maxClientConnectionsPerUser?: number;
}

export interface TransportRelayHostStats {
  bridges: number;
  localSessions: number;
  activeChannels: number;
  pendingChannels: number;
  bytesIn: number;
  bytesOut: number;
}

export interface TransportRelayHubStats {
  connectedHosts: number;
  hostConnections: number;
  clientConnections: number;
  activeChannels: number;
  pendingChannels: number;
  totalChannels: number;
  rejectedChannels: number;
  bytesIn: number;
  bytesOut: number;
  bytesClientToHost: number;
  bytesHostToClient: number;
  closes: number;
  resets: number;
  cancels: number;
  errors: number;
  hosts: Record<string, TransportRelayHostStats>;
}

export interface ClientBridgeOptions {
  userId?: string;
  clientConnectionId?: string;
  maxChannels?: number;
  trafficExceeded?: () => boolean;
}

/**
 * Manages host v2 mux connections and routes client relay bridges to them.
 */
export class TransportRelayHub {
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly onHostOnline?: (hostId: string) => void;
  private readonly onHostOffline?: (hostId: string) => void;
  private readonly maxChannelsPerClient: number;
  private readonly maxChannelsPerHost: number;
  private readonly maxClientConnectionsPerHost: number;
  private readonly maxClientConnectionsPerUser: number;

  private readonly wssHost: WebSocketServer;
  private readonly wssClient: WebSocketServer;
  private readonly hosts = new Map<string, HostConnection>();
  private readonly bridgeSockets = new Map<RelayBridge, WebSocket>();

  constructor(options: TransportRelayHubOptions = {}) {
    this.logger = options.logger;
    this.onHostOnline = options.onHostOnline;
    this.onHostOffline = options.onHostOffline;
    this.maxChannelsPerClient = Math.max(
      1,
      options.maxChannelsPerClient ?? envPositiveNumber("HL_GATEWAY_TRANSPORT_MAX_CHANNELS_PER_CLIENT", 64),
    );
    this.maxChannelsPerHost = Math.max(
      1,
      options.maxChannelsPerHost ?? envPositiveNumber("HL_GATEWAY_TRANSPORT_MAX_CHANNELS_PER_HOST", TRANSPORT_DEFAULT_MAX_CHANNELS),
    );
    this.maxClientConnectionsPerHost = Math.max(
      1,
      options.maxClientConnectionsPerHost ?? envPositiveNumber("HL_GATEWAY_TRANSPORT_MAX_CLIENTS_PER_HOST", 64),
    );
    this.maxClientConnectionsPerUser = Math.max(
      1,
      options.maxClientConnectionsPerUser ?? envPositiveNumber("HL_GATEWAY_TRANSPORT_MAX_CLIENTS_PER_USER", 32),
    );
    const protocolOptions = {
      handleProtocols: (protocols: Set<string>) => (protocols.has("hl-transport-v2") ? "hl-transport-v2" : false),
    };
    this.wssHost = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, ...protocolOptions });
    this.wssClient = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, ...protocolOptions });
  }

  hasV2(hostId: string): boolean {
    const conn = this.hosts.get(hostId);
    if (!conn || conn.closed) return false;
    if (conn.ws) return conn.ws.readyState === conn.ws.OPEN;
    return true;
  }

  /** Handles an authenticated host v2 WebSocket upgrade. */
  handleHostUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, hostId: string): void {
    this.wssHost.handleUpgrade(req, socket, head, (ws) => this.registerHostSocket(hostId, ws));
  }

  /**
   * Registers an existing mux as the host v2 transport (used by tests and
   * in-memory integrations). Returns a detach handle.
   */
  attachHostMux(hostId: string, mux: TransportMux): { hostId: string; detach: () => void } {
    const conn = this.createHostConnection(hostId, mux);
    this.activateHostConnection(conn);
    return {
      hostId,
      detach: () => this.deactivateHostConn(conn, 1001, "detached", true),
    };
  }

  private createHostConnection(hostId: string, existingMux?: TransportMux): HostConnection {
    let conn!: HostConnection;
    const mux =
      existingMux ??
      new TransportMux({
        role: "client",
        autoFlush: true,
        autoCredit: true,
        maxChannels: this.maxChannelsPerHost,
        send: (frame) => {
          if (conn?.ws) sendWsFrame(conn.ws, frame);
        },
      });
    conn = {
      hostId,
      mux,
      bridges: new Set(),
      localSessions: new Set(),
      activeChannels: 0,
      closed: false,
    };
    conn.muxErrorOff = mux.on("error", (error) => {
      this.logger?.({
        event: "gateway.transport.host.mux_error",
        hostId,
        code: error.code,
        error: error.message,
      });
    });
    return conn;
  }

  private registerHostSocket(hostId: string, ws: WebSocket): void {
    const conn = this.createHostConnection(hostId);
    conn.ws = ws;
    let alive = true;
    const pingTimer = setInterval(() => {
      if (!alive) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }, 20_000);
    pingTimer.unref?.();
    conn.pingTimer = pingTimer;
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("message", (raw, isBinary) => {
      if (conn.closed) return;
      if (!isBinary) {
        this.logger?.({ event: "gateway.transport.host.text_ignored", hostId });
        return;
      }
      try {
        conn.mux.handleFrame(decodeFrame(toBuffer(raw)));
      } catch (error) {
        this.logger?.({
          event: "gateway.transport.host.frame_error",
          hostId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    ws.on("close", (code, reason) => {
      clearInterval(pingTimer);
      this.logger?.({
        event: "gateway.transport.host.closed",
        hostId,
        code,
        reason: reason.toString(),
      });
      if (!conn.closed) {
        this.deactivateHostConn(conn, code, reason.toString() || "host disconnected", true);
      }
    });
    ws.on("error", (error) => {
      this.logger?.({ event: "gateway.transport.host.ws_error", hostId, error: String(error) });
    });
    this.activateHostConnection(conn);
  }

  private activateHostConnection(conn: HostConnection): void {
    const previous = this.hosts.get(conn.hostId);
    this.hosts.set(conn.hostId, conn);
    if (previous) this.deactivateHostConn(previous, 4001, "replaced", false);
    this.logger?.({ event: "gateway.transport.host.connected", hostId: conn.hostId });
    try {
      this.onHostOnline?.(conn.hostId);
    } catch {
      // presence callback errors must not break the connection
    }
  }

  private deactivateHostConn(
    conn: HostConnection,
    code: number,
    reason: string,
    notifyOffline: boolean,
  ): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.pingTimer) clearInterval(conn.pingTimer);
    if (conn.muxErrorOff) {
      try {
        conn.muxErrorOff();
      } catch {
        // ignore
      }
    }
    for (const bridge of [...conn.bridges]) {
      try {
        bridge.close(reason);
      } catch {
        // ignore
      }
    }
    conn.bridges.clear();
    for (const session of [...conn.localSessions]) {
      try {
        session.reset(reason);
      } catch {
        // ignore
      }
    }
    conn.localSessions.clear();
    conn.activeChannels = 0;
    const ws = conn.ws;
    if (ws && ws.readyState !== ws.CLOSED && ws.readyState !== ws.CLOSING) {
      try {
        ws.close(code, reason.slice(0, 120));
      } catch {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }
    const current = this.hosts.get(conn.hostId);
    if (current === conn) {
      this.hosts.delete(conn.hostId);
      if (notifyOffline) {
        try {
          this.onHostOffline?.(conn.hostId);
        } catch {
          // ignore presence callback errors
        }
      }
    }
    this.logger?.({ event: "gateway.transport.host.offline", hostId: conn.hostId, reason });
  }

  /** Creates and registers a relay bridge for an existing host v2 connection. */
  createClientBridge(
    hostId: string,
    clientMux: TransportMux,
    options: ClientBridgeOptions = {},
  ): RelayBridge | null {
    const conn = this.hosts.get(hostId);
    if (!conn || conn.closed) return null;
    let bridge!: RelayBridge;
    bridge = new RelayBridge({
      clientMux,
      hostMux: conn.mux,
      hostId,
      ...(options.userId ? { userId: options.userId } : {}),
      ...(options.clientConnectionId ? { clientConnectionId: options.clientConnectionId } : {}),
      maxChannels: options.maxChannels ?? this.maxChannelsPerClient,
      reserveChannel: () => {
        if (conn.closed) return false;
        if (conn.activeChannels >= this.maxChannelsPerHost) return false;
        conn.activeChannels += 1;
        return true;
      },
      releaseChannel: () => {
        conn.activeChannels = Math.max(0, conn.activeChannels - 1);
      },
      ...(options.trafficExceeded ? { trafficExceeded: options.trafficExceeded } : {}),
      ...(this.logger ? { logger: this.logger } : {}),
      onClosed: (reason) => {
        conn.bridges.delete(bridge);
        const ws = this.bridgeSockets.get(bridge);
        if (ws && ws.readyState !== ws.CLOSED && ws.readyState !== ws.CLOSING) {
          try {
            ws.close(1011, (reason || "relay closed").slice(0, 120));
          } catch {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
        }
        this.bridgeSockets.delete(bridge);
      },
    });
    conn.bridges.add(bridge);
    return bridge;
  }

  /**
   * Accepts an already-authenticated client relay WebSocket upgrade.
   * Rejects with 503 when the host has no v2 connection.
   */
  handleClientUpgrade(
    hostId: string,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    meta: { userId?: string; clientConnectionId?: string; trafficExceeded?: () => boolean } = {},
  ): void {
    const conn = this.hosts.get(hostId);
    if (!conn || conn.closed || !this.hasV2(hostId)) {
      rawHttpError(socket, 503, "Host Offline");
      return;
    }
    if (conn.bridges.size >= this.maxClientConnectionsPerHost) {
      rawHttpError(socket, 429, "Too Many Connections");
      return;
    }
    if (meta.userId) {
      let count = 0;
      for (const candidate of this.hosts.values()) {
        for (const bridge of candidate.bridges) {
          if (bridge.userId === meta.userId) count += 1;
        }
      }
      if (count >= this.maxClientConnectionsPerUser) {
        rawHttpError(socket, 429, "Too Many Connections");
        return;
      }
    }
    this.wssClient.handleUpgrade(req, socket, head, (ws) => {
      const current = this.hosts.get(hostId);
      if (!current || current.closed) {
        try {
          ws.close(1011, "host offline");
        } catch {
          // ignore
        }
        return;
      }
      const clientConnectionId = meta.clientConnectionId ?? randomUUID();
      const clientMux = new TransportMux({
        role: "server",
        autoFlush: true,
        autoCredit: true,
        maxChannels: this.maxChannelsPerClient,
        send: (frame) => sendWsFrame(ws, frame),
      });
      const bridge = this.createClientBridge(hostId, clientMux, {
        ...(meta.userId ? { userId: meta.userId } : {}),
        clientConnectionId,
        ...(meta.trafficExceeded ? { trafficExceeded: meta.trafficExceeded } : {}),
      });
      if (!bridge) {
        try {
          ws.close(1011, "host offline");
        } catch {
          // ignore
        }
        return;
      }
      this.bridgeSockets.set(bridge, ws);
      // 客户端（手机 PWA）WebSocket 保活：浏览器只能被动回 pong；设备被系统挂起/
      // 网络切换后 TCP 可能半开，靠 ping/pong 及时回收，避免僵尸桥占用连接数和通道。
      let clientAlive = true;
      const clientPingTimer = setInterval(() => {
        if (!clientAlive) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          return;
        }
        clientAlive = false;
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }, 20_000);
      clientPingTimer.unref?.();
      ws.on("pong", () => {
        clientAlive = true;
      });
      ws.on("message", (raw, isBinary) => {
        if (!isBinary || bridge.closed) return;
        clientAlive = true;
        try {
          clientMux.handleFrame(decodeFrame(toBuffer(raw)));
        } catch (error) {
          this.logger?.({
            event: "gateway.transport.relay.frame_error",
            hostId,
            ...(meta.userId ? { userId: meta.userId } : {}),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      ws.on("close", (code, reason) => {
        clearInterval(clientPingTimer);
        this.bridgeSockets.delete(bridge);
        if (!bridge.closed) bridge.close(code === 1000 ? "client closed" : "client disconnected");
        this.logger?.({
          event: "gateway.transport.relay.ws_closed",
          hostId,
          ...(meta.userId ? { userId: meta.userId } : {}),
          clientConnectionId,
          code,
          reason: reason.toString(),
        });
      });
      ws.on("error", (error) => {
        this.logger?.({
          event: "gateway.transport.relay.ws_error",
          hostId,
          ...(meta.userId ? { userId: meta.userId } : {}),
          error: String(error),
        });
        if (!bridge.closed) bridge.close("client error");
      });
    });
  }

  /**
   * Opens a Gateway-originated channel (session) on the host v2 mux.
   * Returns null when the host is offline or the per-host channel cap is hit.
   */
  openSession(
    hostId: string,
    metadata?: ChannelMetadata,
    type?: ChannelTypeName,
  ): HostRelaySession | null {
    const conn = this.hosts.get(hostId);
    if (!conn || conn.closed) return null;
    let channelType: ChannelTypeName = ChannelType.Agent;
    const meta: ChannelMetadata | undefined = metadata ? { ...metadata } : undefined;
    if (type && isChannelType(type)) {
      channelType = type;
    } else if (metadata && isChannelType(metadata.type)) {
      channelType = metadata.type;
      if (meta) delete meta.type;
    }
    if (conn.activeChannels >= this.maxChannelsPerHost) return null;
    conn.activeChannels += 1;
    let snapshot: ChannelSnapshot;
    try {
      snapshot = conn.mux.openChannel(channelType, meta);
      conn.mux.flush();
    } catch {
      conn.activeChannels = Math.max(0, conn.activeChannels - 1);
      return null;
    }
    let session!: LocalHostRelaySession;
    session = new LocalHostRelaySession(conn.mux, hostId, snapshot.id, channelType, () => {
      conn.localSessions.delete(session);
      conn.activeChannels = Math.max(0, conn.activeChannels - 1);
    });
    conn.localSessions.add(session);
    return session;
  }

  disconnectHost(hostId: string, code = 4001, reason = "disconnected"): void {
    const conn = this.hosts.get(hostId);
    if (conn) this.deactivateHostConn(conn, code, reason, true);
  }

  closeUserConnections(userId: string, code = 4001, reason = "session revoked"): void {
    for (const conn of [...this.hosts.values()]) {
      for (const bridge of [...conn.bridges]) {
        if (bridge.userId !== userId) continue;
        const ws = this.bridgeSockets.get(bridge);
        if (ws && ws.readyState === ws.OPEN) {
          try {
            ws.close(code, reason.slice(0, 120));
          } catch {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
        }
        bridge.close(reason);
      }
    }
  }

  stats(): TransportRelayHubStats {
    let activeChannels = 0;
    let pendingChannels = 0;
    let totalChannels = 0;
    let rejectedChannels = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    let closes = 0;
    let resets = 0;
    let cancels = 0;
    let errors = 0;
    let clientConnections = 0;
    const hosts: Record<string, TransportRelayHostStats> = {};
    for (const [hostId, conn] of this.hosts) {
      let hostBytesIn = 0;
      let hostBytesOut = 0;
      let hostActive = 0;
      let hostPending = 0;
      for (const bridge of conn.bridges) {
        const metrics = bridge.metrics();
        activeChannels += metrics.activeChannels;
        pendingChannels += metrics.pendingChannels;
        totalChannels += metrics.totalChannels;
        rejectedChannels += metrics.rejectedChannels;
        bytesIn += metrics.bytesIn;
        bytesOut += metrics.bytesOut;
        closes += metrics.closes;
        resets += metrics.resets;
        cancels += metrics.cancels;
        errors += metrics.errors;
        hostBytesIn += metrics.bytesIn;
        hostBytesOut += metrics.bytesOut;
        hostActive += metrics.activeChannels;
        hostPending += metrics.pendingChannels;
      }
      clientConnections += conn.bridges.size;
      const localActive = conn.localSessions.size;
      activeChannels += localActive;
      hosts[hostId] = {
        bridges: conn.bridges.size,
        localSessions: localActive,
        activeChannels: hostActive + localActive,
        pendingChannels: hostPending,
        bytesIn: hostBytesIn,
        bytesOut: hostBytesOut,
      };
    }
    return {
      connectedHosts: this.hosts.size,
      hostConnections: this.hosts.size,
      clientConnections,
      activeChannels,
      pendingChannels,
      totalChannels,
      rejectedChannels,
      bytesIn,
      bytesOut,
      bytesClientToHost: bytesIn,
      bytesHostToClient: bytesOut,
      closes,
      resets,
      cancels,
      errors,
      hosts,
    };
  }

  close(): void {
    const connections = [...this.hosts.values()];
    this.hosts.clear();
    for (const conn of connections) {
      this.deactivateHostConn(conn, 1001, "gateway closing", false);
    }
    for (const [bridge, ws] of [...this.bridgeSockets.entries()]) {
      try {
        bridge.close("gateway closing");
      } catch {
        // ignore
      }
      if (ws.readyState === ws.OPEN) {
        try {
          ws.close(1001, "gateway closing");
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }
    }
    this.bridgeSockets.clear();
    try {
      this.wssHost.close();
    } catch {
      // ignore
    }
    try {
      this.wssClient.close();
    } catch {
      // ignore
    }
  }
}

/** Backwards-friendly alias for diagnostics/tests. */
export const RelayHub = TransportRelayHub;
