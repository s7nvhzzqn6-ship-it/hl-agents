/**
 * Host 认证服务契约。
 * 账号体系统一在 Gateway；Host 只负责校验 Gateway 会话或本机桌面/本地模式访问。
 */
import type { Principal } from "@hl/contracts";

export interface AuthService {
  /** 是否连接 Gateway（统一账号模式） */
  gatewayMode: boolean;
  addAllowedHost(host: string): void;
  logoutCookie(): string;
  hostAllowed(hostHeader: string | undefined): boolean;
  originAllowed(origin: string | undefined): boolean;
  /** 解析认证主体；未认证返回 null */
  authenticate(cookieHeader: string | undefined): Principal | null;
  isAuthorized(cookieHeader: string | undefined): boolean;
  /** 可选：路由前的异步认证预热（Gateway 账号模式校验远端会话） */
  prepare?(cookieHeader: string | undefined): Promise<void>;
  /** 角色授权；action 形如 "node:manage" / "vault:write" */
  authorize(principal: Principal | null, action: string): boolean;
}
