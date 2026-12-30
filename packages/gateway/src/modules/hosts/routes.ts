/**
 * Gateway Host management / invite / heartbeat / self / notify HTTP routes.
 *
 * Extracted from `server.ts` with the same context/handler shape as the
 * accounts, social, DM and transport route modules. Framework-free: the
 * handler reads and writes node:http request/response objects through the
 * injected context.
 *
 * Included routes:
 * - GET/POST `/api/hosts`
 * - GET/PATCH/DELETE `/api/hosts/:id`
 * - POST `/api/hosts/:id/home`
 * - GET/POST `/api/hosts/:id/invites`
 * - PATCH/DELETE `/api/hosts/:id/members/:userId`
 * - POST `/api/hosts/:id/desktop-control`
 * - POST `/api/hosts/:id/rotate-secret`
 * - POST `/api/host-invites/:token/accept`
 * - DELETE `/api/host-invites/:id`
 * - GET `/api/me/bots`
 * - POST `/api/host/heartbeat`
 * - GET `/api/host/self`
 * - POST `/api/host/notify`
 * - GET `/api/admin/hosts`
 * - GET `/api/admin/hosts/:id/enter`
 *
 * Intentionally excluded (owned by other modules / kept inline):
 * - `/api/host/events` SSE stream, `/api/host/tunnel` upgrade, `/api/host/p2p/*`
 * - `/api/host/social/*`, `/api/host/dm/*` (DM module)
 * - `/api/admin/metrics|traffic|backups|audit` (admin module)
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  GatewayHostView,
  HostBotSummary,
  HostInviteSummary,
  HostInviteView,
  HostMemberRole,
  HostTransportCapabilityView,
  User,
} from "@hl/contracts";
import { HttpError, isGlobalAdminUser } from "@hl/contracts";
import type { AuditInput } from "../../audit.ts";
import type { GatewayPushPayload } from "../../push.ts";

export interface GatewayHostSelfView {
  id: string;
  name: string;
  platform: string;
  ownerUserId: string;
  desktopControlUserId: string;
  memberUserIds: string[];
  status: "online" | "offline";
  version?: string;
  endpoint?: string;
  lastSeenAt?: number;
}

export interface GatewayHostsAdminHostView {
  id: string;
  ownerUserId: string;
  name: string;
  platform: string;
  version?: string;
  endpoint?: string;
  status: "online" | "offline";
  desktopControlUserId: string;
  createdAt: number;
  lastSeenAt?: number;
  bots: HostBotSummary[];
  members: Array<{ userId: string; name: string; role: HostMemberRole }>;
  transport?: HostTransportCapabilityView;
}

export interface GatewayUserBotHostView {
  id: string;
  name: string;
  platform: string;
  status: "online" | "offline";
  isHome: boolean;
  endpoint?: string;
  bots: HostBotSummary[];
  transport?: HostTransportCapabilityView;
}

export interface GatewayHostsStoreView {
  listHosts(userId: string): GatewayHostView[];
  ownedHostCount(userId: string): number;
  registerHost(
    userId: string,
    input: {
      id?: string;
      name: string;
      platform?: string;
      version?: string;
      endpoint?: string;
      makeHome?: boolean;
    },
  ): Promise<{ host: GatewayHostView; hostSecret: string }>;
  adminList(): GatewayHostsAdminHostView[];
  getHostView(userId: string, hostId: string): GatewayHostView;
  updateHost(
    actorUserId: string,
    hostId: string,
    input: { name?: string; endpoint?: string; version?: string; status?: "online" | "offline" },
  ): Promise<GatewayHostView>;
  removeHost(userId: string, hostId: string): Promise<string>;
  homeHostId(userId: string): string | undefined;
  setHomeHost(userId: string, hostId: string): Promise<GatewayHostView>;
  rotateHostSecret(
    userId: string,
    hostId: string,
  ): Promise<{ host: GatewayHostView; hostSecret: string }>;
  invite(
    actorUserId: string,
    hostId: string,
    input: { role?: unknown; expiresInMs?: number },
  ): Promise<HostInviteView>;
  listInvites(actorUserId: string, hostId: string): Promise<HostInviteSummary[]>;
  revokeInvite(actorUserId: string, inviteId: string): Promise<HostInviteSummary>;
  acceptInvite(userId: string, token: string): Promise<GatewayHostView>;
  updateMemberRole(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
    role: unknown,
  ): Promise<GatewayHostView>;
  removeMember(actorUserId: string, hostId: string, targetUserId: string): Promise<void>;
  setDesktopControlUser(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
  ): Promise<GatewayHostView>;
  verifyHostSecret(hostId: string, hostSecret: string): { id: string; ownerUserId: string };
  hostSelf(hostId: string): GatewayHostSelfView | null;
  heartbeat(
    hostId: string,
    hostSecret: string,
    bots?: unknown,
    endpoint?: unknown,
    transport?: unknown,
  ): Promise<void>;
  memberUserIds(hostId: string): string[];
  botsForUser(userId: string): GatewayUserBotHostView[];
}

export interface GatewayHostsRateLimitView {
  consume(key: string): void;
}

export interface GatewayHostsRouteContext {
  accounts: {
    requireUser(cookieHeader: string | undefined): User;
    requireAdmin(cookieHeader: string | undefined): User;
    /** Present for parity with the other route contexts; not used by host routes. */
    requireUserById?(userId: string): User;
  };
  hosts: GatewayHostsStoreView;
  presence: {
    evaluate(userId: string): void;
  };
  push: {
    notifyUsers(
      userIds: readonly string[],
      payload: GatewayPushPayload,
    ): Promise<{ sent: number; failed: number }>;
  };
  /** Host outbound auth helper (`x-host-id` + `x-host-secret`). */
  verifyHostRequest(req: IncomingMessage): { id: string; ownerUserId: string };
  /** True when the host tunnel is connected and its heartbeat is fresh. */
  hostOnline(hostId: string): boolean;
  /** Optional live-status mapper; falls back to `{...host, status: hostOnline(host.id) ? "online" : "offline"}`. */
  liveHost?<T extends { id: string; status: "online" | "offline" }>(host: T): T;
  /** Tear down tunnel / entry connections for a host (remove / rotate-secret). */
  teardownHost(hostId: string, reason: string): void;
  /** Host registration rate limiter (`hostRegisterLimiter.consume(userId)`). */
  hostRegisterLimiter: GatewayHostsRateLimitView;
  /** Host notification rate limiter (`hostNotifyLimiter.consume(hostId)`). */
  hostNotifyLimiter: GatewayHostsRateLimitView;
  maxHostsPerUser: number;
  /** User entry base URL (2026) used by admin "enter host"; may be a getter for late-bound ports. */
  entryPublicBase: string | (() => string);
  /** Entry host cookie serializer (`hl_entry_host=...`). */
  entryHostCookie(req: IncomingMessage, hostId: string): string;
  /** Audit writer bound to client IP; routes `await` it. */
  recordAudit(req: IncomingMessage, input: Omit<AuditInput, "ip">): Promise<void> | void;
  /** Same-origin CSRF guard applied to mutating requests. */
  assertSameOrigin(req: IncomingMessage): void;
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

