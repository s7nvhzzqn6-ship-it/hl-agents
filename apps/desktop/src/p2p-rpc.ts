/**
 * Shared types/helpers for the desktop P2P peer bridge.
 *
 * Electron main owns the hidden WebRTC renderer window; the embedded-host
 * utilityProcess talks to it over `rpcRequest`/`p2pEvent` messages. Keep this
 * module free of Electron/Node runtime dependencies so it can be used from
 * both processes.
 */

export interface P2pIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
  credentialType?: string;
}

export interface P2pPeerCreateRequest {
  sessionId: string;
  iceServers?: P2pIceServer[];
  config?: Record<string, unknown>;
  hostId?: string;
}

export interface P2pPeerCreateResult {
  peerId: string;
}

/** One-way notification sent from the utilityProcess to the main process. */
export interface P2pNotifyMessage {
  type: "notify";
  method: string;
  args?: unknown[];
}

/** Events emitted by the hidden peer renderer, forwarded to the utilityProcess. */
export type P2pMainEvent =
  | { kind: "ice"; peerId: string; candidate: unknown }
  | { kind: "datachannel"; peerId: string }
  | { kind: "data"; peerId: string; data: Uint8Array }
  | { kind: "channelClose"; peerId: string; code: number; reason: string; wasClean: boolean }
  | { kind: "channelError"; peerId: string; message: string }
  | { kind: "state"; peerId: string; state: string }
  | { kind: "error"; peerId?: string; message: string };

export type P2pMainEventMessage = { type: "p2pEvent"; event: P2pMainEvent };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Sanitize ICE servers received over IPC into RTCPeerConnection-compatible plain objects. */
export function normalizeP2pIceServers(raw: unknown): P2pIceServer[] {
  if (!Array.isArray(raw)) return [];
  const servers: P2pIceServer[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    let urls: string | string[] | undefined;
    if (typeof entry.urls === "string" && entry.urls.length > 0) {
      urls = entry.urls;
    } else if (Array.isArray(entry.urls)) {
      const filtered = entry.urls.filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
      if (filtered.length > 0) urls = filtered;
    }
    if (urls === undefined) continue;
    const server: P2pIceServer = { urls };
    if (typeof entry.username === "string") server.username = entry.username;
    if (typeof entry.credential === "string") server.credential = entry.credential;
    if (typeof entry.credentialType === "string") server.credentialType = entry.credentialType;
    servers.push(server);
  }
  return servers;
}

/** Copy binary frame data into an exact-length Uint8Array (never base64). */
export function coerceP2pBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return copy;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy;
  }
  return null;
}
