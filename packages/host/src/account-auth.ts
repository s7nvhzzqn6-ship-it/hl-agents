/**
 * 用户名密码认证服务：组合现有 Auth（token 模式）+ UserStore/SessionStore。
 *
 * 两种模式：
 * - 独立模式（未配置 Gateway）：沿用本地用户/会话，bootstrap HMAC cookie 仍可用；
 * - Gateway 统一账号模式（配置了 Gateway 地址）：账号由 Gateway 统一管理，
 *   Host 只接受 Gateway 会话 cookie `hl_gw_session`，登录/登出都代理到 Gateway。
 *
 * 兼容策略：
 * - 独立模式下，现有 HMAC cookie（bootstrap/桌面端）继续有效 → anonymous owner；
 * - 独立模式下，登录 API 签发 Session token cookie → 具体 User + 角色；
 * - Gateway 模式下，本地账号/bootstrap cookie 一律不受理，避免绕过统一账号。
 */
import type { Principal, User, UserRole } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import { SessionStore, UserStore } from "@hl/domain-auth";
import type { Auth, AuthService } from "./auth.ts";

const SESSION_COOKIE = "hl_session";
export const GATEWAY_SESSION_COOKIE = "hl_gw_session";
const ROLE_RANK: Record<UserRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };

/** Gateway 会话在 Host 侧的校验缓存时长；短时间内多次请求共用一次 Gateway 校验 */
const GATEWAY_CACHE_TTL_MS = 20_000;
const GATEWAY_NEGATIVE_TTL_MS = 3_000;
/** Gateway 短暂不可达时的离线宽限：保留最近一次校验通过的身份，超时后要求重新校验 */
const GATEWAY_OFFLINE_GRACE_MS = 10 * 60_000;
const GATEWAY_TIMEOUT_MS = 5_000;
const GATEWAY_RETRY_MS = 5_000;

/** 敏感操作所需的最低角色 */
const ACTION_MIN_ROLE: Record<string, UserRole> = {
  "user:manage": "admin",
  "node:manage": "admin",
  "vault:write": "member",
  "bot:write": "member",
};

export interface GatewayAuthOptions {
  /** Gateway 根地址（如 https://111.228.50.55:2025） */
  url: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  offlineGraceMs?: number;
  timeoutMs?: number;
  /** 首次识别到某个 Gateway 用户时回调（迁移旧本地同名账号数据 / 自动绑定 Host） */
  onUser?: (user: User, context: { cookie: string }) => Promise<void> | void;
  /** 每次 Gateway 登录成功时回调（如 Host 凭证被重置后重新领取 secret） */
  onLogin?: (user: User, context: { cookie: string }) => Promise<void> | void;
}

export interface AccountAuthOptions {
  token: Auth;
  users: UserStore;
  sessions: SessionStore;
  /** 配置后进入 Gateway 统一账号模式 */
  gateway?: GatewayAuthOptions;
  /** 会话有效期（毫秒），默认 30 天 */
  sessionTtlMs?: number;
  /** HTTPS 公网访问时为会话 cookie 增加 Secure（布尔或动态判定） */
  secure?: boolean | (() => boolean);
}

interface GatewayCacheEntry {
  user: User | null;
  fetchedAt: number;
  /** 最近一次由 Gateway 确认有效的时刻，用于离线宽限判断 */
  lastVerifiedAt: number;
  /** 缓存下次需要重新校验的时间 */
  expiresAt: number;
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const prefix = name + "=";
  const part = cookieHeader
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix));
  const value = part ? part.slice(prefix.length) : "";
  return value || null;
}

function readSetCookieToken(headers: Headers, name: string): string | null {
  const values =
    typeof (headers as { getSetCookie?: () => string[] }).getSetCookie === "function"
      ? (headers as { getSetCookie: () => string[] }).getSetCookie()
      : [headers.get("set-cookie") ?? ""];
  for (const raw of values) {
    for (const part of raw.split(/,(?=\s*[A-Za-z0-9_.-]+=)/)) {
      const trimmed = part.trim();
      if (!trimmed.startsWith(name + "=")) continue;
      const token = trimmed.slice(name.length + 1).split(";")[0]?.trim();
      if (token) return token;
    }
  }
  return null;
}

export class AccountAuthService implements AuthService {
  private readonly token: Auth;
  readonly users: UserStore;
  readonly sessions: SessionStore;
  private readonly gateway?: GatewayAuthOptions;
  private readonly sessionTtlMs: number;
  private readonly secure: boolean | (() => boolean);
  private readonly gatewayCache = new Map<string, GatewayCacheEntry>();
  private readonly gatewayInflight = new Map<string, Promise<void>>();
  private readonly gatewayNotified = new Set<string>();

