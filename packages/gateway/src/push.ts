/**
 * Gateway Push Hub：统一保存用户设备的 Web Push 订阅并发送离线通知。
 * VAPID 私钥与订阅仅保存在 Gateway 数据目录；通知载荷只含简短标题/正文/深链。
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { generateVAPIDKeys, sendNotification, setVapidDetails } from "web-push";
import { JsonPersistQueue, loadJsonState } from "./storage.ts";

export interface GatewayPushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

interface StoredSubscription {
  id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
  lastUsedAt: number;
  userAgent?: string;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const DEFAULT_VAPID_SUBJECT = "mailto:hl@localhost";

function normalizeSubscription(raw: unknown): { endpoint: string; p256dh: string; auth: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const endpoint = typeof record.endpoint === "string" ? record.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const keys = record.keys && typeof record.keys === "object" ? (record.keys as Record<string, unknown>) : {};
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh.trim() : "";
  const auth = typeof keys.auth === "string" ? keys.auth.trim() : "";
  if (!p256dh || !auth || p256dh.length > 512 || auth.length > 256) return null;
  return { endpoint, p256dh, auth };
}

export class GatewayPushHub {
  private readonly keysFile: string;
  private readonly subscriptionsFile: string;
  private readonly writer: JsonPersistQueue;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private vapid: VapidKeys | null = null;
  private subscriptions = new Map<string, StoredSubscription>();

  constructor(dataDir: string, logger?: (event: Record<string, unknown>) => void) {
    this.keysFile = path.join(dataDir, "gateway-push-vapid.json");
    this.subscriptionsFile = path.join(dataDir, "gateway-push-subscriptions.json");
    this.writer = new JsonPersistQueue(this.subscriptionsFile, logger);
    this.logger = logger;
  }

  async init(): Promise<void> {
    await this.loadOrCreateVapid();
    if (this.vapid) {
      setVapidDetails(this.vapid.subject, this.vapid.publicKey, this.vapid.privateKey);
    }
    const loaded = await loadJsonState<unknown[]>(
      this.subscriptionsFile,
      (raw) => (Array.isArray(raw) ? raw : null),
      { logger: this.logger },
    );
    for (const item of loaded.data ?? []) {
      if (!item || typeof item !== "object") continue;
      const record = item as Partial<StoredSubscription>;
      const normalized = normalizeSubscription({ endpoint: record.endpoint, keys: record.keys });
      if (!normalized || typeof record.userId !== "string" || !record.userId) continue;
      this.subscriptions.set(normalized.endpoint, {
        id: typeof record.id === "string" && record.id ? record.id : this.idFor(normalized.endpoint),
        userId: record.userId,
        endpoint: normalized.endpoint,
        keys: { p256dh: normalized.p256dh, auth: normalized.auth },
        createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
        lastUsedAt: typeof record.lastUsedAt === "number" ? record.lastUsedAt : Date.now(),
        ...(typeof record.userAgent === "string" && record.userAgent ? { userAgent: record.userAgent.slice(0, 200) } : {}),
      });
    }
  }

  private idFor(endpoint: string): string {
    return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
  }

  private async loadOrCreateVapid(): Promise<void> {
    const loaded = await loadJsonState<Partial<VapidKeys>>(
      this.keysFile,
      (raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const record = raw as Partial<VapidKeys>;
        if (typeof record.publicKey !== "string" || !record.publicKey) return null;
        if (typeof record.privateKey !== "string" || !record.privateKey) return null;
        return record;
      },
      { logger: this.logger },
    );
    const raw = loaded.data;
    if (raw) {
      this.vapid = {
        publicKey: raw.publicKey!,
        privateKey: raw.privateKey!,
        subject: typeof raw.subject === "string" && raw.subject ? raw.subject : process.env.HL_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT,
      };
      return;
    }
    const generated = generateVAPIDKeys();
    this.vapid = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: process.env.HL_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT,
    };
    // VAPID 新生成后立即持久化；用独立队列文件避免与订阅文件写入耦合
    await new JsonPersistQueue(this.keysFile, this.logger).persist(this.vapid);
  }

  private async persist(): Promise<void> {
    await this.writer.persist([...this.subscriptions.values()]);
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  status(userId: string): { publicKey: string; subscriptionCount: number } {
    let subscriptionCount = 0;
    for (const entry of this.subscriptions.values()) {
      if (entry.userId === userId) subscriptionCount += 1;
    }
    return { publicKey: this.vapid?.publicKey ?? "", subscriptionCount };
  }

  async subscribe(userId: string, raw: unknown, userAgent?: string): Promise<{ publicKey: string; subscriptionCount: number }> {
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

  async unsubscribe(userId: string, endpoint: string): Promise<{ publicKey: string; subscriptionCount: number }> {
    const existing = this.subscriptions.get(endpoint);
    if (existing && existing.userId === userId) {
      this.subscriptions.delete(endpoint);
      await this.persist();
    }
    return this.status(userId);
  }

  async notifyUsers(userIds: readonly string[], payload: GatewayPushPayload): Promise<{ sent: number; failed: number }> {
    if (!this.vapid || userIds.length === 0) return { sent: 0, failed: 0 };
    const wanted = new Set(userIds);
    const targets = [...this.subscriptions.values()].filter((entry) => wanted.has(entry.userId));
    if (targets.length === 0) return { sent: 0, failed: 0 };
    const body = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;
    const expired = new Set<string>();
    await Promise.all(targets.map(async (entry) => {
      try {
        await sendNotification(
          { endpoint: entry.endpoint, keys: { p256dh: entry.keys.p256dh, auth: entry.keys.auth } },
          body,
          { TTL: 3600, urgency: "normal" },
        );
        entry.lastUsedAt = Date.now();
        sent += 1;
      } catch (error) {
        failed += 1;
        const statusCode = error && typeof error === "object" && "statusCode" in error
          ? Number((error as { statusCode?: unknown }).statusCode)
          : undefined;
        if (statusCode === 404 || statusCode === 410) expired.add(entry.endpoint);
        else this.logger?.({ event: "gateway.push.send_failed", statusCode: statusCode ?? 0 });
      }
    }));
    if (expired.size > 0) {
      for (const endpoint of expired) this.subscriptions.delete(endpoint);
    }
    if (sent > 0 || expired.size > 0) await this.persist().catch(() => undefined);
    return { sent, failed };
  }

  async test(userId: string): Promise<{ sent: number; failed: number }> {
    return await this.notifyUsers([userId], {
      title: "hl · 测试通知",
      body: "通知已开启，任务完成、私聊和草稿提醒会在这里出现",
      url: "/",
      tag: "hl-push-test",
    });
  }

  async cleanupUser(userId: string): Promise<void> {
    let changed = false;
    for (const [endpoint, entry] of [...this.subscriptions]) {
      if (entry.userId === userId) {
        this.subscriptions.delete(endpoint);
        changed = true;
      }
    }
    if (changed) await this.persist().catch(() => undefined);
  }
}
