/**
 * Gateway Push Hub：统一保存用户设备的 Web Push 订阅并发送离线通知。
 * VAPID 私钥与订阅仅保存在 Gateway 数据目录（或注入的 SQLite 数据库）；
 * 通知载荷只含简短标题/正文/深链。
 */
import path from "node:path";
import { generateVAPIDKeys, sendNotification, setVapidDetails } from "web-push";
import { SqliteDatabase } from "./storage/database.ts";
import {
  DEFAULT_VAPID_SUBJECT,
  normalizePushSubscription,
  pushSubscriptionId,
  SqlitePushStore,
  type PushSubscriptionRecord,
  type VapidKeys,
} from "./storage/sqlite-push.ts";
import { JsonPersistQueue, loadJsonState, type GatewayLogger } from "./storage.ts";

export interface GatewayPushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

/** GatewayPushHub 可选 SQLite 运行时配置；未提供 database 时保持 JSON 文件存储。 */
export interface GatewayPushHubOptions {
  database?: SqliteDatabase;
  logger?: GatewayLogger;
}

export class GatewayPushHub {
  private readonly keysFile: string;
  private readonly subscriptionsFile: string;
  private readonly writer: JsonPersistQueue;
  private readonly logger?: GatewayLogger;
  private readonly sqlite?: SqlitePushStore;
  private vapid: VapidKeys | null = null;
  private subscriptions = new Map<string, PushSubscriptionRecord>();

  constructor(
    dataDir: string,
    loggerOrOptions?: GatewayLogger | GatewayPushHubOptions | SqliteDatabase,
    maybeOptions: GatewayPushHubOptions | SqliteDatabase | GatewayLogger = {},
  ) {
    let logger: GatewayLogger | undefined;
    let options: GatewayPushHubOptions = {};
    const consume = (
      value: GatewayLogger | GatewayPushHubOptions | SqliteDatabase | undefined,
    ): void => {
      if (!value) return;
      if (typeof value === "function") {
        logger = value;
        return;
      }
      if (value instanceof SqliteDatabase) {
        options = { ...options, database: value };
        return;
      }
      if (typeof value === "object") {
        const { logger: optionLogger, ...rest } = value as GatewayPushHubOptions;
        if (typeof optionLogger === "function") logger = optionLogger;
        options = { ...options, ...rest };
      }
    };
    consume(loggerOrOptions);
    consume(maybeOptions);

    this.keysFile = path.join(dataDir, "gateway-push-vapid.json");
    this.subscriptionsFile = path.join(dataDir, "gateway-push-subscriptions.json");
    this.writer = new JsonPersistQueue(this.subscriptionsFile, logger);
    this.logger = logger;
    if (options.database) {
      this.sqlite = new SqlitePushStore(options.database, { logger });
    }
  }

  async init(): Promise<void> {
    if (this.sqlite) {
      await this.sqlite.load();
      const vapid = this.sqlite.vapidKeys();
      if (vapid) {
        setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
      }
      return;
    }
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
      const record = item as Partial<PushSubscriptionRecord>;
      const normalized = normalizePushSubscription({ endpoint: record.endpoint, keys: record.keys });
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
    return pushSubscriptionId(endpoint);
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
      // 环境变量优先：老版本把默认的 mailto:hl@localhost 写进了文件，
      // 这个 subject 会被 Apple Web Push 以 403 拒绝，配置了合法 subject 后应覆盖。
      const envSubject = process.env.HL_VAPID_SUBJECT?.trim();
      this.vapid = {
        publicKey: raw.publicKey!,
        privateKey: raw.privateKey!,
        subject: envSubject || (typeof raw.subject === "string" && raw.subject ? raw.subject : DEFAULT_VAPID_SUBJECT),
      };
      return;
    }
    const generated = generateVAPIDKeys();
    const envSubject = process.env.HL_VAPID_SUBJECT?.trim();
    this.vapid = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: envSubject || DEFAULT_VAPID_SUBJECT,
    };
    // VAPID 新生成后立即持久化；用独立队列文件避免与订阅文件写入耦合
    await new JsonPersistQueue(this.keysFile, this.logger).persist(this.vapid);
  }

  private async persist(): Promise<void> {
    await this.writer.persist([...this.subscriptions.values()]);
  }

  flush(): Promise<void> {
    if (this.sqlite) return this.sqlite.flush();
    return this.writer.flush();
  }

  status(userId: string): { publicKey: string; subscriptionCount: number } {
    if (this.sqlite) return this.sqlite.status(userId);
    let subscriptionCount = 0;
    for (const entry of this.subscriptions.values()) {
      if (entry.userId === userId) subscriptionCount += 1;
    }
    return { publicKey: this.vapid?.publicKey ?? "", subscriptionCount };
  }

  async subscribe(userId: string, raw: unknown, userAgent?: string): Promise<{ publicKey: string; subscriptionCount: number }> {
    if (this.sqlite) return this.sqlite.subscribe(userId, raw, userAgent);
    const normalized = normalizePushSubscription(raw);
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
    if (this.sqlite) return this.sqlite.unsubscribe(userId, endpoint);
    const existing = this.subscriptions.get(endpoint);
    if (existing && existing.userId === userId) {
      this.subscriptions.delete(endpoint);
      await this.persist();
    }
    return this.status(userId);
  }

  async notifyUsers(userIds: readonly string[], payload: GatewayPushPayload): Promise<{ sent: number; failed: number }> {
    const vapid = this.sqlite ? this.sqlite.vapidKeys() : this.vapid;
    if (!vapid || userIds.length === 0) return { sent: 0, failed: 0 };
    const wanted = new Set(userIds);
    const targets: PushSubscriptionRecord[] = this.sqlite
      ? this.sqlite.listByUsers(userIds)
      : [...this.subscriptions.values()].filter((entry) => wanted.has(entry.userId));
    if (targets.length === 0) return { sent: 0, failed: 0 };
    const body = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;
    const expired = new Set<string>();
    const used: string[] = [];
    await Promise.all(targets.map(async (entry) => {
      try {
        await sendNotification(
          { endpoint: entry.endpoint, keys: { p256dh: entry.keys.p256dh, auth: entry.keys.auth } },
          body,
          { TTL: 3600, urgency: "normal" },
        );
        entry.lastUsedAt = Date.now();
        if (this.sqlite) used.push(entry.endpoint);
        sent += 1;
      } catch (error) {
        failed += 1;
        const statusCode = error && typeof error === "object" && "statusCode" in error
          ? Number((error as { statusCode?: unknown }).statusCode)
          : undefined;
        if (statusCode === 404 || statusCode === 410) expired.add(entry.endpoint);
        else {
          const responseBody =
            error && typeof error === "object" && "body" in error
              ? String((error as { body?: unknown }).body ?? "").slice(0, 200)
              : undefined;
          this.logger?.({
            event: "gateway.push.send_failed",
            statusCode: statusCode ?? 0,
            ...(responseBody ? { body: responseBody } : {}),
            ...(error instanceof Error && error.message ? { error: error.message.slice(0, 200) } : {}),
          });
        }
      }
    }));
    if (this.sqlite) {
      this.sqlite.applyDeliveryResults(used, [...expired]);
    } else {
      if (expired.size > 0) {
        for (const endpoint of expired) this.subscriptions.delete(endpoint);
      }
      if (sent > 0 || expired.size > 0) await this.persist().catch(() => undefined);
    }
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
    if (this.sqlite) return this.sqlite.cleanupUser(userId);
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
