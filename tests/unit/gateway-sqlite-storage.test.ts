import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  baselineMigrations,
  MigrationRunner,
  SqliteDatabase,
  SqliteDmRepository,
  SqliteHostRepository,
  SqliteOutboxRepository,
  SqliteSessionRepository,
  SqliteUserRepository,
  type Migration,
} from "../../packages/gateway/src/storage/index.ts";

function createStorage() {
  const db = new SqliteDatabase(":memory:");
  const runner = new MigrationRunner(db);
  runner.migrate();
  return {
    db,
    runner,
    users: new SqliteUserRepository(db),
    sessions: new SqliteSessionRepository(db),
    hosts: new SqliteHostRepository(db),
    dm: new SqliteDmRepository(db),
    outbox: new SqliteOutboxRepository(db),
  };
}

test("migrations: baseline applies once and is idempotent", () => {
  const db = new SqliteDatabase(":memory:");
  try {
    const runner = new MigrationRunner(db);
    assert.equal(runner.applied().length, 0);
    assert.deepEqual(
      runner.pending().map((m) => m.version),
      baselineMigrations.map((m) => m.version),
    );

    const first = runner.migrate();
    assert.deepEqual(first, [1]);
    assert.deepEqual(runner.migrate(), []);
    assert.deepEqual(
      runner.applied().map((row) => ({ version: row.version, name: row.name })),
      [{ version: 1, name: "initial_enterprise_baseline" }],
    );

    // A fresh runner over the same DB also sees everything applied.
    const secondRunner = new MigrationRunner(db);
    assert.deepEqual(secondRunner.migrate(), []);
    assert.deepEqual(secondRunner.pending(), []);

    const tables = new Set(
      db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name),
    );
    for (const expected of [
      "users",
      "sessions",
      "hosts",
      "host_members",
      "host_invites",
      "friend_groups",
      "friends",
      "friend_requests",
      "blocks",
      "dm_conversations",
      "dm_messages",
      "dm_reads",
      "outbox_events",
      "schema_migrations",
    ]) {
      assert.equal(tables.has(expected), true, `missing table ${expected}`);
    }
  } finally {
    db.close();
  }
});

test("migrations: ordered, transactional per migration, and detect name mismatch", () => {
  const db = new SqliteDatabase(":memory:");
  try {
    const ran: number[] = [];
    const migrations: Migration[] = [
      {
        version: 2,
        name: "second",
        up(inner) {
          ran.push(2);
          inner.exec("CREATE TABLE second_table (id TEXT PRIMARY KEY)");
        },
      },
      {
        version: 1,
        name: "first",
        up(inner) {
          ran.push(1);
          inner.exec("CREATE TABLE first_table (id TEXT PRIMARY KEY)");
        },
      },
      {
        version: 3,
        name: "broken",
        up(inner) {
          ran.push(3);
          inner.exec("CREATE TABLE partial_table (id TEXT PRIMARY KEY)");
          throw new Error("boom");
        },
      },
    ];
    const runner = new MigrationRunner(db, migrations);
    assert.throws(() => runner.migrate(), /boom/);
    // Versions 1 and 2 committed, version 3 rolled back including its DDL.
    assert.deepEqual(ran, [1, 2, 3]);
    assert.deepEqual(
      runner.applied().map((row) => row.version),
      [1, 2],
    );
    const partial = db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_table'",
    );
    assert.equal(partial, undefined);

    // Name mismatch for an already-applied version fails clearly.
    const renamed: Migration[] = migrations.slice(0, 2).map((m) =>
      m.version === 1 ? { ...m, name: "renamed" } : m,
    );
    assert.throws(() => new MigrationRunner(db, renamed).migrate(), /name mismatch/i);
  } finally {
    db.close();
  }
});