  constructor(options: AccountAuthOptions) {
    this.token = options.token;
    this.users = options.users;
    this.sessions = options.sessions;
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    this.secure = options.secure ?? false;
    this.gateway = options.gateway?.url.trim()
      ? { ...options.gateway, url: options.gateway.url.trim().replace(/\/+$/, "") }
      : undefined;
  }

  private isSecure(): boolean {
    return typeof this.secure === "function" ? this.secure() : this.secure;
  }

  /** 是否运行在 Gateway 统一账号模式（账号只存在 Gateway，Host 不再提供本地用户管理） */
  get gatewayMode(): boolean {
    return Boolean(this.gateway);
  }

  /** 服务启动后注入用户首次识别回调（迁移旧数据 / 自动绑定 Host，需要 Host 资源就绪） */
  setGatewayUserHook(hook: (user: User, context: { cookie: string }) => Promise<void> | void): void {
    if (this.gateway) this.gateway.onUser = hook;
  }

  setGatewayLoginHook(hook: (user: User, context: { cookie: string }) => Promise<void> | void): void {
    if (this.gateway) this.gateway.onLogin = hook;
  }

  /** 密码重置/会话撤销通知到达时，立刻清掉该用户在 Host 侧的会话校验缓存 */
  invalidateGatewayUser(userId: string): void {
    const now = Date.now();
    for (const [token, entry] of this.gatewayCache) {
      if (entry.user?.id !== userId) continue;
      this.gatewayCache.set(token, {
        user: null,
        fetchedAt: now,
        lastVerifiedAt: 0,
        expiresAt: now + GATEWAY_NEGATIVE_TTL_MS,
      });
    }
  }

  async init(): Promise<void> {
    await this.users.load();
    await this.sessions.load();
  }

  // ---- 委托给现有 Auth（行为不变）----
  addAllowedHost(host: string): void { this.token.addAllowedHost(host); }
  issuePairing(): { token: string; expiresAt: number } { return this.token.issuePairing(); }
  bootstrapUrl(port: number): string { return this.token.bootstrapUrl(port); }
  verifyBootstrap(code: string | null): boolean { return this.token.verifyBootstrap(code); }
  cookieHeader(): string { return this.token.cookieHeader(); }
  logoutCookie(): string {
    if (this.gateway) {
      // 统一账号模式：清除 Gateway 会话 cookie；旧的本地 cookie 不再参与认证
      return `${GATEWAY_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${this.isSecure() ? "; Secure" : ""}`;
    }
    // 同时清除 token cookie 与 session cookie
    return (
      this.token.logoutCookie() +
      "; " +
      `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${this.isSecure() ? "; Secure" : ""}`
    );
  }
  hostAllowed(hostHeader: string | undefined): boolean { return this.token.hostAllowed(hostHeader); }
  originAllowed(origin: string | undefined): boolean { return this.token.originAllowed(origin); }

  /** 每请求认证预热：Gateway 模式下异步向 Gateway 校验会话（有缓存与并发合并） */
  async prepare(cookieHeader: string | undefined): Promise<void> {
    if (!this.gateway) return;
    const token = readCookie(cookieHeader, GATEWAY_SESSION_COOKIE);
    if (!token) return;
    const entry = this.gatewayCache.get(token);
    if (entry && entry.expiresAt > Date.now()) return;
    const pending = this.gatewayInflight.get(token);
    if (pending) {
      await pending;
      return;
    }
    const job = this.refreshGatewaySession(token).finally(() => {
      this.gatewayInflight.delete(token);
    });
    this.gatewayInflight.set(token, job);
    await job;
  }

  private gatewayPrincipal(cookieHeader: string | undefined): Principal | null {
    if (!this.gateway) return null;
    const token = readCookie(cookieHeader, GATEWAY_SESSION_COOKIE);
    if (!token) return null;
    const entry = this.gatewayCache.get(token);
    if (!entry?.user) return null;
    const grace = this.gateway.offlineGraceMs ?? GATEWAY_OFFLINE_GRACE_MS;
    if (entry.lastVerifiedAt > 0 && Date.now() - entry.lastVerifiedAt > grace) return null;
    return { kind: "user", userId: entry.user.id, role: entry.user.role };
  }

  private async notifyGatewayUser(user: User, cookie: string): Promise<void> {
    if (!this.gateway?.onUser) return;
    if (this.gatewayNotified.has(user.id)) return;
    this.gatewayNotified.add(user.id);
    try {
      await this.gateway.onUser(user, { cookie });
    } catch {
      // 迁移失败不阻塞登录；下次重新校验/登录时会再次尝试
      this.gatewayNotified.delete(user.id);
    }
  }

