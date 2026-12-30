/**
 * Gateway admin observability / maintenance HTTP routes.
 *
 * Extracted from `server.ts` with the same context/handler shape as the
 * accounts, hosts, social, DM and transport route modules. Framework-free:
 * the handler reads and writes node:http request/response objects through
 * the injected context.
 *
 * Included routes:
 * - GET `/api/admin/metrics`
 * - GET `/api/admin/transport`, PUT `/api/admin/transport` (runtime master switch for Transport v2 + P2P)
 * - GET `/api/admin/traffic`
 * - GET `/api/admin/backups`
 * - POST `/api/admin/backup`
 * - GET `/api/admin/audit`
 *
 * Intentionally excluded (owned by other modules / kept inline):
 * - GET `/api/admin/hosts`, GET `/api/admin/hosts/:id/enter` (hosts module)
 * - `/api/health`, `/api/ready`, `/api/ca.crt`, `/ca.crt` (kept inline in server.ts)
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, type User } from "@hl/contracts";
import type { AuditEntry, AuditInput } from "../../audit.ts";
import type { GatewayBackupSummary } from "../../maintenance.ts";

export interface GatewayAdminTransportState {
  /** 总开关：同时开启/关闭 Transport v2 与 P2P 信令 */
  enabled: boolean;
  v2: boolean;
  p2p: boolean;
}

export interface GatewayAdminTransportControl {
  get(): GatewayAdminTransportState;
  setEnabled(enabled: boolean): Promise<GatewayAdminTransportState>;
}

export interface GatewayAdminAuditListOptions {
  limit?: number;
  action?: string;
  actorUserId?: string;
  targetId?: string;
}

export interface GatewayAdminMetricsConnections {
  userSse: number;
  userSseByUser: Record<string, number>;
  hostSse: number;
}

export interface GatewayAdminMetricsTransport {
  v2: boolean;
  p2p: {
    enabled: boolean;
    config?: {
      stunServerCount: number;
      turnServerCount: number;
      turnConfigured: boolean;
      turnOnly: boolean;
      connectTimeoutMs: number;
    };
    signaling: unknown;
  };
  relay: unknown;
  [key: string]: unknown;
}

/**
 * Precomputed metrics snapshot produced in the server closure. Keeping the
 * complex transport / traffic / performance / push stats as injected data
 * avoids reimplementing them in this module and lets wiring evolve without
 * changing the route handler.
 */
export interface GatewayAdminMetricsSnapshot {
  hosts: {
    total: number;
    online: number;
  };
  connections: GatewayAdminMetricsConnections;
  transport: GatewayAdminMetricsTransport;
  /** Optional precomputed tunnel stats; defaults to `ctx.tunnel.stats()`. */
  tunnel?: unknown;
  /** Optional top-level `traffic` metrics block. */
  traffic?: unknown;
  /** Optional top-level `performance` metrics block. */
  performance?: unknown;
  /** Optional top-level `push` metrics block. */
  push?: unknown;
  /** Additional top-level fields merged into the response. */
  extra?: Record<string, unknown>;
}

export interface GatewayAdminRuntime {
  node?: string;
  uptimeSeconds?: () => number;
  memoryUsage?: () => {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    external: number;
  };
  now?: () => number;
}

export interface GatewayAdminRouteContext {
  accounts: {
    requireAdmin(cookieHeader: string | undefined): User;
  };
  audit: {
    list(options?: GatewayAdminAuditListOptions): AuditEntry[];
    count(): number;
  };
  backups: {
    list(): Promise<GatewayBackupSummary[]>;
    backup(reason?: string): Promise<GatewayBackupSummary>;
  };
  tunnel: {
    trafficSnapshot(): unknown;
    stats(): unknown;
  };
  /** Precomputed metrics snapshot (or provider) supplied by the server closure. */
  metrics:
    | GatewayAdminMetricsSnapshot
    | (() => GatewayAdminMetricsSnapshot | Promise<GatewayAdminMetricsSnapshot>);
  version: string;
  service?: string;
  runtime?: GatewayAdminRuntime;
  /** Runtime master switch for Transport v2 + P2P (persisted by the server closure). */
  transport?: GatewayAdminTransportControl;
  /** Audit writer bound to client IP; the backup route awaits it. */
  recordAudit(req: IncomingMessage, input: Omit<AuditInput, "ip">): Promise<void> | void;
  /** Same-origin CSRF guard applied to mutating requests. */
  assertSameOrigin(req: IncomingMessage): void;
  /** JSON body reader for mutating admin routes. */
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
  /** HTTP helper shared with the main server. */
  sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string | string[]>,
  ): void;
}

export type GatewayAdminRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
) => Promise<boolean>;

const ADMIN_PATHS = new Set<string>([
  "/api/admin/metrics",
  "/api/admin/transport",
  "/api/admin/traffic",
  "/api/admin/backups",
  "/api/admin/backup",
  "/api/admin/audit",
]);

function isAdminRoutePath(pathname: string): boolean {
  return ADMIN_PATHS.has(pathname);
}

