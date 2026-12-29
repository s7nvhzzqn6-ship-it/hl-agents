/**
 * Gateway 全局账号认证：复用 domain-auth 的用户/会话存储。
 * 与 Host 本地账号不同，这里是跨电脑唯一的 User 身份。
 */
import { randomBytes } from "node:crypto";
import type { Principal, Session, SessionRecord, User, UserRole } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import { SessionStore, UserStore } from "@hl/domain-auth";
import type { SqliteDatabase } from "./storage/database.ts";
import { SqliteAuthSessionStore, SqliteAuthUserStore } from "./storage/sqlite-auth.ts";

const SESSION_COOKIE = "hl_gw_session";
const HANDLE_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

/** GatewayAccounts 依赖的用户存储接口（JSON UserStore 与 SQLite 实现共用）。 */
export interface GatewayUserStore {
  load(): Promise<void>;
  flush(): Promise<void>;
  hasOwner(): boolean;
  createUser(username: string, password: string, role: UserRole): Promise<User>;
  authenticate(username: string, password: string): Promise<{ user: User | null; reason?: "LOCKED" | "BAD" }>;
  get(userId: string): User | undefined;
  list(): User[];
  changePassword(userId: string, oldPassword: string, newPassword: string): Promise<boolean>;
  resetPassword(userId: string, newPassword: string): Promise<boolean>;
  setRole(userId: string, role: UserRole): Promise<boolean>;
  deleteUser(userId: string): Promise<boolean>;
}

/** GatewayAccounts 依赖的会话存储接口（JSON SessionStore 与 SQLite 实现共用）。 */
export interface GatewaySessionStore {
  load(): Promise<void>;
  flush(): Promise<void>;
  create(userId: string, ttlMs: number): Promise<SessionRecord>;
  resolve(token: string | undefined): Session | null;
  touch(
    token: string | undefined,
    ttlMs: number,
    minIntervalMs?: number,
  ): Promise<{ renewed: boolean; expiresAt: number } | null>;
  revoke(sessionId: string): Promise<boolean>;
  revokeAllForUser(userId: string): Promise<number>;
  listForUser(userId: string): Session[];
  deleteExpired?(now?: number | string | Date): Promise<number>;
}

export interface GatewayAccountsOptions {
  dataDir: string;
  secure?: boolean | (() => boolean);
  sessionTtlMs?: number;
  /** 滑动续期最小间隔，默认 12 小时；测试可设为 0 */
  renewMinIntervalMs?: number;
  admin?: { username: string; password: string };
  /** 可选 SQLite 数据库；提供时用户/会话落 SQLite，否则保持原有 JSON 文件存储 */
  database?: SqliteDatabase;
  /** 可选注入自定义用户存储（优先级高于 database/dataDir 默认值） */
  users?: GatewayUserStore;
  /** 可选注入自定义会话存储（优先级高于 database/dataDir 默认值） */
  sessions?: GatewaySessionStore;
}

export class GatewayAccounts {
  readonly users: GatewayUserStore;
  readonly sessions: GatewaySessionStore;
  private readonly sessionTtlMs: number;
  private readonly renewMinIntervalMs: number;
  private readonly secure: boolean | (() => boolean);
  private readonly admin?: { username: string; password: string };
  private bootstrapToken: string | null = null;

  constructor(options: GatewayAccountsOptions) {
    this.users =
      options.users ??
      (options.database ? new SqliteAuthUserStore(options.database) : new UserStore(options.dataDir));
    this.sessions =
      options.sessions ??
      (options.database ? new SqliteAuthSessionStore(options.database) : new SessionStore(options.dataDir));
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    this.renewMinIntervalMs = Math.max(0, options.renewMinIntervalMs ?? 12 * 60 * 60 * 1000);
    this.secure = options.secure ?? false;
    this.admin = options.admin;
  }

