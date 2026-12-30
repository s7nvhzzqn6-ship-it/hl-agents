import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { GatewayAuditLog, type AuditEntry } from "../../packages/gateway/src/audit.ts";
import { GatewayPushHub } from "../../packages/gateway/src/push.ts";
import {
  gatewayPushAuditMigrations,
  importLegacyAuditJsonIfNeeded,
  importLegacyPushJsonIfNeeded,
  MigrationRunner,
  pushAuditRuntimeMigration,
  SqliteAuditStore,
  SqliteDatabase,
  SqlitePushStore,
} from "../../packages/gateway/src/storage/index.ts";
import { gatewayRoomsMigrations } from "../../packages/gateway/src/storage/rooms-migrations.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

const SUBSCRIPTION_A = {
  endpoint: "https://push.example.com/device-a",
  keys: { p256dh: "p256dh-a", auth: "auth-a" },
};

const SUBSCRIPTION_B = {
  endpoint: "https://push.example.com/device-b",
  keys: { p256dh: "p256dh-b", auth: "auth-b" },
};

test("sqlite push/audit: migration 7 applies after 1-6 (rooms message extras is 8)", () => {
  assert.equal(pushAuditRuntimeMigration.version, 7);

  const fresh = new SqliteDatabase(":memory:");
  const afterSix = new SqliteDatabase(":memory:");
  try {
    const applied = new MigrationRunner(fresh, gatewayPushAuditMigrations).migrate();
    assert.deepEqual(applied, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(new MigrationRunner(fresh, gatewayPushAuditMigrations).migrate(), []);

    assert.deepEqual(new MigrationRunner(afterSix, gatewayRoomsMigrations).migrate(), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(new MigrationRunner(afterSix, gatewayPushAuditMigrations).migrate(), []);

    for (const db of [fresh, afterSix]) {
      const columns = (table: string) =>
        db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name);
      assert.deepEqual(
        columns("push_vapid").sort(),
        ["id", "private_key", "public_key", "subject", "updated_at"].sort(),
      );
      for (const column of [
        "endpoint",
        "id",
        "user_id",
        "subscription_json",
        "user_agent",
        "created_at",
        "updated_at",
      ]) {
        assert.ok(columns("push_subscriptions").includes(column), `missing push_subscriptions.${column}`);
      }
      assert.deepEqual(
        columns("audit_log").sort(),
        [
          "id",
          "action",
          "actor_user_id",
          "actor_name",
          "target_type",
          "target_id",
          "ip",
          "detail_json",
          "created_at",
        ].sort(),
      );
      const indexes = new Set(
        db
          .all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('push_subscriptions', 'audit_log')",
          )
          .map((row) => row.name),
      );
      assert.ok(indexes.has("idx_push_subscriptions_user_id"));
      assert.ok(indexes.has("idx_audit_log_created_at"));
    }
  } finally {
    fresh.close();
    afterSix.close();
  }
});

