/**
 * Gateway 运维支撑：
 * - 定期数据快照备份（JSON 文件复制到 dataDir/backups/<时间戳>/，按保留份数清理）
 * - 登录失败限流（内存滑动窗口，防止暴力尝试）
 */
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { HttpError } from "@hl/contracts";

export interface GatewayBackupEntry {
  name: string;
  size: number;
  sha256: string;
}

export interface GatewayBackupSummary {
  id: string;
  createdAt: string;
  reason: string;
  files: string[];
  entries?: GatewayBackupEntry[];
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export class GatewayBackupManager {
  private readonly dataDir: string;
  private readonly backupDir: string;
  private readonly keep: number;
  private readonly intervalMs: number;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    dataDir: string,
    options: {
      intervalMs?: number;
      keep?: number;
      logger?: (event: Record<string, unknown>) => void;
    } = {},
  ) {
    this.dataDir = dataDir;
    this.backupDir = path.join(dataDir, "backups");
    this.keep = Math.max(1, options.keep ?? parsePositiveInt(process.env.HL_GATEWAY_BACKUP_KEEP, 7));
    const envHours = parsePositiveInt(process.env.HL_GATEWAY_BACKUP_INTERVAL_HOURS, 24);
    this.intervalMs = options.intervalMs ?? envHours * 60 * 60 * 1000;
    this.logger = options.logger;
  }

  async init(): Promise<void> {
    await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
    await this.prune();
    if ((await this.list()).length === 0) {
      const files = await this.listDataFiles();
      if (files.length > 0) await this.backup("startup");
    }
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.backup("scheduled").catch((error) => {
          this.logger?.({ event: "gateway.backup.failed", error: String(error) });
        });
      }, Math.max(60_000, this.intervalMs));
      this.timer.unref?.();
    }
  }

  private async listDataFiles(): Promise<string[]> {
    const out: string[] = [];
    let entries: string[];
    try {
      entries = await readdir(this.dataDir);
    } catch {
      return out;
    }
    for (const name of entries.sort()) {
      if (!name.endsWith(".json")) continue;
      try {
        const info = await stat(path.join(this.dataDir, name));
        if (info.isFile()) out.push(name);
      } catch {
        // ignore disappearing file
      }
    }
    return out;
  }

  async backup(reason = "manual"): Promise<GatewayBackupSummary> {
    const run = this.chain.then(async () => {
      await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
      const created = new Date();
      const id = created.toISOString().replace(/[:.]/g, "-");
      const dir = path.join(this.backupDir, id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const files = await this.listDataFiles();
      const copied: string[] = [];
      const entries: GatewayBackupEntry[] = [];
      for (const name of files) {
        try {
          const source = path.join(this.dataDir, name);
          const destination = path.join(dir, name);
          await copyFile(source, destination);
          const data = await readFile(destination);
          copied.push(name);
          entries.push({ name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
        } catch {
          // 某个文件写入中/不存在时跳过，整体备份仍可成功
        }
      }
      const summary: GatewayBackupSummary = {
        id,
        createdAt: created.toISOString(),
        reason,
        files: copied,
        entries,
      };
      await writeFile(path.join(dir, "manifest.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
      await this.prune();
      this.logger?.({ event: "gateway.backup.created", id, files: copied.length, reason });
      return summary;
    });
    this.chain = run.catch(() => undefined);
    return await run;
  }

  private async prune(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.backupDir);
    } catch {
      return;
    }
    const dirs: Array<{ name: string; id: string }> = [];
    for (const name of entries) {
      try {
        const info = await stat(path.join(this.backupDir, name));
        if (info.isDirectory()) dirs.push({ name, id: name });
      } catch {
        // ignore
      }
    }
    dirs.sort((a, b) => b.id.localeCompare(a.id));
    for (const stale of dirs.slice(this.keep)) {
      await rm(path.join(this.backupDir, stale.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async list(): Promise<GatewayBackupSummary[]> {
    let entries: string[];
    try {
      entries = await readdir(this.backupDir);
    } catch {
      return [];
    }
    const out: GatewayBackupSummary[] = [];
    for (const name of entries) {
      try {
        const info = await stat(path.join(this.backupDir, name));
        if (!info.isDirectory()) continue;
        const raw = JSON.parse(await readFile(path.join(this.backupDir, name, "manifest.json"), "utf8")) as Partial<GatewayBackupSummary>;
        const entries = Array.isArray(raw.entries)
          ? raw.entries
              .filter(
                (entry): entry is GatewayBackupEntry =>
                  Boolean(
                    entry &&
                      typeof entry === "object" &&
                      typeof (entry as GatewayBackupEntry).name === "string" &&
                      typeof (entry as GatewayBackupEntry).size === "number" &&
                      typeof (entry as GatewayBackupEntry).sha256 === "string",
                  ),
              )
          : undefined;
        out.push({
          id: name,
          createdAt: typeof raw.createdAt === "string" ? raw.createdAt : info.mtime.toISOString(),
          reason: typeof raw.reason === "string" ? raw.reason : "unknown",
          files: Array.isArray(raw.files) ? raw.files.filter((item): item is string => typeof item === "string") : [],
          ...(entries ? { entries } : {}),
        });
      } catch {
        // 非法/未完成备份目录忽略
      }
    }
    return out.sort((a, b) => b.id.localeCompare(a.id));
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(maxAttempts = 30, windowMs = 5 * 60_000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.attempts) {
      if (entry.resetAt <= now) this.attempts.delete(key);
    }
  }

  check(key: string): void {
    const now = Date.now();
    this.prune(now);
    const entry = this.attempts.get(key);
    if (entry && entry.resetAt > now && entry.count >= this.maxAttempts) {
      throw new HttpError(429, "LOGIN_RATE_LIMITED", "登录尝试过于频繁，请稍后再试");
    }
  }

  fail(key: string): void {
    const now = Date.now();
    const existing = this.attempts.get(key);
    if (!existing || existing.resetAt <= now) {
      this.attempts.set(key, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    existing.count += 1;
  }

  success(key: string): void {
    this.attempts.delete(key);
  }
}

/** 通用固定窗口限流：达到上限时抛 429，用于好友请求/私聊发送/Host 通知等写操作 */
export class RateLimiter {
  private readonly maxAttempts: number;
  private readonly code: string;
  private readonly message: string;
  private readonly windowMs: number;
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(maxAttempts: number, windowMs: number, code: string, message: string) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.code = code;
    this.message = message;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.attempts) {
      if (entry.resetAt <= now) this.attempts.delete(key);
    }
  }

  consume(key: string, now = Date.now()): void {
    this.prune(now);
    const entry = this.attempts.get(key);
    if (entry && entry.resetAt > now) {
      if (entry.count >= this.maxAttempts) throw new HttpError(429, this.code, this.message);
      entry.count += 1;
      return;
    }
    this.attempts.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }
}

export function clientAddress(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}
