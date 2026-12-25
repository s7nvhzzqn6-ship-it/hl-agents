/**
 * Host 认证服务：
 * - 配置了 Gateway（统一账号模式）：只接受 Gateway 会话 cookie `hl_gw_session`，
 *   登录/登出都代理到 Gateway，身份与角色使用 Gateway 用户；
 * - 未配置 Gateway（本机桌面/离线模式）：仅允许本机 loopback 访问（server 层校验），
 *   自动作为本机 owner，不再保留本地账号/密码/Session/bootstrap/配对码。
 */
import type { Principal, User, UserRole } from "@hl/contracts";
import { HttpError, isGlobalAdminUser } from "@hl/contracts";
import type { AuthService } from "./auth.ts";

export const GATEWAY_SESSION_COOKIE = "hl_gw_session";
const ROLE_RANK: Record<UserRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
const ACTION_MIN_ROLE: Record<string, UserRole> = {
  "user:manage": "admin",
  "node:manage": "admin",
  "vault:write": "member",
  "bot:write": "member",
};

const GATEWAY_CACHE_TTL_MS = 20_000;
const GATEWAY_NEGATIVE_TTL_MS = 3_000;
const GATEWAY_OFFLINE_GRACE_MS = 10 * 60_000;
const GATEWAY_TIMEOUT_MS = 5_000;
const GATEWAY_RETRY_MS = 5_000;

export interface GatewayAuthOptions {
  url: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  offlineGraceMs?: number;
  timeoutMs?: number;
  /** 每次 Gateway 登录成功时回调（如 Host 凭证被重置后重新领取 secret） */
  onLogin?: (user: User, context: { cookie: string }) => Promise<void> | void;
}

export interface AccountAuthOptions {
  /** 统一以 Gateway 地址判定模式；空则为本地 loopback 模式 */
  gatewayUrl?: string;
  gatewayFetchImpl?: typeof fetch;
  allowedHosts?: string[];
  publicUrl?: string;
  sessionTtlMs?: number;
  secure?: boolean | (() => boolean);
  /** 当前 Host 的 Gateway 所有者；全局 admin 进入任意电脑时映射为该主机所有者视图 */
  hostOwnerUserId?: () => string | undefined;
}

interface GatewayCacheEntry {
  user: User | null;
  fetchedAt: number;
  lastVerifiedAt: number;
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
  private readonly gatewayUrl?: string;
  private readonly gateway?: GatewayAuthOptions;
  private readonly hostOwnerUserId?: () => string | undefined;
  private readonly allowedHosts = new Set<string>(["127.0.0.1", "localhost", "::1", "[::1]"]);
  private readonly sessionTtlMs: number;
  private readonly secure: boolean | (() => boolean);
  private readonly gatewayCache = new Map<string, GatewayCacheEntry>();
  private readonly gatewayInflight = new Map<string, Promise<void>>();
  // 本地设备模式沿用单用户「匿名 owner」语义：所有未归属 Bot 均归本机，避免与旧数据 ownerless Bot 割裂
  private readonly localPrincipal: Principal = { kind: "anonymous", userId: "local-owner", role: "owner" };

  constructor(options: AccountAuthOptions) {
    this.gatewayUrl = options.gatewayUrl?.trim().replace(/\/+$/, "") || undefined;
    this.gateway = this.gatewayUrl
      ? {
          url: this.gatewayUrl,
          ...(options.gatewayFetchImpl ? { fetchImpl: options.gatewayFetchImpl } : {}),
        }
      : undefined;
    this.hostOwnerUserId = options.hostOwnerUserId;
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    this.secure = options.secure ?? false;
    for (const host of options.allowedHosts ?? []) this.addAllowedHost(host);
    if (options.publicUrl) this.addAllowedHost(options.publicUrl);
  }

  get gatewayMode(): boolean {
    return Boolean(this.gateway);
  }

  private isSecure(): boolean {
    return typeof this.secure === "function" ? this.secure() : this.secure;
  }

  addAllowedHost(host: string): void {
    const value = host.trim();
    if (!value) return;
    try {
      const parsed = new URL(value.includes("://") ? value : "http://" + value);
      this.allowedHosts.add(parsed.hostname.toLowerCase());
    } catch {
      // 忽略非法 host
    }
  }

