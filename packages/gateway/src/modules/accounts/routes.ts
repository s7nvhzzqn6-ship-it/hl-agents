/**
 * Gateway account, authentication, session, privacy and push HTTP routes.
 *
 * Extracted from `server.ts` so the main (2025) and entry (2026) servers can
 * share the same handlers. Framework-free: reads/writes node:http request and
 * response objects through the small context passed by `server.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FriendPrivacyView, User, UserRole } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { AuditInput } from "../../audit.ts";

export type GatewayAccountsRouteScope = "main" | "entry";

export interface GatewayLoginResult {
  user: User;
  cookie: string;
  expiresAt: number;
}

export interface GatewayAccountsUserStoreView {
  list(): User[];
  changePassword(userId: string, oldPassword: string, newPassword: string): Promise<boolean>;
}

export interface GatewayAccountsSessionStoreView {
  listForUser(userId: string): Array<{ id: string; expiresAt: number }>;
  revoke(sessionId: string): Promise<unknown>;
  revokeAllForUser(userId: string): Promise<unknown>;
}

export interface GatewayAccountsView {
  readonly users: GatewayAccountsUserStoreView;
  readonly sessions: GatewayAccountsSessionStoreView;
  bootstrapOwner(token: string, username: string, password: string): Promise<User>;
  login(username: string, password: string): Promise<GatewayLoginResult>;
  logout(cookieHeader: string | undefined): Promise<void>;
  logoutCookie(): string;
  createUser(username: string, password: string, role: UserRole): Promise<User>;
  requireUser(cookieHeader: string | undefined): User;
  requireAdmin(cookieHeader: string | undefined): User;
  currentSessionId(cookieHeader: string | undefined): string | null;
  resetPassword(userId: string, password: string): Promise<void>;
  setRole(userId: string, role: UserRole): Promise<User>;
  deleteUser(userId: string): Promise<void>;
  user(id: string): User | undefined;
  renewSession?(cookieHeader: string | undefined): Promise<string | null>;
}

export interface GatewayAccountsPushView {
  status(userId: string): { publicKey: string; subscriptionCount: number };
  subscribe(
    userId: string,
    raw: unknown,
    userAgent?: string,
  ): Promise<{ publicKey: string; subscriptionCount: number }>;
  unsubscribe(
    userId: string,
    endpoint: string,
  ): Promise<{ publicKey: string; subscriptionCount: number }>;
  test(userId: string): Promise<{ sent: number; failed: number }>;
}

export interface GatewayAccountsSocialView {
  privacyOf(userId: string): FriendPrivacyView;
  updatePrivacy(userId: string, patch: Partial<FriendPrivacyView>): Promise<FriendPrivacyView>;
}

/** Result returned by the server's pre-delete cleanup hook (host cascade summary). */
export interface GatewayAccountsDeletionHostCleanup {
  touchedHostIds: readonly string[];
  deletedHostIds: readonly string[];
  affectedUserIds: readonly string[];
}

