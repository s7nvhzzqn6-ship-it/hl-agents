/**
 * Gateway P2P transport HTTP routes.
 *
 * Shared by the main (2025) server and the entry (2026) server. The handler is
 * framework-free and reads/writes node:http request/response objects through
 * the small context passed in by `server.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostTransportCapabilityView, User } from "@hl/contracts";
import { HttpError, isGlobalAdminUser } from "@hl/contracts";
import type { AuditInput } from "../../audit.ts";
import {
  IceConfigError,
  type BuildIceServersConfig,
  type IceServerEntry,
} from "./ice.ts";
import {
  P2PSignalingError,
  type P2PParticipant,
  type P2PSessionView,
  type P2PSignalType,
  type P2PSignalingService,
} from "./signaling.ts";
import type { TransportTicketService } from "./tickets.ts";
import { decodeTicket } from "./tickets.ts";

export type TransportRouteScope = "main" | "entry";

export interface TransportP2PHostView {
  id: string;
  role: string;
  desktopControlUserId: string;
  /** Host 心跳上报的传输能力；旧 Host/测试可能缺省 */
  transport?: HostTransportCapabilityView;
}

export type TransportRuntimeFlag = boolean | (() => boolean);

function resolveTransportFlag(flag: TransportRuntimeFlag): boolean {
  return typeof flag === "function" ? flag() : flag;
}

export interface TransportP2PRouteContext {
  /** Feature flags and P2P configuration (supports getters for the runtime master switch). */
  p2pEnabled: TransportRuntimeFlag;
  transportV2: TransportRuntimeFlag;
  p2pTurnOnly: boolean;
  p2pTurnTtlSeconds: number;
  p2pSessionTtlMs: number;
  p2pTicketTtlSeconds: number;
  p2pConnectTimeoutMs: number;
  stunUrls: readonly string[];
  turnUrls: readonly string[];
  turnSecret?: string;
  /** Running transport services (only present when P2P is enabled). */
  signaling?: P2PSignalingService;
  tickets?: TransportTicketService;
  /** Accounts authentication helpers. */
  accounts: {
    requireUser(req: IncomingMessage): User;
    requireAdmin(req: IncomingMessage): User;
  };
  /** Host lookup / membership helpers. */
  hosts: {
    listHosts(userId: string): readonly TransportP2PHostView[];
    homeHostId(userId: string): string | undefined;
    isHomeHost?(userId: string, hostId: string): boolean;
  };
  /** Host event bus (P2P sessions publish through the signaling service callbacks). */
  hostEvents: {
    publish(hostId: string, event: unknown): void;
  };
  hostOnline(hostId: string): boolean;
  transportHub: {
    hasV2(hostId: string): boolean;
  };
  tunnel: {
    has(hostId: string): boolean;
  };
  /** Host request authentication (x-host-id + x-host-secret). */
  verifyHostRequest(req: IncomingMessage): { id: string; ownerUserId: string };
  /** ICE server builder (injected so tests can stub it). */
  buildIceServers(config: BuildIceServersConfig): IceServerEntry[];
  /** Same-origin CSRF guard applied to mutating requests. */
  assertSameOrigin(req: IncomingMessage): void;
  /** Optional audit hook (not used by the current P2P routes). */
  recordAudit?: (req: IncomingMessage, input: Omit<AuditInput, "ip">) => Promise<void> | void;
  /** HTTP helpers shared with the main server. */
  sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string | string[]>,
  ): void;
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
  requireString(value: unknown, field: string, max?: number): string;
}

export type TransportP2PHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  scope: TransportRouteScope,
  knownUser?: User,
) => Promise<boolean>;

function signalTypeFromBody(body: Record<string, unknown>): P2PSignalType | null {
  const raw = typeof body.kind === "string" ? body.kind : typeof body.type === "string" ? body.type : "";
  switch (raw) {
    case "offer":
      return "offer";
    case "answer":
      return "answer";
    case "ice":
    case "candidate":
      return "candidate";
    case "bye":
      return "bye";
    case "error":
      return "error";
    default:
      return null;
  }
}