export type GatewayHostsRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
) => Promise<boolean>;

const ADMIN_HOSTS_PATH = "/api/admin/hosts";
const ADMIN_HOST_ENTER_RE = /^\/api\/admin\/hosts\/([^/]+)\/enter$/;
const HOSTS_PATH = "/api/hosts";
const HOST_HOME_RE = /^\/api\/hosts\/([^/]+)\/home$/;
const HOST_ROTATE_SECRET_RE = /^\/api\/hosts\/([^/]+)\/rotate-secret$/;
const HOST_RE = /^\/api\/hosts\/([^/]+)$/;
const HOST_INVITES_RE = /^\/api\/hosts\/([^/]+)\/invites$/;
const HOST_MEMBER_RE = /^\/api\/hosts\/([^/]+)\/members\/([^/]+)$/;
const HOST_DESKTOP_CONTROL_RE = /^\/api\/hosts\/([^/]+)\/desktop-control$/;
const HOST_INVITE_ACCEPT_RE = /^\/api\/host-invites\/([^/]+)\/accept$/;
const HOST_INVITE_RE = /^\/api\/host-invites\/([^/]+)$/;
const ME_BOTS_PATH = "/api/me/bots";
const HOST_HEARTBEAT_PATH = "/api/host/heartbeat";
const HOST_SELF_PATH = "/api/host/self";
const HOST_NOTIFY_PATH = "/api/host/notify";