function readAuditQuery(url: URL): GatewayAdminAuditListOptions {
  const limitRaw = Number(url.searchParams.get("limit") ?? 100);
  return {
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    ...(url.searchParams.get("action") ? { action: url.searchParams.get("action")! } : {}),
    ...(url.searchParams.get("actorUserId")
      ? { actorUserId: url.searchParams.get("actorUserId")! }
      : {}),
    ...(url.searchParams.get("targetId") ? { targetId: url.searchParams.get("targetId")! } : {}),
  };
}

export function createGatewayAdminRoutes(ctx: GatewayAdminRouteContext): GatewayAdminRequestHandler {
  return async (req, res, url, method) => {
    const pathname = (url.pathname || "/").replace(/\/+$/, "") || "/";
    if (!isAdminRoutePath(pathname)) return false;

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) ctx.assertSameOrigin(req);

    if (method === "GET" && pathname === "/api/admin/traffic") {
      ctx.accounts.requireAdmin(req.headers.cookie);
      ctx.sendJson(res, 200, { traffic: ctx.tunnel.trafficSnapshot() });
      return true;
    }
    if (method === "GET" && pathname === "/api/admin/backups") {
      ctx.accounts.requireAdmin(req.headers.cookie);
      ctx.sendJson(res, 200, { backups: await ctx.backups.list() });
      return true;
    }
    if (method === "POST" && pathname === "/api/admin/backup") {
      const actor = ctx.accounts.requireAdmin(req.headers.cookie);
      const backup = await ctx.backups.backup("manual");
      await ctx.recordAudit(req, {
        action: "admin.backup_create",
        actorUserId: actor.id,
        actorName: actor.name,
        targetType: "backup",
        targetId: backup.id,
        detail: { reason: backup.reason },
      });
      ctx.sendJson(res, 201, { backup });
      return true;
    }
    if (method === "GET" && pathname === "/api/admin/audit") {
      ctx.accounts.requireAdmin(req.headers.cookie);
      ctx.sendJson(res, 200, {
        entries: ctx.audit.list(readAuditQuery(url)),
      });
      return true;
    }
    if (method === "GET" && pathname === "/api/admin/transport") {
      ctx.accounts.requireAdmin(req.headers.cookie);
      if (!ctx.transport) {
        throw new HttpError(503, "TRANSPORT_CONTROL_UNAVAILABLE", "传输开关暂不可用");
      }
      ctx.sendJson(res, 200, { transport: ctx.transport.get() });
      return true;
    }
    if (method === "PUT" && pathname === "/api/admin/transport") {
      const actor = ctx.accounts.requireAdmin(req.headers.cookie);
      if (!ctx.transport) {
        throw new HttpError(503, "TRANSPORT_CONTROL_UNAVAILABLE", "传输开关暂不可用");
      }
      const body = await ctx.readJson(req);
      if (typeof body.enabled !== "boolean") {
        throw new HttpError(422, "INVALID_INPUT", "enabled 必须是布尔值");
      }
      const before = ctx.transport.get();
      const transport = await ctx.transport.setEnabled(body.enabled);
      await ctx.recordAudit(req, {
        action: "admin.transport_update",
        actorUserId: actor.id,
        actorName: actor.name,
        targetType: "transport",
        targetId: "master",
        detail: { enabled: transport.enabled, previous: before.enabled },
      });
      ctx.sendJson(res, 200, { ok: true, transport });
      return true;
    }
    if (method === "GET" && pathname === "/api/admin/metrics") {
      ctx.accounts.requireAdmin(req.headers.cookie);
      const snapshot =
        typeof ctx.metrics === "function" ? await ctx.metrics() : ctx.metrics;
      const memory = (ctx.runtime?.memoryUsage ?? process.memoryUsage)();
      const now = ctx.runtime?.now ?? Date.now;
      const body: Record<string, unknown> = {
        ok: true,
        service: ctx.service ?? "hl-gateway",
        version: ctx.version,
        uptimeSeconds: Math.floor((ctx.runtime?.uptimeSeconds ?? process.uptime)()),
        node: ctx.runtime?.node ?? process.version,
        memory: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
          externalBytes: memory.external,
        },
        hosts: snapshot.hosts,
        connections: snapshot.connections,
        tunnel: snapshot.tunnel !== undefined ? snapshot.tunnel : ctx.tunnel.stats(),
        transport: snapshot.transport,
        auditEntries: ctx.audit.count(),
        backups: (await ctx.backups.list()).length,
        timestamp: now(),
        ...(snapshot.traffic !== undefined ? { traffic: snapshot.traffic } : {}),
        ...(snapshot.performance !== undefined ? { performance: snapshot.performance } : {}),
        ...(snapshot.push !== undefined ? { push: snapshot.push } : {}),
        ...snapshot.extra,
      };
      ctx.sendJson(res, 200, body);
      return true;
    }

    return false;
  };
}

/** Convenience wrapper matching the accounts/hosts/social/DM route helper style. */
export function handleGatewayAdminRequest(
  ctx: GatewayAdminRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  return createGatewayAdminRoutes(ctx)(req, res, url, method);
}
