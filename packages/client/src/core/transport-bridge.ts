/**
 * Client transport bridge (pure TypeScript, browser-safe).
 *
 * The stable REST/SSE client helpers (`api.ts` / `sse.ts`) use this bridge to
 * optionally route Host API traffic through a pluggable transport (for example
 * the Gateway relay v2 transport installed by the next frontend). When no
 * bridge is installed, or a path is not transport-eligible, helpers keep using
 * native `fetch` unchanged.
 */

/** Request body shapes accepted by the client transport. */
export type ClientTransportBody =
  | string
  | Uint8Array
  | ArrayBuffer
  | Blob
  | URLSearchParams
  | ReadableStream<Uint8Array>;

export interface ClientTransportRequestInput {
  /** Same-origin path including query string, e.g. `/api/bots/main/...`. */
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: ClientTransportBody;
  signal?: AbortSignal;
}

export interface ClientTransportSseEvent {
  data: string;
  event?: string;
  id?: string;
  retry?: number;
}

export interface ClientTransportSseStream extends AsyncIterable<ClientTransportSseEvent> {
  close(): void;
}

export interface ClientTransportSseInput {
  path: string;
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  lastEventId?: string;
  withCredentials?: boolean;
}

export interface ClientTransportBridge {
  /** Perform an HTTP request through the transport. */
  request(input: ClientTransportRequestInput): Promise<Response>;
  /** Open an SSE stream through the transport. */
  openSse(input: ClientTransportSseInput): Promise<ClientTransportSseStream>;
  /** Optional path predicate; when omitted every path is eligible. */
  isEligible?(path: string): boolean;
}

let activeBridge: ClientTransportBridge | null = null;

/** Install (or clear with `null`) the active client transport bridge. */
export function setClientTransport(bridge: ClientTransportBridge | null): void {
  activeBridge = bridge;
}

/** Return the currently installed bridge, regardless of path eligibility. */
export function getClientTransport(): ClientTransportBridge | null {
  return activeBridge;
}

/** Return the bridge when one is installed and it accepts `path`. */
export function resolveClientTransport(path: string): ClientTransportBridge | null {
  const bridge = activeBridge;
  if (!bridge) return null;
  if (bridge.isEligible && !bridge.isEligible(path)) return null;
  return bridge;
}

/**
 * Gateway/account/control-plane paths that must stay on native fetch because
 * they are served by the Gateway itself (or are transport/control endpoints)
 * instead of being proxied to the Host through the v2 transport.
 */
const EXCLUDED_PATH_PREFIXES: readonly string[] = [
  "/api/auth",
  "/api/bootstrap",
  "/api/me",
  "/api/friends",
  "/api/friend-",
  "/api/dm",
  "/api/users/search",
  "/api/hosts",
  "/api/host-invites",
  "/api/admin",
  "/api/push",
  "/api/transport",
  "/api/events",
  "/gateway-api",
];

/**
 * Default eligibility predicate for the Gateway relay bootstrap: Host API
 * paths under `/api/` are eligible, Gateway-only/control-plane prefixes are
 * never eligible. Query strings and hashes are ignored when matching.
 */
export function isClientTransportEligiblePath(path: string): boolean {
  if (typeof path !== "string") return false;
  const withoutHash = path.split("#")[0] ?? "";
  const normalized = withoutHash.split("?")[0] ?? "";
  if (!normalized.startsWith("/api/")) return false;
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (prefix.endsWith("-")) {
      if (normalized.startsWith(prefix)) return false;
      continue;
    }
    if (normalized === prefix || normalized.startsWith(prefix + "/")) return false;
  }
  return true;
}
