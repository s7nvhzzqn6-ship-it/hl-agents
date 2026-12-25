/**
 * 服务端会话存储：落盘 <dataDir>/sessions.json（0600），可撤销/轮换/上限。
 * cookie 只携带随机 token，服务端按 token 查 Session → User。
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Session, SessionRecord } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";

const DEFAULT_MAX_SESSIONS = 100;

export class SessionStore {
  private readonly file: string;
  private sessions = new Map<string, SessionRecord>();
  private readonly maxSessions: number;

  constructor(dataDir: string, options: { maxSessions?: number } = {}) {
    this.file = path.join(dataDir, "sessions.json");
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      if (!Array.isArray(raw)) throw new Error("sessions.json 不是数组");
      this.sessions = new Map(
        raw
          .filter((s): s is SessionRecord => Boolean(s && typeof s === "object" && typeof (s as SessionRecord).id === "string"))
          .map((s) => [s.id, s]),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        this.sessions = new Map();
      } else {
        throw new Error(`会话数据文件损坏，拒绝以空数据启动：${this.file}（${String(error)}）`);
      }
    }
    await this.pruneExpired();
  }

  private writeChain: Promise<void> = Promise.resolve();

  flush(): Promise<void> {
    return this.writeChain;
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify([...this.sessions.values()])) as unknown;
    const run = this.writeChain.then(async () => {
      await atomicWriteJson(this.file, snapshot);
    });
    this.writeChain = run.catch(() => undefined);
    await run;
  }

  private async pruneExpired(): Promise<void> {
    const now = Date.now();
    let changed = false;
    for (const [id, s] of this.sessions) {
      if (s.expiresAt <= now) { this.sessions.delete(id); changed = true; }
    }
    if (changed) await this.persist();
  }

  /** 创建新会话，返回会话记录（含 token） */
  async create(userId: string, ttlMs: number): Promise<SessionRecord> {
    await this.pruneExpired();
    const record: SessionRecord = {
      id: randomBytes(16).toString("hex"),
      token: randomBytes(32).toString("hex"),
      userId,
      expiresAt: Date.now() + ttlMs,
      createdAt: Date.now(),
    };
    this.sessions.set(record.id, record);
    // 上限：超出时删除该用户最早的会话
    const userSessions = [...this.sessions.values()].filter((s) => s.userId === userId).sort((a, b) => a.createdAt - b.createdAt);
    while (userSessions.length > this.maxSessions) {
      const oldest = userSessions.shift();
      if (oldest) this.sessions.delete(oldest.id);
    }
    await this.persist();
    return record;
  }

  /** 按 cookie token 解析有效会话 */
  resolve(token: string | undefined): Session | null {
    if (!token) return null;
    for (const s of this.sessions.values()) {
      if (s.token === token && s.expiresAt > Date.now()) {
        return { id: s.id, userId: s.userId, expiresAt: s.expiresAt };
      }
    }
    return null;
  }

  /**
   * 滑动续期：token 有效时把过期时间顺延 ttlMs。
   * minIntervalMs > 0 时，距上次续期不足该间隔则不写盘，避免每个请求都持久化。
   */
  async touch(
    token: string | undefined,
    ttlMs: number,
    minIntervalMs = 0,
  ): Promise<{ renewed: boolean; expiresAt: number } | null> {
    if (!token || ttlMs <= 0) return null;
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.token !== token) continue;
      if (s.expiresAt <= now) return null;
      const nextExpiresAt = now + ttlMs;
      if (nextExpiresAt - s.expiresAt < Math.max(0, minIntervalMs)) {
        return { renewed: false, expiresAt: s.expiresAt };
      }
      s.expiresAt = nextExpiresAt;
      await this.persist();
      return { renewed: true, expiresAt: nextExpiresAt };
    }
    return null;
  }

  /** 撤销单个会话（按 id） */
  async revoke(sessionId: string): Promise<boolean> {
    const ok = this.sessions.delete(sessionId);
    if (ok) await this.persist();
    return ok;
  }

  /** 轮换用户所有会话（改密码后调用）：撤销全部，返回数量 */
  async revokeAllForUser(userId: string): Promise<number> {
    let count = 0;
    for (const [id, s] of this.sessions) {
      if (s.userId === userId) { this.sessions.delete(id); count++; }
    }
    if (count) await this.persist();
    return count;
  }

  /** 列出某用户的会话（不含 token） */
  listForUser(userId: string): Session[] {
    return [...this.sessions.values()]
      .filter((s) => s.userId === userId && s.expiresAt > Date.now())
      .map((s) => ({ id: s.id, userId: s.userId, expiresAt: s.expiresAt }));
  }
}
