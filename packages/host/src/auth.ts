import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Principal } from "@hl/contracts";

const COOKIE_NAME = "hl_web";
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/**
 * 统一认证服务契约：收敛 HTTP/SSE/WS upgrade 的鉴权调用。
 * 当前 Auth 实现为单用户 token 模式（anonymous owner）；
 * 后续 AccountAuthService 实现用户名密码 + Session + 角色，行为对上层不变。
 */
export interface AuthService {
  init(): Promise<void>;
  addAllowedHost(host: string): void;
  issuePairing(): { token: string; expiresAt: number };
  bootstrapUrl(port: number): string;
  verifyBootstrap(code: string | null): boolean;
  cookieHeader(): string;
  logoutCookie(): string;
  isAuthorized(cookieHeader: string | undefined): boolean;
  hostAllowed(hostHeader: string | undefined): boolean;
  originAllowed(origin: string | undefined): boolean;
  /** 解析认证主体；未认证返回 null */
  authenticate(cookieHeader: string | undefined): Principal | null;
  /** 可选：路由前的异步认证预热（Gateway 账号模式校验远端会话） */
  prepare?(cookieHeader: string | undefined): Promise<void>;
  /** 角色授权；action 形如 "user:manage" / "node:manage" / "vault:write" */
  authorize(principal: Principal | null, action: string): boolean;
}

export interface AuthOptions {
  dataDir: string;
  publicUrl?: string;
  secure?: boolean;
  /** 额外允许的 Host（如局域网 IP，开启远程访问时传入） */
  extraHosts?: string[];
}

export class Auth implements AuthService {
  private readonly dataDir: string;
  private readonly publicUrl?: string;
  private readonly secure: boolean;
  private readonly allowedHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  private adminToken = "";
  private cookieValue = "";
  private code = "";
  private codeExpiresAt = 0;
  private codeUsed = false;
  /** 扫码配对码：可同时存在多个，各自一次性；避免刷新二维码让旧码立即失效 */
  private readonly pairingCodes = new Map<string, number>();
  /** 最近已消费的配对码：短时间内重复校验视为成功，容忍浏览器预取/重放 */
  private readonly recentlyUsed = new Map<string, number>();
  private static readonly REUSE_WINDOW_MS = 60_000;

  constructor(options: AuthOptions) {
    this.dataDir = options.dataDir;
    this.publicUrl = options.publicUrl?.replace(/\/$/, "");
    this.secure = options.secure ?? this.publicUrl?.startsWith("https://") ?? false;
    for (const host of options.extraHosts ?? []) {
      if (host) this.allowedHosts.add(host);
    }
    if (this.publicUrl) {
      try {
        this.allowedHosts.add(new URL(this.publicUrl).hostname);
      } catch {
        // ignore malformed public URL; host validation still applies
      }
    }
  }

  async init(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(this.dataDir, "admin-token");
    try {
      this.adminToken = (await readFile(tokenPath, "utf8")).trim();
    } catch {
      this.adminToken = randomBytes(32).toString("hex");
      await writeFile(tokenPath, this.adminToken + "\n", { mode: 0o600 });
    }
    if (!this.adminToken) {
      this.adminToken = randomBytes(32).toString("hex");
      await writeFile(tokenPath, this.adminToken + "\n", { mode: 0o600 });
    }
    this.cookieValue = createHmac("sha256", this.adminToken).update("hl-web").digest("hex");
    this.code = randomBytes(16).toString("hex");
    this.codeExpiresAt = Date.now() + 10 * 60 * 1000;
  }

  /** 运行时追加允许的 Host（云端映射地址配置后动态加入白名单） */
  addAllowedHost(host: string): void {
    if (!host) return;
    try {
      this.allowedHosts.add(new URL(`http://${host}`).hostname);
    } catch {
      // 忽略非法地址
    }
  }

  /** 签发一次性配对码（用于手机扫码/打开配对链接）。多个配对码可并存，互不覆盖。 */
  issuePairing(): { token: string; expiresAt: number } {
    const token = randomBytes(16).toString("hex");
    const expiresAt = Date.now() + 10 * 60 * 1000;
    // 清理过期项，避免无限增长
    const now = Date.now();
    for (const [key, expiry] of this.pairingCodes) {
      if (expiry <= now) this.pairingCodes.delete(key);
    }
    for (const [key, usedAt] of this.recentlyUsed) {
      if (now - usedAt > Auth.REUSE_WINDOW_MS) this.recentlyUsed.delete(key);
    }
    this.pairingCodes.set(token, expiresAt);
    return { token, expiresAt };
  }

  bootstrapUrl(port: number): string {
    const base = this.publicUrl ?? `http://127.0.0.1:${port}`;
    return `${base}/auth?token=${this.code}`;
  }

  /** 首次 owner 确权后永久禁用启动引导码（配对码不受影响，仍可用于加设备） */
  disableBootstrapCode(): void {
    this.codeUsed = true;
  }

  verifyBootstrap(code: string | null): boolean {
    if (!code) return false;
    // 扫码配对码：独立、可并存、一次性
    const pairingExpiry = this.pairingCodes.get(code);
    if (pairingExpiry !== undefined) {
      if (Date.now() > pairingExpiry) {
        this.pairingCodes.delete(code);
        return false;
      }
      this.pairingCodes.delete(code);
      this.recentlyUsed.set(code, Date.now());
      return true;
    }
    // 已消费过的码在短时间内重放仍视为有效，避免浏览器重复请求导致误报失效
    const usedAt = this.recentlyUsed.get(code);
    if (usedAt !== undefined && Date.now() - usedAt <= Auth.REUSE_WINDOW_MS) {
      return true;
    }
    // 启动 bootstrap 码（桌面建会话/CLI 首次登录用）
    if (this.codeUsed || Date.now() > this.codeExpiresAt) return false;
    if (!safeEqual(code, this.code)) return false;
    this.codeUsed = true;
    return true;
  }

  cookieHeader(): string {
    return [
      `${COOKIE_NAME}=${this.cookieValue}`,
      "HttpOnly",
      "SameSite=Strict",
      "Path=/",
      `Max-Age=${COOKIE_MAX_AGE}`,
      ...(this.secure ? ["Secure"] : []),
    ].join("; ");
  }

  logoutCookie(): string {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  isAuthorized(cookieHeader: string | undefined): boolean {
    if (!cookieHeader) return false;
    const value = cookieHeader
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE_NAME}=`))
      ?.slice(COOKIE_NAME.length + 1);
    return Boolean(value && safeEqual(value, this.cookieValue));
  }

  hostAllowed(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    try {
      return this.allowedHosts.has(new URL(`http://${hostHeader}`).hostname);
    } catch {
      return false;
    }
  }

  originAllowed(origin: string | undefined): boolean {
    if (!origin) return true;
    try {
      return this.allowedHosts.has(new URL(origin).hostname);
    } catch {
      return false;
    }
  }

  /** 当前单用户模式：通过 cookie 校验即为匿名 owner */
  authenticate(cookieHeader: string | undefined): Principal | null {
    if (!this.isAuthorized(cookieHeader)) return null;
    return { kind: "anonymous", userId: "owner" };
  }

  /** 当前单用户模式：已认证即放行（无角色概念，M1-3 后由 AccountAuthService 实现角色） */
  authorize(principal: Principal | null, _action: string): boolean {
    return principal !== null;
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