  private gatewayFetch(): typeof fetch {
    return this.gateway?.fetchImpl ?? fetch;
  }

  private gatewayBaseUrl(): string {
    return this.gateway?.url ?? "";
  }

  private async refreshGatewaySession(token: string): Promise<void> {
    const gateway = this.gateway;
    if (!gateway) return;
    const now = Date.now();
    const previous = this.gatewayCache.get(token);
    const ttl = gateway.cacheTtlMs ?? GATEWAY_CACHE_TTL_MS;
    try {
      const res = await this.gatewayFetch()(this.gatewayBaseUrl() + "/api/auth/me", {
        method: "GET",
        headers: { cookie: `${GATEWAY_SESSION_COOKIE}=${token}` },
        signal: AbortSignal.timeout(gateway.timeoutMs ?? GATEWAY_TIMEOUT_MS),
      });
      if (res.ok) {
        const payload = (await res.json().catch(() => null)) as { user?: User } | null;
        const user = payload?.user;
        if (user && typeof user.id === "string" && typeof user.name === "string" && typeof user.role === "string") {
          const entry: GatewayCacheEntry = {
            user,
            fetchedAt: now,
            lastVerifiedAt: now,
            expiresAt: now + ttl,
          };
          this.gatewayCache.set(token, entry);
          await this.notifyGatewayUser(user, `${GATEWAY_SESSION_COOKIE}=${token}`);
          return;
        }
      }
      if (res.status === 401 || res.status === 403) {
        // 会话失效/被撤销：立即失效，并短时间内避免重复请求 Gateway
        this.gatewayCache.set(token, {
          user: null,
          fetchedAt: now,
          lastVerifiedAt: 0,
          expiresAt: now + GATEWAY_NEGATIVE_TTL_MS,
        });
        return;
      }
      this.keepGatewaySessionOnError(token, previous, now, gateway);
    } catch {
      this.keepGatewaySessionOnError(token, previous, now, gateway);
    }
  }

  private keepGatewaySessionOnError(
    token: string,
    previous: GatewayCacheEntry | undefined,
    now: number,
    gateway: GatewayAuthOptions,
  ): void {
    const grace = gateway.offlineGraceMs ?? GATEWAY_OFFLINE_GRACE_MS;
    if (previous?.user && now - previous.lastVerifiedAt <= grace) {
      // Gateway 暂时不可达：保留最近一次确认的身份，短暂重试
      this.gatewayCache.set(token, {
        ...previous,
        expiresAt: now + GATEWAY_RETRY_MS,
      });
      return;
    }
    this.gatewayCache.set(token, {
      user: null,
      fetchedAt: now,
      lastVerifiedAt: 0,
      expiresAt: now + GATEWAY_NEGATIVE_TTL_MS,
    });
  }

  private gatewaySessionCookieHeader(token: string): string {
    return [
      `${GATEWAY_SESSION_COOKIE}=${token}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`,
      ...(this.isSecure() ? ["Secure"] : []),
    ].join("; ");
  }

  /** 同时接受 HMAC cookie 与有效的 Session token cookie（必须校验会话未过期/未撤销） */
  isAuthorized(cookieHeader: string | undefined): boolean {
    if (this.gateway) return this.gatewayPrincipal(cookieHeader) !== null;
    if (this.token.isAuthorized(cookieHeader)) return true;
    const token = this.sessionToken(cookieHeader);
    return token !== null && this.sessions.resolve(token) !== null;
  }

  private sessionToken(cookieHeader: string | undefined): string | null {
    if (!cookieHeader) return null;
    const part = cookieHeader.split(";").map((p) => p.trim()).find((p) => p.startsWith(`${SESSION_COOKIE}=`));
    return part ? part.slice(SESSION_COOKIE.length + 1) : null;
  }