test("database: transaction rolls back and nested savepoints isolate failures", () => {
  const { db, users } = createStorage();
  try {
    assert.throws(() => {
      db.transaction(() => {
        db.run(
          "INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          "u-rollback",
          "rollback-user",
          "user",
          "hash",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        );
        throw new Error("abort");
      });
    }, /abort/);
    assert.equal(db.get("SELECT id FROM users WHERE id = ?", "u-rollback"), undefined);

    db.transaction(() => {
      db.run(
        "INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "u-outer-a",
        "outer-a",
        "user",
        "hash",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
      assert.throws(() => {
        db.transaction(() => {
          db.run(
            "INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            "u-inner",
            "inner",
            "user",
            "hash",
            "2026-01-01T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
          );
          throw new Error("inner abort");
        });
      }, /inner abort/);
      db.run(
        "INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "u-outer-b",
        "outer-b",
        "user",
        "hash",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
    });

    assert.ok(users);
    const ids = db
      .all<{ id: string }>("SELECT id FROM users ORDER BY id")
      .map((row) => row.id);
    assert.deepEqual(ids, ["u-outer-a", "u-outer-b"]);
  } finally {
    db.close();
  }
});

test("users: CRUD and unique username", async () => {
  const { db, users } = createStorage();
  try {
    const created = await users.create({
      id: "u1",
      username: "alice",
      passwordHash: "hash-1",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(created.username, "alice");
    assert.equal(created.role, "admin");
    assert.equal(created.createdAt, "2026-01-01T00:00:00.000Z");

    await users.create({ id: "u2", username: "bob", passwordHash: "hash-2" });
    await assert.rejects(
      () => users.create({ id: "u3", username: "alice", passwordHash: "hash-3" }),
      /UNIQUE|constraint/i,
    );

    assert.equal((await users.findById("u1"))?.username, "alice");
    assert.equal(await users.findById("missing"), null);
    assert.equal((await users.findByUsername("bob"))?.id, "u2");
    assert.equal(await users.findByUsername("nobody"), null);

    const all = await users.list();
    assert.deepEqual(
      all.map((u) => u.id),
      ["u1", "u2"],
    );
    const paged = await users.list({ limit: 1, offset: 1 });
    assert.deepEqual(
      paged.map((u) => u.id),
      ["u2"],
    );

    assert.equal(await users.updatePassword("u1", "hash-new"), true);
    assert.equal((await users.findById("u1"))?.passwordHash, "hash-new");
    assert.equal(await users.updatePassword("missing", "x"), false);

    assert.equal(await users.updateRole("u2", "moderator"), true);
    assert.equal((await users.findById("u2"))?.role, "moderator");
    assert.equal(await users.updateRole("missing", "admin"), false);

    assert.equal(await users.delete("u2"), true);
    assert.equal(await users.delete("u2"), false);
    assert.equal(await users.findById("u2"), null);
  } finally {
    db.close();
  }
});

test("sessions: create, lookup, revoke, revokeAll and deleteExpired", async () => {
  const { db, users, sessions } = createStorage();
  try {
    await users.create({ id: "u1", username: "alice", passwordHash: "h" });
    await users.create({ id: "u2", username: "bob", passwordHash: "h" });

    const s1 = await sessions.create({
      tokenHash: "t1",
      userId: "u1",
      expiresAt: "2026-12-31T00:00:00.000Z",
      userAgent: "test-agent",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(s1.tokenHash, "t1");
    assert.equal(s1.userAgent, "test-agent");
    assert.equal(s1.revokedAt, null);
    assert.equal(s1.lastSeenAt, "2026-01-01T00:00:00.000Z");

    await sessions.create({ tokenHash: "t2", userId: "u1", expiresAt: "2026-12-31T00:00:00.000Z" });
    await sessions.create({ tokenHash: "t3", userId: "u2", expiresAt: "2026-12-31T00:00:00.000Z" });
    await sessions.create({ tokenHash: "t4", userId: "u2", expiresAt: "2025-01-01T00:00:00.000Z" });

    assert.equal((await sessions.findByTokenHash("t1"))?.userId, "u1");
    assert.equal(await sessions.findByTokenHash("missing"), null);

    assert.equal(await sessions.revoke("t1", "2026-02-01T00:00:00.000Z"), true);
    assert.equal(await sessions.revoke("t1", "2026-02-02T00:00:00.000Z"), false);
    assert.equal((await sessions.findByTokenHash("t1"))?.revokedAt, "2026-02-01T00:00:00.000Z");

    assert.equal(await sessions.revokeAllForUser("u1"), 1);
    assert.equal(await sessions.revokeAllForUser("u1"), 0);
    assert.ok((await sessions.findByTokenHash("t2"))?.revokedAt);
    assert.equal((await sessions.findByTokenHash("t3"))?.revokedAt, null);

    assert.equal(await sessions.deleteExpired("2026-01-01T00:00:00.000Z"), 1);
    assert.equal(await sessions.findByTokenHash("t4"), null);
    assert.ok(await sessions.findByTokenHash("t3"));

    // Deleting a user cascades sessions.
    assert.equal(await users.delete("u2"), true);
    assert.equal(await sessions.findByTokenHash("t3"), null);
  } finally {
    db.close();
  }
});

test("hosts: CRUD, ownership filtering, heartbeat and member management", async () => {
  const { db, users, hosts } = createStorage();
  try {
    await users.create({ id: "owner", username: "owner", passwordHash: "h" });
    await users.create({ id: "member", username: "member", passwordHash: "h" });
    await users.create({ id: "other", username: "other", passwordHash: "h" });

    await assert.rejects(
      () =>
        hosts.create({
          id: "bad-host",
          ownerUserId: "missing-user",
          name: "bad",
          platform: "win32",
        }),
      /FOREIGN KEY|constraint/i,
    );

    const host = await hosts.create({
      id: "h1",
      ownerUserId: "owner",
      name: "desktop",
      platform: "win32",
      version: "1.0.0",
      endpoint: "https://example.invalid",
      secretHash: "secret",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(host.name, "desktop");
    assert.equal(host.ownerUserId, "owner");
    assert.equal(host.lastHeartbeatAt, null);

    await hosts.create({
      id: "h2",
      ownerUserId: "other",
      name: "other-desktop",
      platform: "linux",
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    assert.equal((await hosts.get("h1"))?.platform, "win32");
    assert.equal(await hosts.get("missing"), null);
    assert.deepEqual(
      (await hosts.listAll()).map((h) => h.id),
      ["h1", "h2"],
    );
    assert.deepEqual(
      (await hosts.listForUser("owner")).map((h) => h.id),
      ["h1"],
    );

    const member = await hosts.upsertMember("h1", "member", "guest");
    assert.equal(member.role, "guest");
    const promoted = await hosts.upsertMember("h1", "member", "admin");
    assert.equal(promoted.role, "admin");
    assert.equal(promoted.createdAt, member.createdAt);
    assert.equal((await hosts.listMembers("h1")).length, 1);
    assert.deepEqual(
      (await hosts.listForUser("member")).map((h) => h.id),
      ["h1"],
    );
    assert.deepEqual(await hosts.listForUser("other"), [await hosts.get("h2")]);

    assert.equal(await hosts.updateHeartbeat("h1", "2026-02-01T00:00:00.000Z"), true);
    const beat = await hosts.get("h1");
    assert.equal(beat?.lastHeartbeatAt, "2026-02-01T00:00:00.000Z");
    assert.equal(beat?.lastSeenAt, "2026-02-01T00:00:00.000Z");
    assert.equal(await hosts.updateHeartbeat("missing"), false);

    assert.equal(await hosts.removeMember("h1", "member"), true);
    assert.equal(await hosts.removeMember("h1", "member"), false);
    assert.deepEqual(await hosts.listMembers("h1"), []);

    await hosts.upsertMember("h1", "member", "guest");
    assert.equal(await hosts.remove("h1"), true);
    assert.equal(await hosts.remove("h1"), false);
    assert.equal(await hosts.get("h1"), null);
    assert.deepEqual(await hosts.listMembers("h1"), []);
  } finally {
    db.close();
  }
});

test("dm: conversation canonicalization, ordering, pagination, idempotency, reads", async () => {
  const { db, users, dm } = createStorage();
  try {
    await users.create({ id: "alice", username: "alice", passwordHash: "h" });
    await users.create({ id: "bob", username: "bob", passwordHash: "h" });
    await users.create({ id: "carol", username: "carol", passwordHash: "h" });

    await assert.rejects(() => dm.ensureConversation("alice", "alice"), /distinct/i);
    const bc = await dm.ensureConversation("carol", "bob");
    assert.equal(bc.userA, "bob");
    assert.equal(bc.userB, "carol");
    assert.equal((await dm.ensureConversation("bob", "carol")).id, bc.id);

    const ab1 = await dm.ensureConversation("bob", "alice", {
      id: "conv-ab",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(ab1.id, "conv-ab");
    assert.equal(ab1.userA, "alice");
    assert.equal(ab1.userB, "bob");
    const ab2 = await dm.ensureConversation("alice", "bob");
    assert.equal(ab2.id, "conv-ab");
    assert.equal(ab2.createdAt, "2026-01-01T00:00:00.000Z");

    // A second conversation bumps its updated_at when messaged and sorts to the top.
    const ac = await dm.ensureConversation("alice", "carol", { id: "conv-ac" });
    assert.equal(ac.userA, "alice");
    assert.equal(ac.userB, "carol");

    const msg1 = await dm.insertMessage({
      id: "m1",
      conversationId: "conv-ab",
      senderType: "user",
      senderUserId: "alice",
      content: "hello",
      clientMessageId: "client-1",
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    const msg2 = await dm.insertMessage({
      id: "m2",
      conversationId: "conv-ab",
      senderType: "user",
      senderUserId: "bob",
      content: "hi there",
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    const msg3 = await dm.insertMessage({
      id: "m3",
      conversationId: "conv-ab",
      senderType: "bot",
      senderBotId: "bot-1",
      onBehalfOfUserId: "alice",
      content: "bot reply",
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    const msg4 = await dm.insertMessage({
      id: "m4",
      conversationId: "conv-ab",
      senderType: "user",
      senderUserId: "alice",
      content: "later",
      createdAt: "2026-01-01T00:00:04.000Z",
    });

    // clientMessageId idempotency returns the original message and does not insert again.
    const duplicate = await dm.insertMessage({
      conversationId: "conv-ab",
      senderType: "user",
      senderUserId: "alice",
      content: "hello again",
      clientMessageId: "client-1",
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    assert.equal(duplicate.id, msg1.id);
    assert.equal(duplicate.content, "hello");
    assert.equal(db.all("SELECT id FROM dm_messages WHERE conversation_id = ?", "conv-ab").length, 4);

    assert.equal(msg2.senderUserId, "bob");
    assert.equal(msg3.senderBotId, "bot-1");
    assert.equal(msg3.onBehalfOfUserId, "alice");
    assert.equal(msg4.senderUserId, "alice");

    // Chronological ordering.
    const allMessages = await dm.listMessages("conv-ab");
    assert.deepEqual(
      allMessages.map((m) => m.id),
      ["m1", "m2", "m3", "m4"],
    );

    // Pagination: newest `limit` messages before a cursor, returned chronologically.
    const latestTwo = await dm.listMessages("conv-ab", { limit: 2 });
    assert.deepEqual(
      latestTwo.map((m) => m.id),
      ["m3", "m4"],
    );
    const page = await dm.listMessages("conv-ab", { limit: 2, before: "m3" });
    assert.deepEqual(
      page.map((m) => m.id),
      ["m1", "m2"],
    );
    assert.deepEqual(await dm.listMessages("conv-ab", { limit: 2, before: "m1" }), []);
    assert.deepEqual(await dm.listMessages("conv-ab", { before: "missing" }), []);
    // Positional (limit, before) form also works.
    assert.deepEqual(
      (await dm.listMessages("conv-ab", 1, "m4")).map((m) => m.id),
      ["m3"],
    );

    // Conversations list for alice ordered by most recent activity.
    await dm.insertMessage({
      conversationId: "conv-ac",
      senderType: "user",
      senderUserId: "alice",
      content: "yo carol",
      createdAt: "2026-01-01T00:00:10.000Z",
    });
    const conversations = await dm.listConversationsForUser("alice");
    assert.deepEqual(
      conversations.map((c) => c.id),
      ["conv-ac", "conv-ab"],
    );
    assert.equal((await dm.getConversation("conv-ab"))?.updatedAt, "2026-01-01T00:00:04.000Z");

    // Read markers and unread counts (own messages are not counted as unread).
    assert.equal(await dm.unreadCount("conv-ab", "alice"), 2); // msg2 (bob) + msg3 (bot)
    assert.equal(await dm.unreadCount("conv-ab", "bob"), 3); // msg1 + msg3 (bot) + msg4 from alice; own msg2 excluded
    const read = await dm.markRead("conv-ab", "alice", "m2", "2026-01-01T00:01:00.000Z");
    assert.equal(read.lastReadMessageId, "m2");
    assert.equal(read.readAt, "2026-01-01T00:01:00.000Z");
    assert.equal(await dm.unreadCount("conv-ab", "alice"), 1); // msg3 bot reply
    await dm.markRead("conv-ab", "alice", "m4");
    assert.equal(await dm.unreadCount("conv-ab", "alice"), 0);
    assert.equal((await dm.getRead("conv-ab", "alice"))?.lastReadMessageId, "m4");
    assert.equal(await dm.getRead("conv-ab", "bob"), null);
    await assert.rejects(
      () => dm.markRead("conv-ab", "bob", "missing-message"),
      /does not belong/,
    );
  } finally {
    db.close();
  }
});

test("outbox: appends atomically with business writes and dispatches in order", async () => {
  const { db, outbox } = createStorage();
  try {
    const seqs = db.transaction(() => {
      db.run(
        "INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "u1",
        "alice",
        "user",
        "hash",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
      const e1 = outbox.appendSync({
        type: "user.created",
        payload: { userId: "u1" },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const e2 = outbox.appendSync({
        type: "user.notified",
        payload: { userId: "u1", channels: ["email"] },
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      return [e1.seq, e2.seq];
    });
    assert.deepEqual(seqs, [1, 2]);
    assert.ok(db.get("SELECT id FROM users WHERE id = ?", "u1"));

    // Rolled-back transaction leaves neither business row nor outbox event.
    assert.throws(() => {
      db.transaction(() => {
        db.run(
          "INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          "u2",
          "bob",
          "user",
          "hash",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        );
        outbox.appendSync({ type: "user.created", payload: { userId: "u2" } });
        throw new Error("rollback outbox");
      });
    }, /rollback outbox/);
    assert.equal(db.get("SELECT id FROM users WHERE id = ?", "u2"), undefined);
    assert.equal(db.all("SELECT seq FROM outbox_events").length, 2);

    // Standalone async append wraps its own transaction.
    const e3 = await outbox.append({ type: "user.deleted", payload: { userId: "u3" } });
    assert.equal(e3.seq, 3);
    assert.equal(e3.dispatchedAt, null);
    assert.equal(e3.payloadJson, '{"userId":"u3"}');

    const pending = await outbox.pending();
    assert.deepEqual(
      pending.map((e) => e.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      pending.map((e) => e.type),
      ["user.created", "user.notified", "user.deleted"],
    );

    assert.equal(await outbox.markDispatched(2, "2026-01-02T00:00:00.000Z"), true);
    assert.equal(await outbox.markDispatched(2), false);
    const remaining = await outbox.pending();
    assert.deepEqual(
      remaining.map((e) => e.seq),
      [1, 3],
    );
    assert.equal(remaining[0]?.dispatchedAt, null);
    assert.equal((await outbox.pending(1)).length, 1);
  } finally {
    db.close();
  }
});

test("database: backupTo creates an openable consistent copy and healthCheck reports state", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hl-gateway-storage-"));
  const sourcePath = path.join(dir, "gateway.sqlite");
  const backupPath = path.join(dir, "backups", "gateway-backup.sqlite");
  let db: SqliteDatabase | undefined;
  let backupDb: SqliteDatabase | undefined;
  try {
    db = new SqliteDatabase(sourcePath);
    const health = db.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.foreignKeys, true);
    assert.equal(health.journalMode, "wal");

    const runner = new MigrationRunner(db);
    runner.migrate();
    const users = new SqliteUserRepository(db);
    await users.create({ id: "u1", username: "alice", passwordHash: "h" });

    assert.throws(() => db?.backupTo(sourcePath), /differ/i);
    assert.throws(() => db?.transaction(() => db?.backupTo(backupPath)), /transaction/i);
    assert.equal(existsSync(backupPath), false);

    db.backupTo(backupPath);
    assert.equal(existsSync(backupPath), true);
    assert.ok(statSync(backupPath).size > 0);

    // Overwriting an existing backup works too.
    db.backupTo(backupPath);

    db.close();
    assert.equal(db.healthCheck().ok, false);
    db = undefined;

    backupDb = new SqliteDatabase(backupPath);
    const backupHealth = backupDb.healthCheck();
    assert.equal(backupHealth.ok, true);
    const backupUser = await new SqliteUserRepository(backupDb).findById("u1");
    assert.equal(backupUser?.username, "alice");
    assert.deepEqual(
      new MigrationRunner(backupDb).applied().map((row) => row.version),
      [1],
    );
  } finally {
    backupDb?.close();
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