export interface GatewayAccountsRouteContext {
  accounts: GatewayAccountsView;
  social: GatewayAccountsSocialView;
  push: GatewayAccountsPushView;
  presence: {
    evaluate(userId: string): void;
  };
  /** Login rate limiting hook used when `/api/admin/login` rejects a non-admin username. */
  loginRateLimit: {
    key(req: IncomingMessage): string;
    check(key: string): void;
    fail(key: string): void;
  };
  /** Performs rate-limit checks, login, login-success/failure audit logging. */
  attemptLogin(req: IncomingMessage, username: string, password: string): Promise<GatewayLoginResult>;
  /** Audit hook bound to the request's client IP in `server.ts`. */
  recordAudit(req: IncomingMessage, input: Omit<AuditInput, "ip">): Promise<void> | void;
  /** Same-origin CSRF guard for mutating requests. */
  assertSameOrigin(req: IncomingMessage): void;
  /** HTTP helpers shared with the main/entry server. */
  sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string | string[]>,
  ): void;
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
  requireString(value: unknown, field: string, max?: number): string;
  /**
   * Side effects after a user revokes another of their sessions (server.ts
   * closes event streams, transport/tunnel connections and revokes signaling).
   */
  onSessionRevoked(userId: string): Promise<void> | void;
  /**
   * Side effects after an admin resets a user's password (server.ts revokes
   * host secrets, tears down hosts and closes transport/tunnel connections).
   */
  revokeUserAccess(userId: string): Promise<void> | void;
  /**
   * Cross-store user deletion cascade. `beforeDelete` runs before
   * `accounts.deleteUser` (events, hosts, social, dm and push cleanup) and
   * returns the host cleanup summary; `afterDelete` runs after
   * `accounts.deleteUser` (transport/tunnel disconnects, host teardown and
   * presence re-evaluation).
   */
  userDeletion: {
    beforeDelete(
      target: User,
    ):
      | Promise<GatewayAccountsDeletionHostCleanup | void>
      | GatewayAccountsDeletionHostCleanup
      | void;
    afterDelete(
      target: User,
      cleanup: GatewayAccountsDeletionHostCleanup | void,
    ): Promise<void> | void;
  };
}

export type GatewayAccountsRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  scope?: GatewayAccountsRouteScope,
) => Promise<boolean>;

const SESSION_DELETE_RE = /^\/api\/me\/sessions\/([^/]+)$/;
const RESET_PASSWORD_RE = /^\/api\/auth\/users\/([^/]+)\/reset-password$/;
const USER_RE = /^\/api\/auth\/users\/([^/]+)$/;

const MAIN_EXACT_PATHS = new Set<string>([
  "/api/bootstrap",
  "/api/admin/login",
  "/api/auth/login",
  "/api/auth/change-password",
  "/api/auth/logout",
  "/api/auth/me",
  "/api/me/sessions",
  "/api/auth/users",
  "/api/me/privacy",
  "/api/push/status",
]);

function isMainAccountsPath(pathname: string): boolean {
  return (
    MAIN_EXACT_PATHS.has(pathname) ||
    SESSION_DELETE_RE.test(pathname) ||
    RESET_PASSWORD_RE.test(pathname) ||
    USER_RE.test(pathname)
  );
}

function requireRole(value: unknown): UserRole {
  if (value !== "owner" && value !== "admin" && value !== "member" && value !== "viewer") {
    throw new HttpError(422, "INVALID_ROLE", "角色无效");
  }
  return value;
}

function sendNoContent(res: ServerResponse, status = 204): void {
  res.writeHead(status, { "Cache-Control": "no-store" });
  res.end();
}

/** Paths that must not slide/renew the session cookie (mirrors server.ts skipRenew). */
export function shouldSkipAccountsSessionRenew(pathname: string): boolean {
  return (
    pathname === "/api/auth/login" ||
    pathname === "/api/admin/login" ||
    pathname === "/api/auth/logout" ||
    pathname === "/api/auth/change-password" ||
    pathname === "/api/bootstrap" ||
    RESET_PASSWORD_RE.test(pathname)
  );
}

/** Shared sliding-session renewal helper (no-op when session is not renewed). */
export async function renewAccountsSession(
  ctx: Pick<GatewayAccountsRouteContext, "accounts">,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.accounts.renewSession) return;
  try {
    const renewed = await ctx.accounts.renewSession(req.headers.cookie);
    if (renewed && !res.headersSent) res.setHeader("Set-Cookie", renewed);
  } catch {
    // Renewal failures must not break the request.
  }
}

