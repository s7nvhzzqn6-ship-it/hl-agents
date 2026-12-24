import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { generateVAPIDKeys, sendNotification, setVapidDetails } from "web-push";
import { atomicWriteJson } from "@hl/harness";

export interface StoredPushSubscription {
  id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
  lastUsedAt: number;
  userAgent?: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

export interface PushStatus {
  publicKey: string;
  subscriptionCount: number;
}

export interface RawPushSubscription {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown } | unknown;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const DEFAULT_VAPID_SUBJECT = "mailto:hl@localhost";
const MAX_ENDPOINT_LENGTH = 4096;

function normalizeSubscription(raw: RawPushSubscription): {
  endpoint: string;
  p256dh: string;
  auth: string;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const endpoint = typeof raw.endpoint === "string" ? raw.endpoint.trim() : "";
  if (!endpoint || endpoint.length > MAX_ENDPOINT_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const keys = raw.keys && typeof raw.keys === "object" ? (raw.keys as Record<string, unknown>) : {};
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh.trim() : "";
  const auth = typeof keys.auth === "string" ? keys.auth.trim() : "";
  if (!p256dh || !auth || p256dh.length > 512 || auth.length > 256) return null;
  return { endpoint, p256dh, auth };
}

/**
 * Web Push 订阅与投递。只保存推送端点与公钥，不保存任何对话内容；
 * VAPID 私钥与订阅文件均落在 dataDir/push/，权限由 atomicWriteJson 控制。
 */
export class PushService {
  private readonly dir: string;
  private readonly keysFile: string;
  private readonly subscriptionsFile: string;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private vapid: VapidKeys | null = null;
  private subscriptions = new Map<string, StoredPushSubscription>();

  constructor(options: { dataDir: string; logger?: (event: Record<string, unknown>) => void }) {
    this.dir = path.join(options.dataDir, "push");
    this.keysFile = path.join(this.dir, "vapid.json");
    this.subscriptionsFile = path.join(this.dir, "subscriptions.json");
    this.logger = options.logger;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.vapid = await this.loadOrCreateVapid();
    setVapidDetails(
      this.vapid.subject,
      this.vapid.publicKey,
      this.vapid.privateKey,
    );
    try {
      const raw = JSON.parse(await readFile(this.subscriptionsFile, "utf8")) as unknown;
      if (Array.isArray(raw)) {
        this.subscriptions.clear();
        for (const item of raw) {
          if (!item || typeof item !== "object") continue;
          const record = item as Partial<StoredPushSubscription>;
          const keys =
            record.keys && typeof record.keys === "object"
              ? (record.keys as { p256dh?: unknown; auth?: unknown })
              : {};
          const normalized = normalizeSubscription({
            endpoint: record.endpoint,
            keys,
          });
          if (!normalized || typeof record.userId !== "string" || !record.userId) continue;
          this.subscriptions.set(normalized.endpoint, {
            id: typeof record.id === "string" && record.id ? record.id : this.idFor(normalized.endpoint),
            userId: record.userId,
            endpoint: normalized.endpoint,
            keys: { p256dh: normalized.p256dh, auth: normalized.auth },
            createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
            lastUsedAt: typeof record.lastUsedAt === "number" ? record.lastUsedAt : Date.now(),
            ...(typeof record.userAgent === "string" && record.userAgent
              ? { userAgent: record.userAgent.slice(0, 200) }
              : {}),
          });
        }
      }
    } catch {
      this.subscriptions.clear();
    }
  }

  private idFor(endpoint: string): string {
    return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
  }

  private async loadOrCreateVapid(): Promise<VapidKeys> {
    try {
      const raw = JSON.parse(await readFile(this.keysFile, "utf8")) as Partial<VapidKeys>;
      if (
        typeof raw.publicKey === "string" &&
        raw.publicKey &&
        typeof raw.privateKey === "string" &&
        raw.privateKey
      ) {
        return {
          publicKey: raw.publicKey,
          privateKey: raw.privateKey,
          subject:
            typeof raw.subject === "string" && raw.subject
              ? raw.subject
              : process.env.HL_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT,
        };
      }
    } catch {
      // 首次启动生成新密钥
    }
    const generated = generateVAPIDKeys();
    const keys: VapidKeys = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: process.env.HL_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT,
    };
    await atomicWriteJson(this.keysFile, keys);
    return keys;
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.subscriptionsFile, [...this.subscriptions.values()]);
  }

  publicKey(): string {
    return this.vapid?.publicKey ?? "";
  }

  status(userId: string): PushStatus {
    let subscriptionCount = 0;
    for (const entry of this.subscriptions.values()) {
      if (entry.userId === userId) subscriptionCount += 1;
    }
    return { publicKey: this.publicKey(), subscriptionCount };
  }

  async subscribe(
    userId: string,
    raw: RawPushSubscription,
    userAgent?: string,
  ): Promise<PushStatus> {
    const normalized = normalizeSubscription(raw);
    if (!normalized) throw new Error("INVALID_PUSH_SUBSCRIPTION");
    const existing = this.subscriptions.get(normalized.endpoint);
    this.subscriptions.set(normalized.endpoint, {
      id: existing?.id ?? this.idFor(normalized.endpoint),
      userId,
      endpoint: normalized.endpoint,
      keys: { p256dh: normalized.p256dh, auth: normalized.auth },
      createdAt: existing?.createdAt ?? Date.now(),
      lastUsedAt: Date.now(),
      ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}),
    });
    await this.persist();
    return this.status(userId);
  }

  async unsubscribe(userId: string, endpoint: string): Promise<PushStatus> {
    const existing = this.subscriptions.get(endpoint);
    if (existing && existing.userId === userId) {
      this.subscriptions.delete(endpoint);
      await this.persist();
    }
    return this.status(userId);
  }

  /** 发送给指定用户；返回 union 统计，404/410 自动清理失效订阅。 */
  async notifyUsers(
    userIds: readonly string[],
    payload: PushPayload,
  ): Promise<{ sent: number; failed: number }> {
    if (!this.vapid || userIds.length === 0) return { sent: 0, failed: 0 };
    const wanted = new Set(userIds);
    const targets = [...this.subscriptions.values()].filter((entry) => wanted.has(entry.userId));
    if (targets.length === 0) return { sent: 0, failed: 0 };
    const body = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;
    const expired = new Set<string>();
    await Promise.all(
      targets.map(async (entry) => {
        try {
          await sendNotification(
            {
              endpoint: entry.endpoint,
              keys: { p256dh: entry.keys.p256dh, auth: entry.keys.auth },
            },
            body,
            { TTL: 3600, urgency: "normal" },
          );
          entry.lastUsedAt = Date.now();
          sent += 1;
        } catch (error) {
          failed += 1;
          const statusCode =
            error && typeof error === "object" && "statusCode" in error
              ? Number((error as { statusCode?: unknown }).statusCode)
              : undefined;
          if (statusCode === 404 || statusCode === 410) {
            expired.add(entry.endpoint);
          } else {
            this.logger?.({
              channel: "push",
              event: "push.send_failed",
              id: entry.id,
              statusCode: statusCode ?? 0,
            });
          }
        }
      }),
    );
    if (expired.size > 0) {
      for (const endpoint of expired) this.subscriptions.delete(endpoint);
    }
    if (sent > 0 || expired.size > 0) await this.persist().catch(() => undefined);
    return { sent, failed };
  }

  async test(userId: string): Promise<{ sent: number; failed: number }> {
    return await this.notifyUsers([userId], {
      title: "hl · 测试通知",
      body: "通知已开启，点此打开",
      url: "/",
      tag: "hl-test",
    });
  }
}