function isHostsRoutePath(pathname: string): boolean {
  return (
    pathname === ADMIN_HOSTS_PATH ||
    ADMIN_HOST_ENTER_RE.test(pathname) ||
    pathname === HOSTS_PATH ||
    HOST_HOME_RE.test(pathname) ||
    HOST_ROTATE_SECRET_RE.test(pathname) ||
    HOST_RE.test(pathname) ||
    HOST_INVITES_RE.test(pathname) ||
    HOST_MEMBER_RE.test(pathname) ||
    HOST_DESKTOP_CONTROL_RE.test(pathname) ||
    HOST_INVITE_ACCEPT_RE.test(pathname) ||
    HOST_INVITE_RE.test(pathname) ||
    pathname === ME_BOTS_PATH ||
    pathname === HOST_HEARTBEAT_PATH ||
    pathname === HOST_SELF_PATH ||
    pathname === HOST_NOTIFY_PATH
  );
}

export function createGatewayHostsRoutes(ctx: GatewayHostsRouteContext): GatewayHostsRequestHandler {
  const liveHost =
    ctx.liveHost ??
    (<T extends { id: string; status: "online" | "offline" }>(host: T): T => ({
      ...host,
      status: ctx.hostOnline(host.id) ? "online" : "offline",
    }));
  const entryPublicBase = (): string =>
    typeof ctx.entryPublicBase === "function" ? ctx.entryPublicBase() : ctx.entryPublicBase;

  return async (req, res, url, pathname, method) => {
    const normalizedPath = (pathname || url.pathname).replace(/\/+$/, "") || "/";
    if (!isHostsRoutePath(normalizedPath)) return false;

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) ctx.assertSameOrigin(req);

    // ---- Admin host console ----
    if (method === "GET" && normalizedPath === ADMIN_HOSTS_PATH) {
      ctx.accounts.requireAdmin(req.headers.cookie);
      ctx.sendJson(res, 200, { hosts: ctx.hosts.adminList().map(liveHost) });
      return true;
    }
    const adminHostEnter = ADMIN_HOST_ENTER_RE.exec(normalizedPath);
    if (method === "GET" && adminHostEnter) {
      const actor = ctx.accounts.requireAdmin(req.headers.cookie);
      if (!isGlobalAdminUser(actor)) {
        throw new HttpError(403, "ADMIN_ONLY", "只有全局 admin 管理员可以进入其他电脑");
      }
      const hostId = decodeURIComponent(adminHostEnter[1]!);
      const host = ctx.hosts.adminList().map(liveHost).find((item) => item.id === hostId);
      if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
      if (!ctx.hostOnline(hostId)) throw new HttpError(409, "HOST_OFFLINE", "电脑当前离线，无法进入");
      const entryBase = entryPublicBase();
      if (!entryBase) {
        throw new HttpError(503, "ENTRY_NOT_CONFIGURED", "用户入口地址未配置，无法进入电脑");
      }
      await ctx.recordAudit(req, {
        action: "host.admin_enter",
        actorUserId: actor.id,
        actorName: actor.name,
        targetType: "host",
        targetId: hostId,
        detail: { name: host.name, ownerUserId: host.ownerUserId },
      });
      res.writeHead(302, {
        Location: entryBase + "/",
        "Set-Cookie": ctx.entryHostCookie(req, hostId),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return true;
    }

    // ---- Host list / registration ----
    if (method === "GET" && normalizedPath === HOSTS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, {
        hosts: ctx.hosts.listHosts(user.id).map(liveHost),
        homeHostId: ctx.hosts.homeHostId(user.id),
      });
      return true;
    }
    if (method === "POST" && normalizedPath === HOSTS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.hostRegisterLimiter.consume(user.id);
      if (ctx.hosts.ownedHostCount(user.id) >= ctx.maxHostsPerUser) {
        throw new HttpError(
          409,
          "HOST_LIMIT_REACHED",
          `每个账号最多可注册 ${ctx.maxHostsPerUser} 台电脑`,
        );
      }
      const body = await ctx.readJson(req);
      const result = await ctx.hosts.registerHost(user.id, {
        ...(typeof body.id === "string" ? { id: body.id } : {}),
        name: ctx.requireString(body.name, "name", 80),
        ...(typeof body.platform === "string" ? { platform: body.platform } : {}),
        ...(typeof body.version === "string" ? { version: body.version } : {}),
        ...(typeof body.endpoint === "string" ? { endpoint: body.endpoint } : {}),
        ...(body.makeHome === true ? { makeHome: true } : {}),
      });
      await ctx.recordAudit(req, {
        action: "host.register",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host",
        targetId: result.host.id,
        detail: { name: result.host.name, platform: result.host.platform },
      });
      ctx.sendJson(res, 201, result);
      return true;
    }

    // ---- Host outbound heartbeat / notify / self ----
    if (method === "POST" && normalizedPath === HOST_HEARTBEAT_PATH) {
      const hostId = ctx.requireString(req.headers["x-host-id"], "x-host-id", 128);
      const secret = ctx.requireString(req.headers["x-host-secret"], "x-host-secret", 256);
      const body: Record<string, unknown> = await ctx.readJson(req).catch(() => ({}));
      const transport =
        body.transport !== undefined || body.channels !== undefined
          ? { transport: body.transport, channels: body.channels }
          : undefined;
      await ctx.hosts.heartbeat(hostId, secret, body.bots, body.endpoint, transport);
      const host = ctx.hosts.hostSelf(hostId);
      ctx.sendJson(res, 200, { ok: true, host: host ? liveHost(host) : host });
      return true;
    }
    if (method === "POST" && normalizedPath === HOST_NOTIFY_PATH) {
      const host = ctx.verifyHostRequest(req);
      ctx.hostNotifyLimiter.consume(host.id);
      const body = await ctx.readJson(req);
      const title = ctx.requireString(body.title, "title", 120);
      const text = ctx.requireString(body.body, "body", 400);
      const members = new Set(ctx.hosts.memberUserIds(host.id));
      const requested = Array.isArray(body.userIds)
        ? body.userIds.filter((item): item is string => typeof item === "string" && item.length > 0)
        : typeof body.ownerUserId === "string" && body.ownerUserId
          ? [body.ownerUserId]
          : [];
      const userIds = [...new Set(requested)].slice(0, 20);
      if (userIds.some((userId) => !members.has(userId))) {
        throw new HttpError(403, "FORBIDDEN", "只能通知该电脑的成员");
      }
      const result = await ctx.push.notifyUsers(userIds, {
        title,
        body: text,
        ...(typeof body.url === "string" && body.url.startsWith("/")
          ? { url: body.url.slice(0, 500) }
          : {}),
        ...(typeof body.tag === "string" && body.tag ? { tag: body.tag.slice(0, 120) } : {}),
      });
      ctx.sendJson(res, 200, { ok: true, ...result });
      return true;
    }
    if (method === "GET" && normalizedPath === HOST_SELF_PATH) {
      const hostId = ctx.requireString(req.headers["x-host-id"], "x-host-id", 128);
      const secret = ctx.requireString(req.headers["x-host-secret"], "x-host-secret", 256);
      ctx.hosts.verifyHostSecret(hostId, secret);
      const host = ctx.hosts.hostSelf(hostId);
      if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
      ctx.sendJson(res, 200, { host: liveHost(host) });
      return true;
    }
    if (method === "GET" && normalizedPath === ME_BOTS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { hosts: ctx.hosts.botsForUser(user.id).map(liveHost) });
      return true;
    }

    // ---- Invites ----
    const hostInviteRevoke = HOST_INVITE_RE.exec(normalizedPath);
    if (method === "DELETE" && hostInviteRevoke) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const inviteId = decodeURIComponent(hostInviteRevoke[1]!);
      const invite = await ctx.hosts.revokeInvite(user.id, inviteId);
      await ctx.recordAudit(req, {
        action: "host.invite_revoke",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host_invite",
        targetId: inviteId,
        detail: { hostId: invite.hostId },
      });
      ctx.sendJson(res, 200, { invite });
      return true;
    }
    const hostInviteAccept = HOST_INVITE_ACCEPT_RE.exec(normalizedPath);
    if (method === "POST" && hostInviteAccept) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const inviteId = decodeURIComponent(hostInviteAccept[1]!);
      const host = await ctx.hosts.acceptInvite(user.id, inviteId);
      await ctx.recordAudit(req, {
        action: "host.invite_accept",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host",
        targetId: host.id,
        detail: { role: host.role },
      });
      ctx.sendJson(res, 200, { host });
      return true;
    }

    // ---- Home / rotate-secret ----
    const hostHome = HOST_HOME_RE.exec(normalizedPath);
    if (method === "POST" && hostHome) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const hostId = decodeURIComponent(hostHome[1]!);
      const host = await ctx.hosts.setHomeHost(user.id, hostId);
      ctx.presence.evaluate(user.id);
      await ctx.recordAudit(req, {
        action: "host.set_home",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host",
        targetId: hostId,
      });
      ctx.sendJson(res, 200, { host: liveHost(host), homeHostId: hostId });
      return true;
    }
    const hostRotate = HOST_ROTATE_SECRET_RE.exec(normalizedPath);
    if (method === "POST" && hostRotate) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const hostId = decodeURIComponent(hostRotate[1]!);
      const result = await ctx.hosts.rotateHostSecret(user.id, hostId);
      ctx.teardownHost(hostId, "host secret rotated");
      await ctx.recordAudit(req, {
        action: "host.rotate_secret",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host",
        targetId: hostId,
      });
      ctx.sendJson(res, 200, { host: liveHost(result.host), hostSecret: result.hostSecret });
      return true;
    }

    // ---- Single host ----
    const hostMatch = HOST_RE.exec(normalizedPath);
    if (hostMatch) {
      const hostId = decodeURIComponent(hostMatch[1]!);
      if (method === "GET") {
        const user = ctx.accounts.requireUser(req.headers.cookie);
        ctx.sendJson(res, 200, { host: liveHost(ctx.hosts.getHostView(user.id, hostId)) });
        return true;
      }
      if (method === "PATCH") {
        const user = ctx.accounts.requireUser(req.headers.cookie);
        const body = await ctx.readJson(req);
        const host = await ctx.hosts.updateHost(user.id, hostId, {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.endpoint === "string" ? { endpoint: body.endpoint } : {}),
          ...(typeof body.version === "string" ? { version: body.version } : {}),
          ...(body.status === "online" || body.status === "offline" ? { status: body.status } : {}),
        });
        await ctx.recordAudit(req, {
          action: "host.update",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: hostId,
        });
        ctx.sendJson(res, 200, { host: liveHost(host) });
        return true;
      }
      if (method === "DELETE") {
        const user = ctx.accounts.requireUser(req.headers.cookie);
        const removedId = await ctx.hosts.removeHost(user.id, hostId);
        ctx.teardownHost(removedId, "host removed");
        await ctx.recordAudit(req, {
          action: "host.remove",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: hostId,
        });
        ctx.sendJson(res, 200, { ok: true });
        return true;
      }
    }

    // ---- Host invites ----
    const hostInvites = HOST_INVITES_RE.exec(normalizedPath);
    if (hostInvites && (method === "GET" || method === "POST")) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const hostId = decodeURIComponent(hostInvites[1]!);
      if (method === "GET") {
        ctx.sendJson(res, 200, { invites: await ctx.hosts.listInvites(user.id, hostId) });
        return true;
      }
      const body = await ctx.readJson(req);
      const invite = await ctx.hosts.invite(user.id, hostId, {
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(typeof body.expiresInMs === "number" ? { expiresInMs: body.expiresInMs } : {}),
      });
      await ctx.recordAudit(req, {
        action: "host.invite_create",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host_invite",
        targetId: invite.id,
        detail: { hostId, role: invite.role },
      });
      ctx.sendJson(res, 201, { invite });
      return true;
    }

    // ---- Host members ----
    const hostMember = HOST_MEMBER_RE.exec(normalizedPath);
    if (hostMember && (method === "PATCH" || method === "DELETE")) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const hostId = decodeURIComponent(hostMember[1]!);
      const targetId = decodeURIComponent(hostMember[2]!);
      if (method === "PATCH") {
        const body = await ctx.readJson(req);
        const host = await ctx.hosts.updateMemberRole(user.id, hostId, targetId, body.role);
        await ctx.recordAudit(req, {
          action: "host.member_role",
          actorUserId: user.id,
          actorName: user.name,
          targetType: "host",
          targetId: hostId,
          detail: { userId: targetId, role: String(body.role) },
        });
        ctx.sendJson(res, 200, { host });
        return true;
      }
      await ctx.hosts.removeMember(user.id, hostId, targetId);
      await ctx.recordAudit(req, {
        action: "host.member_remove",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host",
        targetId: hostId,
        detail: { userId: targetId },
      });
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- Desktop control user ----
    const hostDesktop = HOST_DESKTOP_CONTROL_RE.exec(normalizedPath);
    if (method === "POST" && hostDesktop) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const hostId = decodeURIComponent(hostDesktop[1]!);
      const body = await ctx.readJson(req);
      const targetId = ctx.requireString(body.userId, "userId", 128);
      const host = await ctx.hosts.setDesktopControlUser(user.id, hostId, targetId);
      await ctx.recordAudit(req, {
        action: "host.desktop_control",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "host",
        targetId: hostId,
        detail: { userId: targetId },
      });
      ctx.sendJson(res, 200, { host });
      return true;
    }

    return false;
  };
}

/** Convenience wrapper matching the accounts/social/DM route helper style. */
export function handleGatewayHostsRequest(
  ctx: GatewayHostsRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return createGatewayHostsRoutes(ctx)(req, res, url, pathname, method);
}