  async init(): Promise<void> {
    await this.users.load();
    await this.sessions.load();
    if (this.users.hasOwner()) return;
    const envUser = this.admin?.username.trim() ?? process.env.HL_GATEWAY_ADMIN_USER?.trim();
    const envPass = this.admin?.password ?? process.env.HL_GATEWAY_ADMIN_PASSWORD;
    if (envUser && envPass) {
      try {
        await this.users.createUser(envUser, envPass, "owner");
        return;
      } catch {
        // 已存在或非法配置时回退到一次性 bootstrap
      }
    }
    this.bootstrapToken = randomBytes(16).toString("hex");
  }

  get bootstrapTokenValue(): string | null {
    return this.bootstrapToken;
  }

  private isSecure(): boolean {
    return typeof this.secure === "function" ? this.secure() : this.secure;
  }

  validateHandle(name: string): string {
    const value = name.trim();
    if (!HANDLE_RE.test(value)) {
      throw new HttpError(422, "INVALID_HANDLE", "用户名需为 3-32 位字母、数字、下划线、点或短横线");
    }
    return value;
  }

  /** 首次初始化：一次性 token 创建第一个 owner */
  async bootstrapOwner(token: string, username: string, password: string): Promise<User> {
    if (!this.bootstrapToken || token !== this.bootstrapToken) {
      throw new HttpError(403, "INVALID_BOOTSTRAP", "bootstrap 链接无效或已使用");
    }
    const name = this.validateHandle(username);
    if (password.length < 6) throw new HttpError(422, "WEAK_PASSWORD", "密码至少 6 位");
    if (this.users.hasOwner()) throw new HttpError(409, "ALREADY_BOOTSTRAPPED", "Gateway 已有 owner");
    const user = await this.users.createUser(name, password, "owner").catch((error) => {
      if (String(error?.message ?? error) === "USER_EXISTS") {
        throw new HttpError(409, "USER_EXISTS", "用户名已存在");
      }
      throw error;
    });
    this.bootstrapToken = null;
    return user;
  }

  async createUser(username: string, password: string, role: UserRole): Promise<User> {
    const name = this.validateHandle(username);
    if (password.length < 6) throw new HttpError(422, "WEAK_PASSWORD", "密码至少 6 位");
    try {
      return await this.users.createUser(name, password, role);
    } catch (error) {
      if (String((error as Error)?.message ?? error) === "USER_EXISTS") {
        throw new HttpError(409, "USER_EXISTS", "用户名已存在");
      }
      throw error;
    }
  }

  async login(username: string, password: string): Promise<{ user: User; cookie: string; expiresAt: number }> {
    const result = await this.users.authenticate(username, password);
    if (!result.user) {
      throw new HttpError(
        401,
        result.reason === "LOCKED" ? "ACCOUNT_LOCKED" : "INVALID_CREDENTIALS",
        result.reason === "LOCKED" ? "账号已临时锁定，请稍后重试" : "用户名或密码错误",
      );
    }
    const session = await this.sessions.create(result.user.id, this.sessionTtlMs);
    return { user: result.user, cookie: this.cookieHeader(session.token), expiresAt: session.expiresAt };
  }

  cookieHeader(token: string): string {
    return [
      `${SESSION_COOKIE}=${token}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`,
      ...(this.isSecure() ? ["Secure"] : []),
    ].join("; ");
  }