  hostAllowed(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    try {
      return this.allowedHosts.has(new URL("http://" + hostHeader).hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  originAllowed(origin: string | undefined): boolean {
    if (!origin) return true;
    try {
      return this.allowedHosts.has(new URL(origin).hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  logoutCookie(): string {
    return `${GATEWAY_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${this.isSecure() ? "; Secure" : ""}`;
  }

  /** 密码重置/会话撤销通知到达时，立即清掉该用户在 Host 侧的会话校验缓存 */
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

  /** 服务启动后注入 Gateway 登录成功回调（自动绑定/轮换 Host 凭证） */
  setGatewayLoginHook(hook: (user: User, context: { cookie: string }) => Promise<void> | void): void {
    if (this.gateway) this.gateway.onLogin = hook;
  }

  /** 本地 loopback 设备模式无需异步预热 */
  async init(): Promise<void> {
    // 兼容旧调用；没有本地存储需要加载
  }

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
    if (isGlobalAdminUser(entry.user)) {
      const ownerId = this.hostOwnerUserId?.();
      if (ownerId) {
        return { kind: "user", userId: ownerId, role: "owner", globalAdmin: true };
      }
      return { kind: "user", userId: entry.user.id, role: entry.user.role, globalAdmin: true };
    }
    return { kind: "user", userId: entry.user.id, role: entry.user.role };
  }

  private gatewayFetch(): typeof fetch {
    return this.gateway?.fetchImpl ?? fetch;
  }

  private async refreshGatewaySession(token: string): Promise<void> {
    const gateway = this.gateway;
    if (!gateway) return;
    const now = Date.now();
    const previous = this.gatewayCache.get(token);
    const ttl = gateway.cacheTtlMs ?? GATEWAY_CACHE_TTL_MS;
    try {
      const res = await this.gatewayFetch()(gateway.url + "/api/auth/me", {
        method: "GET",
        headers: { cookie: `${GATEWAY_SESSION_COOKIE}=${token}` },
        signal: AbortSignal.timeout(gateway.timeoutMs ?? GATEWAY_TIMEOUT_MS),
      });
      if (res.ok) {
        const payload = (await res.json().catch(() => null)) as { user?: User } | null;
        const user = payload?.user;
        if (user && typeof user.id === "string" && typeof user.name === "string" && typeof user.role === "string") {
          this.gatewayCache.set(token, {
            user,
            fetchedAt: now,
            lastVerifiedAt: now,
            expiresAt: now + ttl,
          });
          return;
        }
      }
      if (res.status === 401 || res.status === 403) {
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
      this.gatewayCache.set(token, { ...previous, expiresAt: now + GATEWAY_RETRY_MS });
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

  isAuthorized(cookieHeader: string | undefined): boolean {
    if (!this.gateway) return true;
    return this.gatewayPrincipal(cookieHeader) !== null;
  }

  authenticate(cookieHeader: string | undefined): Principal | null {
    if (!this.gateway) return this.localPrincipal;
    return this.gatewayPrincipal(cookieHeader);
  }

  authorize(principal: Principal | null, action: string): boolean {
    if (!principal) return false;
    if (principal.kind === "anonymous") return true;
    const required = ACTION_MIN_ROLE[action];
    if (!required) return true;
    return ROLE_RANK[principal.role ?? "viewer"] <= ROLE_RANK[required];
  }

  /** Gateway 模式：代理到 Gateway 登录；本地模式不提供账号密码登录 */
  async login(
    username: string,
    password: string,
  ): Promise<{ user: User; cookie: string; expiresAt: number } | { reason: "LOCKED" | "BAD" }> {
    const gateway = this.gateway;
    if (!gateway) {
      throw new HttpError(404, "LOCAL_DEVICE_MODE", "本地设备模式不提供账号登录（远程/多用户请配置 Gateway）");
    }
    let res: Response;
    try {
      res = await this.gatewayFetch()(gateway.url + "/api/auth/login", {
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
      throw new HttpError(res.status >= 400 && res.status < 500 ? res.status : 502, code, message);
    }
    const token = readSetCookieToken(res.headers, GATEWAY_SESSION_COOKIE);
    if (!token) throw new HttpError(502, "GATEWAY_ERROR", "Gateway 未返回登录会话");
    const user = payload.user;
    const now = Date.now();
    this.gatewayCache.set(token, {
      user,
      fetchedAt: now,
      lastVerifiedAt: now,
      expiresAt: now + (gateway.cacheTtlMs ?? GATEWAY_CACHE_TTL_MS),
    });
    try {
      await gateway.onLogin?.(user, { cookie: `${GATEWAY_SESSION_COOKIE}=${token}` });
    } catch {
      // 登录成功不因后续绑定/轮换失败而失败；下次登录会重试
    }
    return {
      user,
      cookie: this.gatewaySessionCookieHeader(token),
      expiresAt: typeof payload.expiresAt === "number" ? payload.expiresAt : now + this.sessionTtlMs,
    };
  }

  async logout(cookieHeader: string | undefined): Promise<void> {
    const gateway = this.gateway;
    if (!gateway) return;
    const token = readCookie(cookieHeader, GATEWAY_SESSION_COOKIE);
    if (!token) return;
    this.gatewayCache.delete(token);
    try {
      const res = await this.gatewayFetch()(gateway.url + "/api/auth/logout", {
        method: "POST",
        headers: { cookie: `${GATEWAY_SESSION_COOKIE}=${token}` },
        signal: AbortSignal.timeout(Math.min(gateway.timeoutMs ?? GATEWAY_TIMEOUT_MS, 3_000)),
      });
      await res.text().catch(() => undefined);
    } catch {
      // Gateway 不可达时仍清理本地缓存与浏览器 cookie
    }
  }

  principal(cookieHeader: string | undefined): Principal | null {
    return this.authenticate(cookieHeader);
  }
}
