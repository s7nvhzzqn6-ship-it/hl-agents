/**
 * 用户名密码认证服务：组合现有 Auth（token 模式）+ UserStore/SessionStore。
 *
 * 兼容策略（M1 行为不变）：
 * - 现有 HMAC cookie（bootstrap/桌面端）继续有效 → anonymous owner；
 * - 登录 API 签发 Session token cookie → 具体 User + 角色；
 * - isAuthorized 同时接受两种 cookie；authenticate 优先 Session，回退 HMAC。
 */
import type { Principal, User, UserRole } from "@hl/contracts";
import { SessionStore, UserStore } from "@hl/domain-auth";
import type { Auth, AuthService } from "./auth.ts";

const SESSION_COOKIE = "hl_session";
const ROLE_RANK: Record<UserRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };

/** 敏感操作所需的最低角色 */
const ACTION_MIN_ROLE: Record<string, UserRole> = {
  "user:manage": "admin",
  "node:manage": "admin",
  "vault:write": "member",
  "bot:write": "member",
};

export interface AccountAuthOptions {
  token: Auth;
  users: UserStore;
  sessions: SessionStore;
  /** 会话有效期（毫秒），默认 30 天 */
  sessionTtlMs?: number;
  /** HTTPS 公网访问时为会话 cookie 增加 Secure（布尔或动态判定） */
  secure?: boolean | (() => boolean);
}

export class AccountAuthService implements AuthService {
  private readonly token: Auth;
  readonly users: UserStore;
  readonly sessions: SessionStore;
  private readonly sessionTtlMs: number;
  private readonly secure: boolean | (() => boolean);

  constructor(options: AccountAuthOptions) {
    this.token = options.token;
    this.users = options.users;
    this.sessions = options.sessions;
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    this.secure = options.secure ?? false;
  }

  private isSecure(): boolean {
    return typeof this.secure === "function" ? this.secure() : this.secure;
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
    // 同时清除 token cookie 与 session cookie
    return (
      this.token.logoutCookie() +
      "; " +
      `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${this.isSecure() ? "; Secure" : ""}`
    );
  }
  hostAllowed(hostHeader: string | undefined): boolean { return this.token.hostAllowed(hostHeader); }
  originAllowed(origin: string | undefined): boolean { return this.token.originAllowed(origin); }

  /** 同时接受 HMAC cookie 与有效的 Session token cookie（必须校验会话未过期/未撤销） */
  isAuthorized(cookieHeader: string | undefined): boolean {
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

  /** 登录：校验用户名密码，成功建 Session 返回 cookie */
  async login(username: string, password: string): Promise<{ user: User; cookie: string; expiresAt: number } | { reason: "LOCKED" | "BAD" }> {
    const result = await this.users.authenticate(username, password);
    if (!result.user) return { reason: result.reason ?? "BAD" };
    const session = await this.sessions.create(result.user.id, this.sessionTtlMs);
    return { user: result.user, cookie: this.sessionCookieHeader(session.token), expiresAt: session.expiresAt };
  }

  /** 登出：撤销当前 Session */
  async logout(cookieHeader: string | undefined): Promise<void> {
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