test("sqlite push: subscribe/status/unsubscribe, validation, user isolation and cleanup", async () => {
  const db = new SqliteDatabase(":memory:");
  try {
    const store = new SqlitePushStore(db);
    await store.init();

    const initial = store.status("alice");
    assert.match(initial.publicKey, /^[A-Za-z0-9_-]+$/);
    assert.equal(initial.subscriptionCount, 0);

    const afterSubscribe = await store.subscribe("alice", SUBSCRIPTION_A, "Device A UA");
    assert.equal(afterSubscribe.subscriptionCount, 1);
    assert.equal(afterSubscribe.publicKey, initial.publicKey);

    const second = await store.subscribe("alice", SUBSCRIPTION_B);
    assert.equal(second.subscriptionCount, 2);
    assert.equal(store.status("bob").subscriptionCount, 0);

    // 无效订阅（非 https/缺字段/过长）被拒绝
    await assert.rejects(
      () => store.subscribe("alice", { endpoint: "http://push.example.com/x", keys: SUBSCRIPTION_A.keys }),
      /INVALID_PUSH_SUBSCRIPTION/,
    );
    await assert.rejects(
      () => store.subscribe("alice", { endpoint: SUBSCRIPTION_A.endpoint, keys: { p256dh: "p" } }),
      /INVALID_PUSH_SUBSCRIPTION/,
    );

    // 同一 endpoint 再次订阅保留创建时间并更新最后使用时间与用户归属
    const before = store.allSubscriptions().find((entry) => entry.endpoint === SUBSCRIPTION_A.endpoint)!;
    assert.equal(before.createdAt <= before.lastUsedAt, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const resubscribed = await store.subscribe("bob", SUBSCRIPTION_A, "Bob UA");
    assert.equal(resubscribed.subscriptionCount, 1);
    assert.equal(store.status("alice").subscriptionCount, 1);
    const moved = store.allSubscriptions().find((entry) => entry.endpoint === SUBSCRIPTION_A.endpoint)!;
    assert.equal(moved.userId, "bob");
    assert.equal(moved.createdAt, before.createdAt);
    assert.equal(moved.lastUsedAt >= before.lastUsedAt, true);
    assert.equal(moved.userAgent, "Bob UA");

    // 他人不能取消不属于自己的订阅
    const otherAttempt = await store.unsubscribe("alice", SUBSCRIPTION_A.endpoint);
    assert.equal(otherAttempt.subscriptionCount, 1);
    assert.equal(store.status("bob").subscriptionCount, 1);

    const removed = await store.unsubscribe("bob", SUBSCRIPTION_A.endpoint);
    assert.equal(removed.subscriptionCount, 0);
    assert.equal(store.status("alice").subscriptionCount, 1);

    // cleanupUser 只清理该用户订阅
    await store.subscribe("bob", SUBSCRIPTION_A);
    await store.cleanupUser("alice");
    assert.equal(store.status("alice").subscriptionCount, 0);
    assert.equal(store.status("bob").subscriptionCount, 1);
  } finally {
    db.close();
  }
});

test("sqlite push: VAPID keys and subscriptions persist across reopen without regenerating keys", async () => {
  const dir = tempDir("hl-sqlite-push-reopen-");
  const dbPath = path.join(dir, "gateway.sqlite");
  let db = new SqliteDatabase(dbPath);
  try {
    const store = new SqlitePushStore(db);
    await store.init();
    const vapid = store.vapidKeys();
    assert.ok(vapid && vapid.publicKey && vapid.privateKey);
    await store.subscribe("alice", SUBSCRIPTION_A, "UA");
    await store.flush();
    db.close();

    db = new SqliteDatabase(dbPath);
    const reopened = new SqlitePushStore(db);
    await reopened.load();
    assert.deepEqual(reopened.vapidKeys(), vapid);
    assert.deepEqual(reopened.status("alice"), {
      publicKey: vapid.publicKey,
      subscriptionCount: 1,
    });
    const entry = reopened.allSubscriptions()[0]!;
    assert.equal(entry.id.length, 16);
    assert.equal(entry.userId, "alice");
    assert.equal(entry.userAgent, "UA");
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("sqlite push: legacy JSON import preserves VAPID/subscriptions and skips invalid rows", async () => {
  const dir = tempDir("hl-sqlite-push-import-");
  const db = new SqliteDatabase(":memory:");
  try {
    assert.equal(importLegacyPushJsonIfNeeded({ dataDir: dir, db }), null);

    const vapid = {
      publicKey: "legacy-public-key",
      privateKey: "legacy-private-key",
      subject: "mailto:legacy@example.com",
    };
    const createdAt = 1_700_000_000_000;
    const lastUsedAt = createdAt + 5_000;
    writeFileSync(path.join(dir, "gateway-push-vapid.json"), JSON.stringify(vapid), "utf8");
    writeFileSync(
      path.join(dir, "gateway-push-subscriptions.json"),
      JSON.stringify([
        {
          id: "sub-custom",
          userId: "alice",
          ...SUBSCRIPTION_A,
          createdAt,
          lastUsedAt,
          userAgent: "Legacy UA",
        },
        { userId: "alice", endpoint: "http://insecure.example", keys: SUBSCRIPTION_A.keys },
        { userId: "", ...SUBSCRIPTION_B },
        "not-an-object",
      ]),
      "utf8",
    );

    const result = importLegacyPushJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, { vapid: 1, subscriptions: 1, skipped: 3 });
    assert.equal(importLegacyPushJsonIfNeeded({ dataDir: dir, db }), null);

    const store = new SqlitePushStore(db);
    await store.init();
    assert.deepEqual(store.vapidKeys(), vapid);
    assert.deepEqual(store.status("alice"), {
      publicKey: vapid.publicKey,
      subscriptionCount: 1,
    });
    const entry = store.allSubscriptions()[0]!;
    assert.equal(entry.id, "sub-custom");
    assert.equal(entry.endpoint, SUBSCRIPTION_A.endpoint);
    assert.equal(entry.createdAt, createdAt);
    assert.equal(entry.lastUsedAt, lastUsedAt);
    assert.equal(entry.userAgent, "Legacy UA");
    assert.equal(existsSync(path.join(dir, "gateway-push-vapid.json")), true);
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("sqlite push: legacy import rejects corrupt files", async () => {
  const dir = tempDir("hl-sqlite-push-import-bad-");
  const db = new SqliteDatabase(":memory:");
  try {
    writeFileSync(path.join(dir, "gateway-push-vapid.json"), "{not json", "utf8");
    assert.throws(
      () => importLegacyPushJsonIfNeeded({ dataDir: dir, db }),
      /Failed to read legacy gateway-push-vapid\.json/,
    );
    rmSync(path.join(dir, "gateway-push-vapid.json"));
    writeFileSync(path.join(dir, "gateway-push-subscriptions.json"), "{not json", "utf8");
    assert.throws(
      () => importLegacyPushJsonIfNeeded({ dataDir: dir, db }),
      /Failed to read legacy gateway-push-subscriptions\.json/,
    );
    writeFileSync(path.join(dir, "gateway-push-subscriptions.json"), "{}", "utf8");
    assert.throws(
      () => importLegacyPushJsonIfNeeded({ dataDir: dir, db }),
      /must be a JSON array/,
    );
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("GatewayPushHub: SQLite delegation matches JSON status shapes and isolates users", async () => {
  const dir = tempDir("hl-push-hub-sqlite-");
  const db = new SqliteDatabase(":memory:");
  try {
    const events: Array<Record<string, unknown>> = [];
    const hub = new GatewayPushHub(dir, (event) => events.push(event), { database: db });
    await hub.init();
    assert.ok(hub.status("alice").publicKey.length > 0);
    assert.equal(hub.status("alice").subscriptionCount, 0);

    const subscribed = await hub.subscribe("alice", SUBSCRIPTION_A, "UA");
    assert.equal(subscribed.subscriptionCount, 1);
    assert.equal(hub.status("bob").subscriptionCount, 0);
    await assert.rejects(() => hub.subscribe("alice", { endpoint: "not-a-url" }), /INVALID_PUSH_SUBSCRIPTION/);
    assert.deepEqual(await hub.test("nobody"), { sent: 0, failed: 0 });

    const unsubscribedOther = await hub.unsubscribe("bob", SUBSCRIPTION_A.endpoint);
    assert.equal(unsubscribedOther.subscriptionCount, 0);
    assert.equal(hub.status("alice").subscriptionCount, 1);
    const unsubscribed = await hub.unsubscribe("alice", SUBSCRIPTION_A.endpoint);
    assert.equal(unsubscribed.subscriptionCount, 0);

    await hub.subscribe("alice", SUBSCRIPTION_A);
    await hub.cleanupUser("alice");
    assert.equal(hub.status("alice").subscriptionCount, 0);
    assert.equal(existsSync(path.join(dir, "gateway-push-vapid.json")), false);
    assert.ok(events.every((event) => !JSON.stringify(event).includes("private")));
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("GatewayPushHub: JSON default remains unchanged and persists to JSON files", async () => {
  const dir = tempDir("hl-push-hub-json-");
  try {
    const hub = new GatewayPushHub(dir);
    await hub.init();
    const publicKey = hub.status("alice").publicKey;
    assert.ok(publicKey.length > 0);
    assert.equal(existsSync(path.join(dir, "gateway-push-vapid.json")), true);

    await hub.subscribe("alice", SUBSCRIPTION_A, "UA");
    await hub.subscribe("bob", SUBSCRIPTION_B);
    assert.equal(hub.status("alice").subscriptionCount, 1);
    assert.equal(hub.status("bob").subscriptionCount, 1);
    await hub.flush();
    assert.equal(existsSync(path.join(dir, "gateway-push-subscriptions.json")), true);

    const reopened = new GatewayPushHub(dir);
    await reopened.init();
    assert.equal(reopened.status("alice").publicKey, publicKey);
    assert.equal(reopened.status("alice").subscriptionCount, 1);
    assert.equal(reopened.status("bob").subscriptionCount, 1);
    const unsubscribed = await reopened.unsubscribe("alice", SUBSCRIPTION_B.endpoint);
    assert.equal(unsubscribed.subscriptionCount, 1);
    assert.equal(reopened.status("bob").subscriptionCount, 1);
    await reopened.unsubscribe("alice", SUBSCRIPTION_A.endpoint);
    await reopened.flush();
    assert.equal(reopened.status("alice").subscriptionCount, 0);
  } finally {
    removeDir(dir);
  }
});

test("sqlite audit: record/list/filter/field truncation, retention trim and reopen persistence", async () => {
  const dir = tempDir("hl-sqlite-audit-");
  const dbPath = path.join(dir, "gateway.sqlite");
  let db = new SqliteDatabase(dbPath);
  try {
    const store = new SqliteAuditStore(db, { maxEntries: 3 });
    await store.load();
    assert.equal(store.count(), 0);

    const longActor = "a".repeat(100);
    const longAction = "x".repeat(120);
    store.record({
      action: longAction,
      actorUserId: "u1",
      actorName: longActor,
      targetType: "user",
      targetId: "target-1",
      ip: "127.0.0.1",
      detail: { ok: true, count: 2, note: "z".repeat(400), nested: { hidden: true } as unknown as string },
    });
    store.record({ action: "second", actorUserId: "u2", targetId: "target-2" });
    store.record({ action: "third", actorUserId: "u1", targetId: "target-3" });
    store.record({ action: "fourth", actorUserId: "u1", targetId: "target-4" });

    assert.equal(store.count(), 3);
    const list = store.list({ limit: 10 });
    assert.deepEqual(list.map((entry) => entry.action), ["fourth", "third", "second"]);
    assert.equal(list.some((entry) => entry.action === longAction), false);

    // filters and ordering
    assert.deepEqual(store.list({ actorUserId: "u1", limit: 10 }).map((entry) => entry.action), ["fourth", "third"]);
    assert.deepEqual(store.list({ targetId: "target-2" }).map((entry) => entry.action), ["second"]);
    assert.equal(store.list({ action: "missing" }).length, 0);

    // detail 清洗与截断（只保留 string/number/boolean）
    store.record({
      action: "cleaned",
      detail: { ok: false, n: 7, long: "q".repeat(400), nested: [1, 2] as unknown as string,
        obj: { a: 1 } as unknown as string },
    });
    const cleaned = store.list({ action: "cleaned" })[0]!;
    assert.deepEqual(cleaned.detail, { ok: false, n: 7, long: "q".repeat(300) });
    const cleanedDetail = cleaned.detail as Record<string, unknown> | undefined;
    assert.equal(cleanedDetail?.nested, undefined);
    assert.equal(cleanedDetail?.obj, undefined);

    // trim keeps newest 3 entries
    assert.deepEqual(store.list({ limit: 10 }).map((entry) => entry.action), ["cleaned", "fourth", "third"]);
    store.record({ action: longAction.slice(0, 80), actorName: longActor });
    const truncatedList = store.list({ limit: 1 });
    assert.equal(truncatedList[0]!.action.length, 80);
    assert.equal(truncatedList[0]!.actorName!.length, 64);

    const snapshot = store.list({ limit: 10 });
    db.close();

    db = new SqliteDatabase(dbPath);
    const reopened = new SqliteAuditStore(db, { maxEntries: 3 });
    await reopened.load();
    assert.equal(reopened.count(), 3);
    assert.deepEqual(reopened.list({ limit: 10 }), snapshot);
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("sqlite audit: legacy JSON import preserves fields/order, trims retention and rejects corrupt files", async () => {
  const dir = tempDir("hl-sqlite-audit-import-");
  const db = new SqliteDatabase(":memory:");
  try {
    assert.equal(importLegacyAuditJsonIfNeeded({ dataDir: dir, db }), null);
    writeFileSync(path.join(dir, "gateway-audit.json"), "{bad", "utf8");
    assert.throws(
      () => importLegacyAuditJsonIfNeeded({ dataDir: dir, db }),
      /Failed to read legacy gateway-audit\.json/,
    );
    writeFileSync(path.join(dir, "gateway-audit.json"), JSON.stringify({ nope: true }), "utf8");
    assert.throws(
      () => importLegacyAuditJsonIfNeeded({ dataDir: dir, db }),
      /must be a JSON array or \{ entries/,
    );

    const entries: AuditEntry[] = [
      {
        id: "a1",
        ts: 1000,
        action: "first",
        actorUserId: "u1",
        actorName: "Alice",
        targetType: "user",
        targetId: "t1",
        ip: "10.0.0.1",
        detail: { ok: true, text: "hello" },
      },
      {
        id: "a2",
        ts: 2000,
        action: "second",
        detail: { long: "x".repeat(305), ignored: { deep: true } as unknown as string },
      },
      { id: "a3", ts: 3000, action: "third" },
    ];
    writeFileSync(path.join(dir, "gateway-audit.json"), JSON.stringify({ entries }), "utf8");

    const result = importLegacyAuditJsonIfNeeded({ dataDir: dir, db, maxEntries: 2 });
    assert.deepEqual(result, { entries: 3, skipped: 0 });
    assert.equal(importLegacyAuditJsonIfNeeded({ dataDir: dir, db }), null);

    const store = new SqliteAuditStore(db, { maxEntries: 2 });
    // 导入时按数组末尾保留最新 2 条，列表按最新优先
    assert.deepEqual(store.list({ limit: 10 }).map((entry) => entry.id), ["a3", "a2"]);
    const a2 = store.list({ limit: 10 })[1]!;
    assert.deepEqual(a2, {
      id: "a2",
      ts: 2000,
      action: "second",
      detail: { long: "x".repeat(300) },
    });

    // array 旧格式 + 跳过格式错误条目
    rmSync(path.join(dir, "gateway-audit.json"));
    const db2 = new SqliteDatabase(":memory:");
    try {
      new MigrationRunner(db2, gatewayPushAuditMigrations).migrate();
      writeFileSync(
        path.join(dir, "gateway-audit.json"),
        JSON.stringify([
          { id: "b1", ts: 4000, action: "array-entry" },
          { ts: 5000, action: "missing-id" },
          "bad",
        ]),
        "utf8",
      );
      assert.deepEqual(importLegacyAuditJsonIfNeeded({ dataDir: dir, db: db2 }), {
        entries: 1,
        skipped: 2,
      });
      assert.deepEqual(
        new SqliteAuditStore(db2).list().map((entry) => entry.id),
        ["b1"],
      );
    } finally {
      db2.close();
    }
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("GatewayAuditLog: SQLite delegation and JSON default preserve list/count/flush semantics", async () => {
  const dir = tempDir("hl-audit-wrapper-");
  const db = new SqliteDatabase(":memory:");
  try {
    const events: Array<Record<string, unknown>> = [];
    const sqliteLog = new GatewayAuditLog(dir, { database: db, logger: (event) => events.push(event) });
    await sqliteLog.load();
    await sqliteLog.record({
      action: "user.create",
      actorUserId: "admin",
      actorName: "Admin",
      targetType: "user",
      targetId: "alice",
      ip: "127.0.0.1",
      detail: { role: "member" },
    });
    await sqliteLog.record({ action: "auth.login", actorUserId: "alice" });
    await sqliteLog.flush();

    assert.equal(sqliteLog.count(), 2);
    assert.deepEqual(sqliteLog.list().map((entry) => entry.action), ["auth.login", "user.create"]);
    assert.deepEqual(sqliteLog.list({ action: "user.create" })[0]?.detail, { role: "member" });
    assert.equal(sqliteLog.list({ actorUserId: "alice" }).length, 1);
    assert.equal(existsSync(path.join(dir, "gateway-audit.json")), false);
    assert.equal(events.length, 0);

    const reopened = new GatewayAuditLog(dir, db);
    await reopened.load();
    assert.equal(reopened.count(), 2);
    assert.deepEqual(reopened.list({ targetId: "alice" }).map((entry) => entry.action), ["user.create"]);

    // 默认 JSON 模式仍写入 gateway-audit.json 并可重新加载
    const jsonDir = path.join(dir, "json");
    const jsonLog = new GatewayAuditLog(jsonDir);
    await jsonLog.load();
    await jsonLog.record({ action: "host.register", actorUserId: "admin", targetId: "pc-1" });
    await jsonLog.flush();
    assert.equal(existsSync(path.join(jsonDir, "gateway-audit.json")), true);
    assert.equal(jsonLog.count(), 1);

    const jsonReopened = new GatewayAuditLog(jsonDir);
    await jsonReopened.load();
    assert.equal(jsonReopened.count(), 1);
    assert.deepEqual(jsonReopened.list()[0], jsonLog.list()[0]);
    assert.deepEqual(jsonReopened.list({ targetId: "pc-1" }).map((entry) => entry.action), ["host.register"]);
  } finally {
    db.close();
    removeDir(dir);
  }
});