export function createGatewayAccountsRoutes(ctx: GatewayAccountsRouteContext): GatewayAccountsRequestHandler {
  return async (req, res, url, pathname, method, scope = "main") => {
    const normalizedPath = (pathname || url.pathname).replace(/\/+$/, "") || "/";
    const isEntryPush = scope === "entry" && normalizedPath.startsWith("/api/push/");
    const isMain = scope === "main" && isMainAccountsPath(normalizedPath);
    if (!isEntryPush && !isMain) return false;

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) ctx.assertSameOrigin(req);

    // Entry server routes all /api/push/* requests through its own authenticated block.
    if (scope === "entry" && isEntryPush) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      await renewAccountsSession(ctx, req, res);

      if (method === "GET" && normalizedPath === "/api/push/status") {
        ctx.sendJson(res, 200, { ok: true, ...ctx.push.status(user.id) });
        return true;
      }
      if (method === "POST" && normalizedPath === "/api/push/subscribe") {
        const body = await ctx.readJson(req);
        if (!body.subscription || typeof body.subscription !== "object") {
          throw new HttpError(422, "INVALID_PUSH_SUBSCRIPTION", "subscription object is required");
        }
        try {
          const status = await ctx.push.subscribe(
            user.id,
            body.subscription,
            typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
          );
          ctx.sendJson(res, 200, { ok: true, ...status });
        } catch (error) {
          if (error instanceof Error && error.message === "INVALID_PUSH_SUBSCRIPTION") {
            throw new HttpError(422, "INVALID_PUSH_SUBSCRIPTION", "invalid push subscription");
          }
          throw error;
        }
        return true;
      }
      if (method === "POST" && normalizedPath === "/api/push/unsubscribe") {
        const body = await ctx.readJson(req);
        const endpoint = ctx.requireString(body.endpoint, "endpoint", 4096).trim();
        ctx.sendJson(res, 200, { ok: true, ...(await ctx.push.unsubscribe(user.id, endpoint)) });
        return true;
      }
      if (method === "POST" && normalizedPath === "/api/push/test") {
        const result = await ctx.push.test(user.id);
        ctx.sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      throw new HttpError(404, "NOT_FOUND", "接口不存在");
    }

    // ---- 账号认证 ----
    if (method === "POST" && normalizedPath === "/api/bootstrap") {
      const body = await ctx.readJson(req);
      const token = ctx.requireString(body.token, "token", 128);
      const username = ctx.requireString(body.username, "username", 64);
      const password = ctx.requireString(body.password, "password", 256);
      await ctx.accounts.bootstrapOwner(token, username, password);
      const login = await ctx.accounts.login(username, password);
      ctx.sendJson(
        res,
        200,
        { user: login.user, expiresAt: login.expiresAt },
        { "Set-Cookie": login.cookie },
      );
      return true;
    }

    // 后台管理入口：只允许名为 admin 的管理员账号登录；普通用户仍走 /api/auth/login（Bot 界面/好友）
    if (method === "POST" && normalizedPath === "/api/admin/login") {
      const body = await ctx.readJson(req);
      const username = ctx.requireString(body.username, "username", 64).trim();
      const password = ctx.requireString(body.password, "password", 256);
      if (username.toLowerCase() !== "admin") {
        const key = ctx.loginRateLimit.key(req);
        ctx.loginRateLimit.check(key);
        ctx.loginRateLimit.fail(key);
        throw new HttpError(403, "ADMIN_ONLY", "只有 admin 可以登录管理后台");
      }
      const result = await ctx.attemptLogin(req, username, password);
      if (
        result.user.name.toLowerCase() !== "admin" ||
        (result.user.role !== "owner" && result.user.role !== "admin")
      ) {
        await ctx.accounts.logout(result.cookie);
        throw new HttpError(403, "ADMIN_ONLY", "只有 admin 可以登录管理后台");
      }
      ctx.sendJson(
        res,
        200,
        { user: result.user, expiresAt: result.expiresAt },
        { "Set-Cookie": result.cookie },
      );
      return true;
    }

    if (method === "POST" && normalizedPath === "/api/auth/login") {
      const body = await ctx.readJson(req);
      const result = await ctx.attemptLogin(
        req,
        ctx.requireString(body.username, "username", 64),
        ctx.requireString(body.password, "password", 256),
      );
      ctx.sendJson(
        res,
        200,
        { user: result.user, expiresAt: result.expiresAt },
        { "Set-Cookie": result.cookie },
      );
      return true;
    }

    if (method === "POST" && normalizedPath === "/api/auth/change-password") {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const body = await ctx.readJson(req);
      const oldPassword = ctx.requireString(body.oldPassword, "oldPassword", 256);
      const newPassword = ctx.requireString(body.newPassword, "newPassword", 256);
      if (newPassword.length < 6) throw new HttpError(422, "WEAK_PASSWORD", "密码至少 6 位");
      const ok = await ctx.accounts.users.changePassword(user.id, oldPassword, newPassword);
      if (!ok) throw new HttpError(401, "INVALID_CREDENTIALS", "原密码错误");
      await ctx.accounts.sessions.revokeAllForUser(user.id);
      await ctx.recordAudit(req, {
        action: "auth.change_password",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "user",
        targetId: user.id,
      });
      ctx.sendJson(res, 200, { ok: true }, { "Set-Cookie": ctx.accounts.logoutCookie() });
      return true;
    }

    if (method === "POST" && normalizedPath === "/api/auth/logout") {
      let actor: User | null = null;
      try {
        actor = ctx.accounts.requireUser(req.headers.cookie);
      } catch {
        actor = null;
      }
      await ctx.accounts.logout(req.headers.cookie);
      if (actor) {
        await ctx.recordAudit(req, {
          action: "auth.logout",
          actorUserId: actor.id,
          actorName: actor.name,
          targetType: "user",
          targetId: actor.id,
        });
      }
      ctx.sendJson(res, 200, { ok: true }, { "Set-Cookie": ctx.accounts.logoutCookie() });
      return true;
    }

    if (method === "GET" && normalizedPath === "/api/auth/me") {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { user, privacy: ctx.social.privacyOf(user.id) });
      return true;
    }

    if (method === "GET" && normalizedPath === "/api/me/sessions") {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const currentId = ctx.accounts.currentSessionId(req.headers.cookie);
      const sessions = ctx.accounts.sessions.listForUser(user.id).map((session) => ({
        id: session.id,
        expiresAt: session.expiresAt,
        current: session.id === currentId,
      }));
      ctx.sendJson(res, 200, { sessions });
      return true;
    }

    const mySessionMatch = SESSION_DELETE_RE.exec(normalizedPath);
    if (method === "DELETE" && mySessionMatch) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const sessionId = decodeURIComponent(mySessionMatch[1]!);
      if (sessionId === ctx.accounts.currentSessionId(req.headers.cookie)) {
        throw new HttpError(409, "CURRENT_SESSION", "当前设备会话请使用退出登录");
      }
      const owned = ctx.accounts.sessions
        .listForUser(user.id)
        .some((session) => session.id === sessionId);
      if (!owned) throw new HttpError(404, "SESSION_NOT_FOUND", "会话不存在或已过期");
      await ctx.accounts.sessions.revoke(sessionId);
      await ctx.recordAudit(req, {
        action: "auth.session_revoked",
        actorUserId: user.id,
        actorName: user.name,
        targetType: "session",
        targetId: sessionId,
      });
      // 该用户的长连接无法区分会话，统一断开后由有效设备自动重连；被撤销设备将无法再认证
      await ctx.onSessionRevoked(user.id);
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }

    if (method === "GET" && normalizedPath === "/api/auth/users") {
      ctx.accounts.requireAdmin(req.headers.cookie);
      ctx.sendJson(res, 200, { users: ctx.accounts.users.list() });
      return true;
    }

    if (method === "POST" && normalizedPath === "/api/auth/users") {
      const actor = ctx.accounts.requireAdmin(req.headers.cookie);
      const body = await ctx.readJson(req);
      const username =
        typeof body.username === "string"
          ? body.username
          : ctx.requireString(body.name, "username", 64);
      const user = await ctx.accounts.createUser(
        username,
        ctx.requireString(body.password, "password", 256),
        requireRole(body.role ?? "member"),
      );
      await ctx.recordAudit(req, {
        action: "user.create",
        actorUserId: actor.id,
        actorName: actor.name,
        targetType: "user",
        targetId: user.id,
        detail: { username: user.name, role: user.role },
      });
      ctx.sendJson(res, 201, { user });
      return true;
    }

    const resetMatch = RESET_PASSWORD_RE.exec(normalizedPath);
    if (method === "POST" && resetMatch) {
      const actor = ctx.accounts.requireAdmin(req.headers.cookie);
      const body = await ctx.readJson(req);
      const targetId = decodeURIComponent(resetMatch[1]!);
      await ctx.accounts.resetPassword(targetId, ctx.requireString(body.password, "password", 256));
      await ctx.revokeUserAccess(targetId);
      await ctx.recordAudit(req, {
        action: "user.password_reset",
        actorUserId: actor.id,
        actorName: actor.name,
        targetType: "user",
        targetId,
      });
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }

    const userMatch = USER_RE.exec(normalizedPath);
    if (userMatch) {
      const targetId = decodeURIComponent(userMatch[1]!);
      if (method === "PATCH") {
        const actor = ctx.accounts.requireAdmin(req.headers.cookie);
        const body = await ctx.readJson(req);
        if (body.role !== undefined) {
          await ctx.accounts.setRole(targetId, requireRole(body.role));
          await ctx.recordAudit(req, {
            action: "user.role_change",
            actorUserId: actor.id,
            actorName: actor.name,
            targetType: "user",
            targetId,
            detail: { role: String(body.role) },
          });
        }
        if (body.password !== undefined) {
          await ctx.accounts.resetPassword(targetId, ctx.requireString(body.password, "password", 256));
          await ctx.revokeUserAccess(targetId);
          await ctx.recordAudit(req, {
            action: "user.password_reset",
            actorUserId: actor.id,
            actorName: actor.name,
            targetType: "user",
            targetId,
          });
        }
        ctx.sendJson(res, 200, { user: ctx.accounts.user(targetId) });
        return true;
      }
      if (method === "DELETE") {
        const actor = ctx.accounts.requireAdmin(req.headers.cookie);
        const target = ctx.accounts.user(targetId);
        if (!target) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
        if (target.role === "owner") throw new HttpError(409, "CANNOT_DELETE", "不能删除 owner 账号");
        const cleanup = await ctx.userDeletion.beforeDelete(target);
        await ctx.accounts.deleteUser(targetId);
        await ctx.userDeletion.afterDelete(target, cleanup);
        await ctx.recordAudit(req, {
          action: "user.delete",
          actorUserId: actor.id,
          actorName: actor.name,
          targetType: "user",
          targetId,
          detail: { username: target.name },
        });
        sendNoContent(res);
        return true;
      }
    }

    // ---- 隐私与推送 ----
    if (method === "GET" && normalizedPath === "/api/me/privacy") {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { privacy: ctx.social.privacyOf(user.id) });
      return true;
    }

    if (method === "GET" && normalizedPath === "/api/push/status") {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { ok: true, ...ctx.push.status(user.id) });
      return true;
    }

    if (method === "PATCH" && normalizedPath === "/api/me/privacy") {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const body = await ctx.readJson(req);
      const privacy = await ctx.social.updatePrivacy(user.id, {
        ...(body.searchableByHandle !== undefined
          ? { searchableByHandle: body.searchableByHandle as boolean }
          : {}),
        ...(body.requestPolicy !== undefined
          ? { requestPolicy: body.requestPolicy as never }
          : {}),
        ...(body.showOnline !== undefined ? { showOnline: body.showOnline as boolean } : {}),
      });
      // 隐私切换立即重算对外可见在线态并通知好友（关闭后好友端圆点同步熄灭）
      ctx.presence.evaluate(user.id);
      ctx.sendJson(res, 200, { privacy });
      return true;
    }

    return false;
  };
}

/** Convenience wrapper matching the transport routes helper style. */
export function handleGatewayAccountsRequest(
  ctx: GatewayAccountsRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  scope: GatewayAccountsRouteScope = "main",
): Promise<boolean> {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return createGatewayAccountsRoutes(ctx)(req, res, url, pathname, method, scope);
}