  /** 签发 Session cookie（登录成功时调用） */
  sessionCookieHeader(token: string): string {
    return [
      `${SESSION_COOKIE}=${token}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/",
      `Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`,
      ...(this.isSecure() ? ["Secure"] : []),
    ].join("; ");
  }

  /** 优先 Session token → 具体 User；回退 HMAC → anonymous owner */
  authenticate(cookieHeader: string | undefined): Principal | null {
    if (this.gateway) return this.gatewayPrincipal(cookieHeader);
    const sessionToken = this.sessionToken(cookieHeader);
    if (sessionToken) {
      const session = this.sessions.resolve(sessionToken);
      if (session) {
        const user = this.users.get(session.userId);
        if (user) return { kind: "user", userId: user.id, role: user.role };
      }
    }
    if (this.token.isAuthorized(cookieHeader)) return { kind: "anonymous", userId: "owner", role: "owner" };
    return null;
  }

  /** 角色授权：匿名 owner 全放行；用户按角色等级 */
  authorize(principal: Principal | null, action: string): boolean {
    if (!principal) return false;
    if (principal.kind === "anonymous") return true; // 兼容单用户模式
    const required = ACTION_MIN_ROLE[action];
    if (!required) return true; // 未定义 action 默认放行（认证即可）
    const role = principal.role ?? "viewer";
    return ROLE_RANK[role] <= ROLE_RANK[required];
  }

  /** 登录：Gateway 模式代理到 Gateway；独立模式校验本地用户名密码并建 Session */
  async login(
    username: string,
    password: string,
  ): Promise<{ user: User; cookie: string; expiresAt: number } | { reason: "LOCKED" | "BAD" }> {
    if (this.gateway) {
      const gateway = this.gateway;
      let res: Response;
      try {
        res = await this.gatewayFetch()(this.gatewayBaseUrl() + "/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
          signal: AbortSignal.timeout(gateway.timeoutMs ?? GATEWAY_TIMEOUT_MS),
        });
      } catch {
        throw new HttpError(502, "GATEWAY_UNREACHABLE", "Gateway 不可达，无法登录，请检查网络后重试");
      }
      const payload = (await res.json().catch(() => null)) as
        | { user?: User; expiresAt?: number; error?: { code?: string; message?: string } }
        | null;
      if (!res.ok || !payload?.user) {
        const code = payload?.error?.code ?? (res.status === 401 ? "INVALID_CREDENTIALS" : "GATEWAY_ERROR");
        const message = payload?.error?.message ?? "Gateway 登录失败";
        throw new HttpError(
          res.status >= 400 && res.status < 500 ? res.status : 502,
          code,
          message,
        );
      }
      const token = readSetCookieToken(res.headers, GATEWAY_SESSION_COOKIE);
      if (!token) {
        throw new HttpError(502, "GATEWAY_ERROR", "Gateway 未返回登录会话");
      }
      const user = payload.user;
      const now = Date.now();
      this.gatewayCache.set(token, {
        user,
        fetchedAt: now,
        lastVerifiedAt: now,
        expiresAt: now + (gateway.cacheTtlMs ?? GATEWAY_CACHE_TTL_MS),
      });
      const cookie = `${GATEWAY_SESSION_COOKIE}=${token}`;
      await this.notifyGatewayUser(user, cookie);
      try {
        await gateway.onLogin?.(user, { cookie });
      } catch {
        // 登录成功不因后续绑定/轮换失败而失败；下次登录会重试
      }
      return {
        user,
        cookie: this.gatewaySessionCookieHeader(token),
        expiresAt: typeof payload.expiresAt === "number" ? payload.expiresAt : now + this.sessionTtlMs,
      };
    }
    const result = await this.users.authenticate(username, password);
    if (!result.user) return { reason: result.reason ?? "BAD" };
    const session = await this.sessions.create(result.user.id, this.sessionTtlMs);
    return { user: result.user, cookie: this.sessionCookieHeader(session.token), expiresAt: session.expiresAt };
  }

  /** 登出：Gateway 模式撤销 Gateway 会话；独立模式撤销本地 Session */
  async logout(cookieHeader: string | undefined): Promise<void> {
    if (this.gateway) {
      const token = readCookie(cookieHeader, GATEWAY_SESSION_COOKIE);
      if (!token) return;
      this.gatewayCache.delete(token);
      try {
        const res = await this.gatewayFetch()(this.gatewayBaseUrl() + "/api/auth/logout", {
          method: "POST",
          headers: { cookie: `${GATEWAY_SESSION_COOKIE}=${token}` },
          signal: AbortSignal.timeout(Math.min(this.gateway.timeoutMs ?? GATEWAY_TIMEOUT_MS, 3_000)),
        });
        await res.text().catch(() => undefined);
      } catch {
        // Gateway 不可达时仍清理本地缓存与浏览器 cookie
      }
      return;
    }
    const sessionToken = this.sessionToken(cookieHeader);
    if (!sessionToken) return;
    const session = this.sessions.resolve(sessionToken);
    if (session) await this.sessions.revoke(session.id);
  }

  /** 当前 Principal（供 /api/auth/me） */
  principal(cookieHeader: string | undefined): Principal | null {
    return this.authenticate(cookieHeader);
  }
}

export { SESSION_COOKIE };
