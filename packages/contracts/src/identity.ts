/**
 * 身份与用户契约（为后续用户登录预留，本次只定义类型，不实现账户体系）。
 * 全部为新增可选契约，不改变现有单用户认证行为。
 */

export type UserRole = "owner" | "admin" | "member" | "viewer";

/** 后续账户体系的用户实体 */
export interface User {
  id: string;
  name: string;
  role: UserRole;
}

/** 后续会话实体（服务端持有，可撤销/轮换） */
export interface Session {
  id: string;
  userId: string;
  expiresAt: number;
}

/** 持久化用户记录（落盘 users.json，密码不明文） */
export interface UserRecord extends User {
  passwordHash: string;
  salt: string;
  createdAt: number;
  /** 登录失败计数与锁定截止（登录限流） */
  failedAttempts?: number;
  lockedUntil?: number;
}

/** 持久化会话记录（落盘 sessions.json） */
export interface SessionRecord extends Session {
  createdAt: number;
  /** 会话 cookie 值（随机 token，服务端持有） */
  token: string;
}

/** 认证主体：当前 token 认证下为匿名 owner，登录后映射为具体 User */
export interface Principal {
  kind: "anonymous" | "user" | "node";
  userId?: string;
  nodeId?: string;
  role?: UserRole;
  /** 全局 admin 管理员（Gateway 管理后台唯一管理账号）；Host 上按主机所有者视图进入 */
  globalAdmin?: boolean;
}

/** Gateway 管理后台的全局 admin 账号：用户名 admin 且角色为 owner/admin */
export function isGlobalAdminUser(user: { name?: string; role?: UserRole } | null | undefined): boolean {
  if (!user) return false;
  return (
    (user.name ?? "").trim().toLowerCase() === "admin" &&
    (user.role === "owner" || user.role === "admin")
  );
}

/** 登录请求与响应 */
export interface LoginRequest {
  username: string;
  password: string;
}

export interface LoginResponse {
  user: User;
  expiresAt: number;
}

/** 认证模式：token 为当前实现，account 为后续登录 */
export type AuthMode = "token" | "account";

/** 认证相关稳定错误码（供后续登录页统一处理） */
export type AuthErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "INVALID_CREDENTIALS"
  | "ACCOUNT_LOCKED"
  | "NODE_OFFLINE";

/** 基座实例身份（本次新增，/api/host 的 id 仍保留 "local" 不变） */
export interface InstanceIdentity {
  /** 稳定 UUID，落盘 ~/.hl/web/instance-id */
  instanceId: string;
  nodeId?: string;
  deviceId?: string;
}
