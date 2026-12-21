/**
 * 密码哈希与登录限流（Node 内置 crypto.scrypt，无外部依赖）。
 * 哈希格式：scrypt$<saltHex>$<hashHex>；比较全程常量时间。
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const KEY_LEN = 64;
const SALT_LEN = 16;

/** 登录失败限流参数（可配）：阈值与锁定时长 */
export interface LockoutPolicy {
  /** 允许的最大连续失败次数 */
  maxAttempts: number;
  /** 达到阈值后的锁定毫秒数 */
  lockMs: number;
}

export const DEFAULT_LOCKOUT: LockoutPolicy = { maxAttempts: 5, lockMs: 15 * 60 * 1000 };

/** 生成盐 + scrypt 哈希，返回可落盘的两个字段 */
export async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(SALT_LEN);
  const derived = (await scrypt(password, salt, KEY_LEN)) as Buffer;
  return { salt: salt.toString("hex"), hash: derived.toString("hex") };
}

/** 常量时间校验密码；salt/hash 非法时返回 false */
export async function verifyPassword(password: string, saltHex: string, hashHex: string): Promise<boolean> {
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    if (salt.length !== SALT_LEN || expected.length !== KEY_LEN) return false;
    const actual = (await scrypt(password, salt, KEY_LEN)) as Buffer;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** 计算当前失败次数对应的锁定截止：未达阈值返回 null */
export function nextLockUntil(failedAttempts: number, policy: LockoutPolicy = DEFAULT_LOCKOUT): number | null {
  if (failedAttempts < policy.maxAttempts) return null;
  return Date.now() + policy.lockMs;
}

/** 是否处于锁定中 */
export function isLocked(lockedUntil: number | undefined): boolean {
  return typeof lockedUntil === "number" && lockedUntil > Date.now();
}
