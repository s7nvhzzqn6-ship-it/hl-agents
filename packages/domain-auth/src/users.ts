/**
 * 用户存储：落盘 <dataDir>/users.json（0600），atomicWriteJson 原子写。
 * 用户名大小写不敏感；密码哈希由 password.ts 提供。
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { User, UserRecord, UserRole } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";
import { DEFAULT_LOCKOUT, hashPassword, isLocked, nextLockUntil, verifyPassword, type LockoutPolicy } from "./password.ts";

const DEFAULT_ROLES: UserRole[] = ["owner", "admin", "member", "viewer"];

export class UserStore {
  private readonly file: string;
  private users = new Map<string, UserRecord>();
  private readonly lockout: LockoutPolicy;

  constructor(dataDir: string, options: { lockout?: LockoutPolicy } = {}) {
    this.file = path.join(dataDir, "users.json");
    this.lockout = options.lockout ?? DEFAULT_LOCKOUT;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      if (!Array.isArray(raw)) throw new Error("users.json 不是数组");
      this.users = new Map(
        raw
          .filter((u): u is UserRecord => Boolean(u && typeof u === "object" && typeof (u as UserRecord).id === "string"))
          .map((u) => [u.id, u]),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        this.users = new Map();
        return;
      }
      throw new Error(`用户数据文件损坏，拒绝以空数据启动：${this.file}（${String(error)}）`);
    }
  }

  private writeChain: Promise<void> = Promise.resolve();

  flush(): Promise<void> {
    return this.writeChain;
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify([...this.users.values()])) as unknown;
    const run = this.writeChain.then(async () => {
      await atomicWriteJson(this.file, snapshot);
    });
    this.writeChain = run.catch(() => undefined);
    await run;
  }

  private byName(username: string): UserRecord | undefined {
    const name = username.trim().toLowerCase();
    for (const u of this.users.values()) if (u.name.toLowerCase() === name) return u;
    return undefined;
  }

  /** 是否已有 owner（首次初始化判定） */
  hasOwner(): boolean {
    for (const u of this.users.values()) if (u.role === "owner") return true;
    return false;
  }

  /** 创建用户；用户名重复抛错 */
  async createUser(username: string, password: string, role: UserRole): Promise<User> {
    if (!DEFAULT_ROLES.includes(role)) throw new Error("invalid role: " + role);
    if (this.byName(username)) throw new Error("USER_EXISTS");
    const { salt, hash } = await hashPassword(password);
    const record: UserRecord = {
      id: randomUUID(),
      name: username.trim(),
      role,
      passwordHash: hash,
      salt,
      createdAt: Date.now(),
      failedAttempts: 0,
    };
    this.users.set(record.id, record);
    await this.persist();
    return this.toPublic(record);
  }

  private toPublic(u: UserRecord): User {
    return { id: u.id, name: u.name, role: u.role };
  }

  /** 校验用户名密码；返回 User 或 null（含锁定/限流状态） */
  async authenticate(username: string, password: string): Promise<{ user: User | null; reason?: "LOCKED" | "BAD" }> {
    const record = this.byName(username);
    if (!record) {
      // 用户不存在也做一次 scrypt，避免时序泄露用户是否存在
      await hashPassword(password);
      return { user: null, reason: "BAD" };
    }
    if (isLocked(record.lockedUntil)) return { user: null, reason: "LOCKED" };
    const ok = await verifyPassword(password, record.salt, record.passwordHash);
    if (!ok) {
      const attempts = (record.failedAttempts ?? 0) + 1;
      record.failedAttempts = attempts;
      record.lockedUntil = nextLockUntil(attempts, this.lockout) ?? undefined;
      await this.persist();
      return { user: null, reason: record.lockedUntil ? "LOCKED" : "BAD" };
    }
    record.failedAttempts = 0;
    record.lockedUntil = undefined;
    await this.persist();
    return { user: this.toPublic(record) };
  }

  get(userId: string): User | undefined {
    const record = this.users.get(userId);
    return record ? this.toPublic(record) : undefined;
  }

  list(): User[] {
    return [...this.users.values()].map((u) => this.toPublic(u));
  }

  /** 修改密码（需原密码正确）；改后由调用方轮换 Session */
  async changePassword(userId: string, oldPassword: string, newPassword: string): Promise<boolean> {
    const record = this.users.get(userId);
    if (!record || !(await verifyPassword(oldPassword, record.salt, record.passwordHash))) return false;
    const { salt, hash } = await hashPassword(newPassword);
    record.salt = salt;
    record.passwordHash = hash;
    record.failedAttempts = 0;
    record.lockedUntil = undefined;
    await this.persist();
    return true;
  }

  /** owner/admin 重置他人密码 */
  async resetPassword(userId: string, newPassword: string): Promise<boolean> {
    const record = this.users.get(userId);
    if (!record) return false;
    const { salt, hash } = await hashPassword(newPassword);
    record.salt = salt;
    record.passwordHash = hash;
    record.failedAttempts = 0;
    record.lockedUntil = undefined;
    await this.persist();
    return true;
  }

  /** 更新角色（不含 owner 降级保护，由调用方校验） */
  async setRole(userId: string, role: UserRole): Promise<boolean> {
    const record = this.users.get(userId);
    if (!record || !DEFAULT_ROLES.includes(role)) return false;
    record.role = role;
    await this.persist();
    return true;
  }

  /** 删除用户 */
  async deleteUser(userId: string): Promise<boolean> {
    const record = this.users.get(userId);
    if (!record || record.role === "owner") return false;
    this.users.delete(userId);
    await this.persist();
    return true;
  }
}
