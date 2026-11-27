import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const COOKIE_NAME = "hl_web";
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

export interface AuthOptions {
  dataDir: string;
  publicUrl?: string;
  secure?: boolean;
  /** 额外允许的 Host（如局域网 IP，开启远程访问时传入） */
  extraHosts?: string[];
}

export class Auth {
  private readonly dataDir: string;
  private readonly publicUrl?: string;
  private readonly secure: boolean;
  private readonly allowedHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  private adminToken = "";
  private cookieValue = "";
  private code = "";
  private codeExpiresAt = 0;
  private codeUsed = false;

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

  /** 重新签发一次性配对码（用于手机扫码/打开配对链接） */
  issuePairing(): { token: string; expiresAt: number } {
    this.code = randomBytes(16).toString("hex");
    this.codeExpiresAt = Date.now() + 10 * 60 * 1000;
    this.codeUsed = false;
    return { token: this.code, expiresAt: this.codeExpiresAt };
  }

  bootstrapUrl(port: number): string {
    const base = this.publicUrl ?? `http://127.0.0.1:${port}`;
    return `${base}/auth?token=${this.code}`;
  }

  verifyBootstrap(code: string | null): boolean {
    if (!code || this.codeUsed || Date.now() > this.codeExpiresAt) return false;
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
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