  logoutCookie(): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${this.isSecure() ? "; Secure" : ""}`;
  }

  private sessionToken(cookieHeader: string | undefined): string | null {
    if (!cookieHeader) return null;
    const part = cookieHeader
      .split(";")
      .map((value) => value.trim())
      .find((value) => value.startsWith(`${SESSION_COOKIE}=`));
    return part ? part.slice(SESSION_COOKIE.length + 1) : null;
  }

  authenticate(cookieHeader: string | undefined): Principal | null {
    const token = this.sessionToken(cookieHeader);
    if (!token) return null;
    const session = this.sessions.resolve(token);
    if (!session) return null;
    const user = this.users.get(session.userId);
    if (!user) return null;
    return { kind: "user", userId: user.id, role: user.role };
  }

  /** 传输层鉴权：返回当前 Gateway 会话 token（与 cookie 同值，仅注入 P2P/Relay 请求的 cookie 头）。 */
  transportSession(cookieHeader: string | undefined): { token: string; expiresAt: number } | null {
    const token = this.sessionToken(cookieHeader);
    if (!token) return null;
    const session = this.sessions.resolve(token);
    if (!session) return null;
    return { token, expiresAt: session.expiresAt };
  }

  /**
   * 滑动续期 Gateway 会话：常用设备在活跃时自动顺延 30 天，只有真正续期才返回新的 Set-Cookie。
   * 每 12 小时最多续期一次，避免每个请求都写盘。
   */
  async renewSession(cookieHeader: string | undefined, minIntervalMs = this.renewMinIntervalMs): Promise<string | null> {
    const token = this.sessionToken(cookieHeader);
    if (!token) return null;
    const result = await this.sessions.touch(token, this.sessionTtlMs, minIntervalMs);
    if (!result?.renewed) return null;
    return this.cookieHeader(token);
  }

  requireUser(cookieHeader: string | undefined): User {
    const principal = this.authenticate(cookieHeader);
    if (!principal || principal.kind !== "user" || !principal.userId) {
      throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
    }
    const user = this.users.get(principal.userId);
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "请先登录");
    return user;
  }

  requireAdmin(cookieHeader: string | undefined): User {
    const user = this.requireUser(cookieHeader);
    if (user.role !== "owner" && user.role !== "admin") {
      throw new HttpError(403, "FORBIDDEN", "需要管理员权限");
    }
    return user;
  }

  async logout(cookieHeader: string | undefined): Promise<void> {
    const token = this.sessionToken(cookieHeader);
    if (!token) return;
    const session = this.sessions.resolve(token);
    if (session) await this.sessions.revoke(session.id);
  }

  /** 当前请求 cookie 对应的会话 ID（用于“我的登录设备”标记当前设备） */
  currentSessionId(cookieHeader: string | undefined): string | null {
    const token = this.sessionToken(cookieHeader);
    if (!token) return null;
    return this.sessions.resolve(token)?.id ?? null;
  }

  async resetPassword(userId: string, password: string): Promise<void> {
    if (password.length < 6) throw new HttpError(422, "WEAK_PASSWORD", "密码至少 6 位");
    const ok = await this.users.resetPassword(userId, password);
    if (!ok) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
    await this.sessions.revokeAllForUser(userId);
  }

  async setRole(userId: string, role: UserRole): Promise<User> {
    const target = this.users.get(userId);
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
    if (target.role === "owner" && role !== "owner") {
      const owners = this.users.list().filter((user) => user.role === "owner");
      if (owners.length <= 1) throw new HttpError(409, "LAST_OWNER", "不能降级最后一个 owner");
    }
    if (!(await this.users.setRole(userId, role))) {
      throw new HttpError(422, "INVALID_ROLE", "角色无效");
    }
    return this.users.get(userId)!;
  }

  async deleteUser(userId: string): Promise<void> {
    if (!(await this.users.deleteUser(userId))) {
      throw new HttpError(409, "CANNOT_DELETE", "不能删除不存在的用户或 owner");
    }
    await this.sessions.revokeAllForUser(userId);
  }

  async flush(): Promise<void> {
    await Promise.allSettled([this.users.flush(), this.sessions.flush()]);
  }

  user(id: string): User | undefined {
    return this.users.get(id);
  }

  requireUserById(id: string): User {
    const user = this.users.get(id);
    if (!user) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
    return user;
  }
}

export { SESSION_COOKIE as GATEWAY_SESSION_COOKIE };