function signalingHttpError(error: P2PSignalingError): HttpError {
  switch (error.code) {
    case "session_not_found":
      return new HttpError(404, "P2P_SESSION_NOT_FOUND", error.message);
    case "too_many_sessions":
      return new HttpError(429, "TOO_MANY_P2P_SESSIONS", error.message);
    case "invalid_input":
      return new HttpError(422, "INVALID_INPUT", error.message);
    case "invalid_state":
      return new HttpError(409, "INVALID_STATE", error.message);
    case "forbidden_participant":
      return new HttpError(403, "FORBIDDEN", error.message);
    case "invalid_signal_type":
      return new HttpError(422, "INVALID_SIGNAL_TYPE", error.message);
    case "invalid_payload":
      return new HttpError(422, "INVALID_PAYLOAD", error.message);
    case "payload_too_large":
      return new HttpError(413, "PAYLOAD_TOO_LARGE", error.message);
    case "signal_quota_exceeded":
      return new HttpError(429, "SIGNAL_QUOTA_EXCEEDED", error.message);
    case "invalid_sequence":
      return new HttpError(409, "INVALID_SEQUENCE", error.message);
    default:
      return new HttpError(400, "P2P_ERROR", error.message);
  }
}

export function createTransportP2PRoutes(ctx: TransportP2PRouteContext): TransportP2PHandler {
  const requireP2P = (): P2PSignalingService => {
    if (!resolveTransportFlag(ctx.p2pEnabled) || !ctx.signaling) {
      throw new HttpError(409, "P2P_DISABLED", "P2P 传输未启用");
    }
    return ctx.signaling;
  };

  const iceResponse = (userId: string) => {
    const now = Date.now();
    const expiresAt = new Date(now + ctx.p2pTurnTtlSeconds * 1000).toISOString();
    let iceServers;
    try {
      iceServers = ctx.buildIceServers({
        stunUrls: ctx.p2pTurnOnly ? [] : ctx.stunUrls,
        turnUrls: ctx.turnUrls,
        ...(ctx.turnSecret !== undefined ? { turnSecret: ctx.turnSecret } : {}),
        userId,
        ttlSeconds: ctx.p2pTurnTtlSeconds,
        now,
      });
    } catch (error) {
      if (error instanceof IceConfigError) {
        throw new HttpError(503, "P2P_MISCONFIGURED", error.message);
      }
      throw error;
    }
    return {
      iceServers,
      iceTransportPolicy: ctx.p2pTurnOnly ? ("relay" as const) : ("all" as const),
      ttlSeconds: ctx.p2pTurnTtlSeconds,
      expiresAt,
    };
  };

  const parseSignalBody = (
    body: Record<string, unknown>,
  ): { type: P2PSignalType; payload?: unknown; seq?: number } => {
    const type = signalTypeFromBody(body);
    if (!type) throw new HttpError(422, "INVALID_SIGNAL_TYPE", "kind 必须是 offer / answer / ice / bye / error");
    let seq: number | undefined;
    if (body.seq !== undefined) {
      if (typeof body.seq !== "number" || !Number.isInteger(body.seq) || body.seq <= 0) {
        throw new HttpError(422, "INVALID_SEQUENCE", "seq 必须是正整数");
      }
      seq = body.seq;
    }
    return {
      type,
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(seq !== undefined ? { seq } : {}),
    };
  };

  return async (req, res, url, pathname, method, scope, knownUser) => {
    const isUserRoute = pathname.startsWith("/api/transport/p2p/");
    const isHostRoute = pathname.startsWith("/api/host/p2p/");
    if (!isUserRoute && !isHostRoute) return false;
    // The entry server only exposes user-facing P2P control-plane routes.
    if (scope === "entry" && !isUserRoute) return false;

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) ctx.assertSameOrigin(req);

    if (method === "GET" && pathname === "/api/transport/p2p/ice") {
      const signaling = requireP2P();
      const user = knownUser ?? ctx.accounts.requireUser(req);
      const sessionId = url.searchParams.get("sessionId");
      if (sessionId) {
        const session = signaling.getSession(sessionId);
        if (!session) throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
        if (session.userId !== user.id) throw new HttpError(403, "FORBIDDEN", "无权访问该会话");
      }
      ctx.sendJson(res, 200, iceResponse(user.id));
      return true;
    }

    if (method === "POST" && pathname === "/api/transport/p2p/sessions") {
      const signaling = requireP2P();
      const user = knownUser ?? ctx.accounts.requireUser(req);
      const body = await ctx.readJson(req);
      const hostId = ctx.requireString(body.hostId, "hostId", 128).trim();
      if (!hostId) throw new HttpError(422, "INVALID_INPUT", "hostId 不能为空");
      const hostView = ctx.hosts.listHosts(user.id).find((entry) => entry.id === hostId);
      if (!hostView) throw new HttpError(403, "FORBIDDEN", "无权访问该电脑");
      if (!ctx.hostOnline(hostId)) throw new HttpError(409, "HOST_OFFLINE", "该电脑不在线，需要电脑登录才能连接");
      // Host 心跳明确上报不支持 P2P（无界面 Host / 开关关闭 / 旧版）时立即拒绝，
      // 让客户端直接回退中继，避免空等 P2P 建链超时。
      if (hostView.transport && hostView.transport.p2p !== true) {
        throw new HttpError(
          409,
          "P2P_UNSUPPORTED",
          "该电脑未启用 P2P 直连（可能是无界面 Host 或 P2P 开关关闭），请使用中继连接",
        );
      }
      const deviceId =
        typeof body.deviceId === "string" && body.deviceId.trim()
          ? body.deviceId.trim().slice(0, 64)
          : "client";
      const globalAdmin = isGlobalAdminUser(user);
      const desktopControl = hostView.desktopControlUserId === user.id || globalAdmin;
      let created: ReturnType<P2PSignalingService["createSession"]>;
      try {
        created = signaling.createSession({
          userId: user.id,
          hostId,
          deviceId,
          role: hostView.role,
          desktopControl,
          globalAdmin,
          ...(body.scopes !== undefined ? { scopes: body.scopes as readonly string[] } : {}),
          ttlMs: ctx.p2pSessionTtlMs,
          ticketTtlSeconds: ctx.p2pTicketTtlSeconds,
        });
      } catch (error) {
        if (error instanceof P2PSignalingError) throw signalingHttpError(error);
        throw error;
      }
      const sessionView = signaling.getSession(created.sessionId);
      const claims = decodeTicket(created.ticket)?.claims;
      const ice = iceResponse(user.id);
      ctx.sendJson(res, 201, {
        session: {
          id: created.sessionId,
          sessionId: created.sessionId,
          hostId,
          userId: user.id,
          deviceId,
          role: hostView.role,
          desktopControl,
          scopes: sessionView?.scopes ?? [],
          state: sessionView?.state ?? "created",
          expiresAt: new Date(created.expiresAt).toISOString(),
          expiresAtMs: created.expiresAt,
          signalUrl: `/api/transport/p2p/sessions/${created.sessionId}/signal`,
          iceUrl: `/api/transport/p2p/ice?sessionId=${created.sessionId}`,
        },
        ticket: created.ticket,
        expiresAt: new Date(created.expiresAt).toISOString(),
        expiresAtMs: created.expiresAt,
        ...(claims ? { ticketExpiresAt: new Date(claims.exp * 1000).toISOString() } : {}),
        iceServers: ice.iceServers,
        iceTransportPolicy: ice.iceTransportPolicy,
        connectTimeoutMs: ctx.p2pConnectTimeoutMs,
        fallback: {
          transport: "relay-v2",
          available:
            resolveTransportFlag(ctx.transportV2) &&
            (ctx.transportHub.hasV2(hostId) || ctx.tunnel.has(hostId)),
        },
      });
      return true;
    }

    const clientSignalRoute = /^\/api\/transport\/p2p\/sessions\/([^/]+)\/signal$/.exec(pathname);
    if (clientSignalRoute) {
      const signaling = requireP2P();
      const user = knownUser ?? ctx.accounts.requireUser(req);
      const sessionId = decodeURIComponent(clientSignalRoute[1]!);
      const session = signaling.getSession(sessionId);
      if (!session) throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
      if (session.userId !== user.id) throw new HttpError(403, "FORBIDDEN", "无权访问该会话");
      if (method === "GET") {
        const afterRaw = url.searchParams.get("after") ?? "0";
        const after = Number(afterRaw);
        if (!Number.isInteger(after) || after < 0) {
          throw new HttpError(422, "INVALID_INPUT", "after 必须是非负整数");
        }
        const participantRaw = url.searchParams.get("participant") ?? "client";
        if (participantRaw !== "client" && participantRaw !== "host") {
          throw new HttpError(422, "INVALID_INPUT", "participant 必须是 client 或 host");
        }
        try {
          const events = signaling.poll(sessionId, participantRaw as P2PParticipant, after);
          ctx.sendJson(res, 200, {
            sessionId,
            events,
            state: signaling.getSession(sessionId)?.state ?? session.state,
          });
        } catch (error) {
          if (error instanceof P2PSignalingError) throw signalingHttpError(error);
          throw error;
        }
        return true;
      }
      if (method === "POST") {
        const body = await ctx.readJson(req);
        const parsed = parseSignalBody(body);
        let record: ReturnType<P2PSignalingService["accept"]>;
        try {
          record = signaling.accept(sessionId, { from: "client", ...parsed });
        } catch (error) {
          if (error instanceof P2PSignalingError) throw signalingHttpError(error);
          throw error;
        }
        ctx.sendJson(res, 200, {
          ok: true,
          sessionId,
          signal: record,
          state: signaling.getSession(sessionId)?.state,
        });
        return true;
      }
    }

    const hostSignalRoute = /^\/api\/host\/p2p\/sessions\/([^/]+)\/signal$/.exec(pathname);
    if (method === "POST" && hostSignalRoute) {
      const signaling = requireP2P();
      const host = ctx.verifyHostRequest(req);
      const sessionId = decodeURIComponent(hostSignalRoute[1]!);
      const session = signaling.getSession(sessionId);
      if (!session || session.hostId !== host.id) {
        throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
      }
      const body = await ctx.readJson(req);
      const parsed = parseSignalBody(body);
      let record: ReturnType<P2PSignalingService["accept"]>;
      try {
        record = signaling.accept(sessionId, { from: "host", ...parsed });
      } catch (error) {
        if (error instanceof P2PSignalingError) throw signalingHttpError(error);
        throw error;
      }
      ctx.sendJson(res, 200, {
        ok: true,
        sessionId,
        signal: record,
        state: signaling.getSession(sessionId)?.state,
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/host/p2p/report") {
      const signaling = requireP2P();
      const host = ctx.verifyHostRequest(req);
      const body = await ctx.readJson(req);
      const sessionId = ctx.requireString(body.sessionId, "sessionId", 128);
      const session = signaling.getSession(sessionId);
      if (!session || session.hostId !== host.id) {
        throw new HttpError(404, "P2P_SESSION_NOT_FOUND", "P2P 会话不存在");
      }
      const result = body.result ?? body.state;
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim().slice(0, 128)
          : undefined;
      let view: P2PSessionView;
      try {
        if (result === "connected") {
          view = session.state === "connected" ? session : signaling.markConnected(sessionId);
        } else if (result === "failed") {
          view = session.state === "failed" ? session : signaling.markFailed(sessionId, reason ?? "failed");
        } else if (result === "fallback") {
          view = session.state === "fallback" ? session : signaling.reportFallback(sessionId, reason ?? "fallback");
        } else if (result === "closed" || result === "close") {
          view = session.state === "closed" ? session : signaling.close(sessionId, reason ?? "closed");
        } else {
          throw new HttpError(422, "INVALID_INPUT", "result 必须是 connected / failed / fallback / closed");
        }
      } catch (error) {
        if (error instanceof P2PSignalingError) throw signalingHttpError(error);
        throw error;
      }
      ctx.sendJson(res, 200, { ok: true, sessionId, state: view.state, session: view });
      return true;
    }

    return false;
  };
}

/** Convenience wrapper mirroring the old `handleP2PRequest` signature. */
export function handleTransportP2pRequest(
  ctx: TransportP2PRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  scope: TransportRouteScope,
  knownUser?: User,
): Promise<boolean> {
  return createTransportP2PRoutes(ctx)(req, res, url, pathname, method, scope, knownUser);
}
