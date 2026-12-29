import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HttpError, type User } from "@hl/contracts";
import { DmStore, type DmStoreOptions } from "../../packages/gateway/src/dm.ts";
import type { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";
import type { SocialStore } from "../../packages/gateway/src/social.ts";
import {
  dmRuntimeMigration,
  gatewayDmMigrations,
  importLegacyDmJsonIfNeeded,
  MigrationRunner,
  SqliteDatabase,
  SqliteDmStore,
} from "../../packages/gateway/src/storage/index.ts";

const TEST_USERS: Record<string, User> = {
  alice: { id: "alice", name: "Alice", role: "member" },
  bob: { id: "bob", name: "Bob", role: "member" },
  carol: { id: "carol", name: "Carol", role: "member" },
};

function makeEnv(options: { friends?: string[] } = {}) {
  const friends = new Set<string>(
    options.friends ??
      ["alice|bob", "alice|carol", "bob|carol"].map((value) => {
        const [a, b] = value.split("|");
        return a < b ? `${a}|${b}` : `${b}|${a}`;
      }),
  );
  const blocks = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const accounts = {
    user(id: string) {
      return TEST_USERS[id];
    },
    requireUserById(id: string) {
      const user = TEST_USERS[id];
      if (!user) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
      return user;
    },
  } as unknown as GatewayAccounts;
  const social = {
    areFriends(a: string, b: string) {
      return friends.has(pairKey(a, b));
    },
    isBlockedBetween(a: string, b: string) {
      return blocks.has(`${a}|${b}`) || blocks.has(`${b}|${a}`);
    },
  } as unknown as SocialStore;
  return {
    accounts,
    social,
    addFriend(a: string, b: string) {
      friends.add(pairKey(a, b));
    },
    removeFriend(a: string, b: string) {
      friends.delete(pairKey(a, b));
    },
    block(a: string, b: string) {
      blocks.add(`${a}|${b}`);
    },
    unblock(a: string, b: string) {
      blocks.delete(`${a}|${b}`);
    },
  };
}

function seedUsers(db: SqliteDatabase): void {
  for (const id of Object.keys(TEST_USERS)) {
    db.run(
      `INSERT OR IGNORE INTO users
         (id, username, role, password_hash, salt, created_at, updated_at, failed_attempts, locked_until)
       VALUES (?, ?, 'member', 'hash', 'salt', ?, ?, 0, NULL)`,
      id,
      id,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  }
}

function makeSqlite(file = ":memory:") {
  const env = makeEnv();
  const db = new SqliteDatabase(file);
  new MigrationRunner(db, gatewayDmMigrations).migrate();
  seedUsers(db);
  const store = new SqliteDmStore(db, env.accounts, env.social);
  return { db, store, env };
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function expectCode(action: () => unknown, code: string, status?: number): Promise<void> {
  await assert.rejects(
    async () => {
      await action();
    },
    (error: unknown) => {
      assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
      assert.equal(error.code, code);
      if (status !== undefined) assert.equal(error.status, status);
      return true;
    },
  );
}

test("sqlite dm: migration 4 applies after baseline/auth/hosts and adds dm runtime state", () => {
  assert.equal(dmRuntimeMigration.version, 4);
  const db = new SqliteDatabase(":memory:");
  try {
    const applied = new MigrationRunner(db, gatewayDmMigrations).migrate();
    assert.deepEqual(applied, [1, 2, 3, 4]);
    const columns = db
      .all<{ name: string }>("PRAGMA table_info(dm_conversations)")
      .map((row) => row.name);
    assert.ok(columns.includes("prefs_json"));
    const index = db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_dm_messages_bot_reply'",
    );
    assert.ok(index);
  } finally {
    db.close();
  }
});

test("sqlite dm: conversation canonicalization, open/find/list/participants and errors", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const opened = await store.openConversation("alice", "bob");
    assert.ok(opened.id.startsWith("dm-"));
    assert.deepEqual(
      opened.participants.map((user) => user.id),
      ["alice", "bob"],
    );
    assert.equal(opened.muted, false);
    assert.equal(opened.archived, false);
    assert.equal(opened.unread, 0);
    assert.deepEqual(opened.botPolicy, {
      mode: "off",
      allowBotReplies: true,
      peerAllowsBotReplies: true,
    });

    const reopened = await store.openConversation("bob", "alice");
    assert.equal(reopened.id, opened.id);
    assert.deepEqual(
      reopened.participants.map((user) => user.id),
      ["bob", "alice"],
    );

    const between = store.findConversationBetween("alice", "bob");
    assert.equal(between?.id, opened.id);
    assert.equal(store.findConversationBetween("alice", "alice"), null);

    assert.deepEqual(
      store.listConversations("alice").map((c) => c.id),
      [opened.id],
    );
    assert.deepEqual(store.listConversations("carol"), []);

    await expectCode(() => store.openConversation("alice", "alice"), "SELF_DM", 422);
    await expectCode(() => store.openConversation("alice", "missing"), "USER_NOT_FOUND", 404);

    env.removeFriend("alice", "bob");
    await expectCode(() => store.openConversation("alice", "bob"), "NOT_FRIENDS", 403);
    env.addFriend("alice", "bob");
    env.block("bob", "alice");
    await expectCode(() => store.openConversation("alice", "bob"), "BLOCKED", 403);
    env.unblock("bob", "alice");

    await expectCode(
      async () => store.getConversation("carol", opened.id),
      "FORBIDDEN",
      403,
    );
    assert.throws(
      () => store.getConversation("alice", "missing-conversation"),
      (error: unknown) => error instanceof HttpError && error.code === "CONVERSATION_NOT_FOUND",
    );
  } finally {
    db.close();
  }
});

test("sqlite dm: messages ordering, pagination, idempotency, validation and monotonic timestamps", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const conversation = await store.openConversation("alice", "bob");
    const id = conversation.id;

    const first = await store.sendMessage("alice", id, { content: "hello", clientMessageId: " c1 " });
    assert.equal(first.message.content, "hello");
    assert.equal(first.message.clientMessageId, "c1");
    assert.equal(first.conversation.lastMessage?.id, first.message.id);
    assert.equal(first.conversation.unread, 0);

    const second = await store.sendMessage("bob", id, { content: "hi there" });
    assert.ok(second.message.createdAt > first.message.createdAt);
    assert.ok(second.conversation.updatedAt >= second.message.createdAt);

    const third = await store.sendMessage("alice", id, { content: "third" });
    assert.ok(third.message.createdAt > second.message.createdAt);

    // Same sender + same clientMessageId returns original message.
    const duplicate = await store.sendMessage("alice", id, {
      content: "changed content",
      clientMessageId: "c1",
    });
    assert.equal(duplicate.message.id, first.message.id);
    assert.equal(duplicate.message.content, "hello");

    // Different sender may reuse the same clientMessageId (scoped unique index).
    const bobSameClientId = await store.sendMessage("bob", id, {
      content: "bob same id",
      clientMessageId: "c1",
    });
    assert.notEqual(bobSameClientId.message.id, first.message.id);

    const all = store.listMessages("alice", id);
    assert.deepEqual(
      all.messages.map((m) => m.content),
      ["hello", "hi there", "third", "bob same id"],
    );
    assert.equal(all.hasMore, false);

    const latestTwo = store.listMessages("alice", id, { limit: 2 });
    assert.deepEqual(
      latestTwo.messages.map((m) => m.content),
      ["third", "bob same id"],
    );
    assert.equal(latestTwo.hasMore, true);

    const older = store.listMessages("alice", id, {
      limit: 2,
      before: third.message.createdAt,
    });
    assert.deepEqual(
      older.messages.map((m) => m.content),
      ["hello", "hi there"],
    );
    assert.equal(older.hasMore, false);

    await expectCode(
      async () => store.sendMessage("alice", id, { content: "   " }),
      "EMPTY_MESSAGE",
      422,
    );
    await expectCode(
      async () => store.sendMessage("alice", id, { content: "x".repeat(4001) }),
      "MESSAGE_TOO_LONG",
      422,
    );
    await expectCode(
      async () => store.sendMessage("alice", id, { content: 123 as unknown as string }),
      "INVALID_CONTENT",
      422,
    );

    env.removeFriend("alice", "bob");
    await expectCode(
      async () => store.sendMessage("alice", id, { content: "x" }),
      "NOT_FRIENDS",
      403,
    );
    env.addFriend("alice", "bob");
    env.block("bob", "alice");
    await expectCode(
      async () => store.sendMessage("alice", id, { content: "x" }),
      "BLOCKED",
      403,
    );
    env.unblock("bob", "alice");
  } finally {
    db.close();
  }
});

test("sqlite dm: retention truncation and load-time trim clear trimmed read pointers", async () => {
  const { db, store } = makeSqlite();
  try {
    const conversation = await store.openConversation("alice", "bob");
    const id = conversation.id;
    const sent = [];
    for (let i = 1; i <= 5; i++) {
      sent.push((await store.sendMessage("alice", id, { content: `m${i}`, clientMessageId: `c${i}` })).message);
    }
    await store.markRead("bob", id, { messageId: sent[1].id });
    assert.equal(store.getConversation("bob", id).unread, 3); // m3? own? all from alice: m3,m4,m5 = 3

    const trimmed = new SqliteDmStore(db, makeEnv().accounts, makeEnv().social, {
      maxMessagesPerConversation: 3,
    });
    await trimmed.load();
    const listed = trimmed.listMessages("bob", id, { limit: 50 });
    assert.deepEqual(
      listed.messages.map((m) => m.content),
      ["m3", "m4", "m5"],
    );
    // Bob's read pointer pointed to trimmed m2 -> cleared, unread counts all remaining peer messages.
    const bobView = trimmed.getConversation("bob", id);
    assert.equal(bobView.unread, 3);

    const newest = await trimmed.sendMessage("bob", id, { content: "m6" });
    const afterSend = trimmed.listMessages("bob", id, { limit: 50 });
    assert.deepEqual(
      afterSend.messages.map((m) => m.content),
      ["m4", "m5", "m6"],
    );
    assert.ok(newest.message.createdAt > sent[4].createdAt);
  } finally {
    db.close();
  }
});

test("sqlite dm: reads, unread, mute prefs, archive, soft delete and auto restore", async () => {
  const { db, store } = makeSqlite();
  try {
    const conversation = await store.openConversation("alice", "bob");
    const id = conversation.id;
    const m1 = (await store.sendMessage("alice", id, { content: "one" })).message;
    const m2 = (await store.sendMessage("bob", id, { content: "two" })).message;
    const m3 = (await store.sendMessage("alice", id, { content: "three" })).message;

    // Sender's own send marks their read cursor at the new message.
    assert.equal(store.getConversation("alice", id).unread, 0);
    // Bob's last send was m2, m3 from alice is unread (own m2 excluded, earlier m1 marked read by send).
    assert.equal(store.getConversation("bob", id).unread, 1);

    const afterRead = await store.markRead("bob", id, { messageId: m3.id });
    assert.equal(afterRead.unread, 0);
    await expectCode(
      async () => store.markRead("bob", id, { messageId: "missing" }),
      "MESSAGE_NOT_FOUND",
      404,
    );
    await expectCode(
      async () => store.markRead("carol", id),
      "FORBIDDEN",
      403,
    );

    // markRead without messageId marks latest message.
    await store.sendMessage("alice", id, { content: "four" });
    assert.equal(store.getConversation("bob", id).unread, 1);
    const latestRead = await store.markRead("bob", id);
    assert.equal(latestRead.unread, 0);
    assert.equal(latestRead.lastMessage?.content, "four");

    const muted = await store.updateConversationPrefs("bob", id, { muted: true, archived: true });
    assert.equal(muted.muted, true);
    assert.equal(muted.archived, true);
    assert.equal(store.isMuted("bob", id), true);
    assert.equal(store.isMuted("alice", id), false);
    assert.equal(store.isMuted("carol", id), false);
    assert.equal(store.listConversations("bob").length, 0);
    assert.equal(store.listConversations("bob", { includeArchived: true }).length, 1);

    await store.deleteConversationForUser("bob", id);
    assert.equal(store.listConversations("bob", { includeArchived: true }).length, 0);

    // New incoming message from peer restores hidden + archived but keeps muted.
    await store.sendMessage("alice", id, { content: "restore" });
    const restored = store.listConversations("bob", { includeArchived: true });
    assert.equal(restored.length, 1);
    assert.equal(restored[0].muted, true);
    assert.equal(restored[0].archived, false);
    assert.equal(restored[0].unread, 1);

    // Opening also clears hidden without touching archive/mute.
    await store.updateConversationPrefs("bob", id, { archived: true });
    await store.deleteConversationForUser("bob", id);
    const reopened = await store.openConversation("bob", "alice");
    assert.equal(reopened.archived, true);
    assert.equal(reopened.muted, true);

    // cleanupUser removes all conversations/messages/reads involving that user.
    await store.cleanupUser("bob");
    assert.equal(store.listConversations("alice", { includeArchived: true }).length, 0);
    assert.equal(store.findConversationBetween("alice", "bob"), null);
    assert.equal(
      db.get<{ count: number }>("SELECT COUNT(*) AS count FROM dm_messages WHERE conversation_id = ?", id)
        ?.count,
      0,
    );
    assert.ok(m2 && m3);
  } finally {
    db.close();
  }
});

test("sqlite dm: bot policy validation, send permissions, cooldown, daily limit and idempotency", async () => {
  const { db, store } = makeSqlite();
  try {
    const conversation = await store.openConversation("alice", "bob");
    const id = conversation.id;

    await expectCode(
      async () => store.updateBotPolicy("alice", id, { mode: "bogus" as never }),
      "INVALID_BOT_MODE",
      422,
    );
    await expectCode(
      async () => store.updateBotPolicy("alice", id, { botCooldownMs: -1 }),
      "INVALID_BOT_COOLDOWN",
      422,
    );
    await expectCode(
      async () => store.updateBotPolicy("alice", id, { botDailyLimit: 10_001 }),
      "INVALID_BOT_DAILY_LIMIT",
      422,
    );

    const baseInput = { botId: "main", conversationId: id, content: "bot says hi" };
    await expectCode(
      async () => store.sendBotMessage("bob", baseInput),
      "BOT_REPLY_NOT_AUTHORIZED",
      403,
    );

    const policy = await store.updateBotPolicy("bob", id, { mode: "reply" });
    assert.equal(policy.botPolicy?.mode, "reply");
    assert.equal(policy.botPolicy?.allowBotReplies, true);
    assert.equal(policy.botPolicy?.peerAllowsBotReplies, true);

    // Peer disabled bot replies -> forbidden.
    await store.updateBotPolicy("alice", id, { allowBotReplies: false });
    await expectCode(
      async () => store.sendBotMessage("bob", baseInput),
      "PEER_BOT_REPLIES_DISABLED",
      403,
    );
    await store.updateBotPolicy("alice", id, { allowBotReplies: true });

    await store.updateBotPolicy("bob", id, {
      mode: "reply",
      botCooldownMs: 60_000,
      botDailyLimit: 2,
    });
    const alicePolicy = store.getBotPolicy("alice", id);
    assert.equal(alicePolicy.mode, "off");
    assert.equal(alicePolicy.peerAllowsBotReplies, true);
    const bobPolicy = store.getBotPolicy("bob", id);
    assert.equal(bobPolicy.botCooldownMs, 60_000);
    assert.equal(bobPolicy.botDailyLimit, 2);

    const firstBot = await store.sendBotMessage("bob", {
      ...baseInput,
      clientMessageId: "bot-1",
    });
    assert.equal(firstBot.message.senderType, "bot");
    assert.equal(firstBot.message.senderBotId, "main");
    assert.equal(firstBot.message.onBehalfOfUserId, "bob");
    assert.equal(firstBot.conversation.unread, 0); // owner marked read at bot message

    // Idempotent retry bypasses cooldown and returns the original message.
    const duplicateBot = await store.sendBotMessage("bob", {
      ...baseInput,
      content: "different",
      clientMessageId: "bot-1",
    });
    assert.equal(duplicateBot.message.id, firstBot.message.id);
    assert.equal(duplicateBot.message.content, "bot says hi");

    await expectCode(
      async () =>
        store.sendBotMessage("bob", { ...baseInput, content: "too soon", clientMessageId: "bot-2" }),
      "BOT_REPLY_COOLDOWN",
      429,
    );

    await store.updateBotPolicy("bob", id, { botCooldownMs: 0, botDailyLimit: 1 });
    await expectCode(
      async () =>
        store.sendBotMessage("bob", { ...baseInput, content: "over limit", clientMessageId: "bot-3" }),
      "BOT_REPLY_DAILY_LIMIT",
      429,
    );
    // Idempotent existing message still succeeds even at daily cap.
    const duplicateAtCap = await store.sendBotMessage("bob", {
      ...baseInput,
      clientMessageId: "bot-1",
    });
    assert.equal(duplicateAtCap.message.id, firstBot.message.id);

    // Bot message clears recipient hidden/archived state like a normal message.
    await store.updateConversationPrefs("alice", id, { archived: true });
    await store.deleteConversationForUser("alice", id);
    await store.updateBotPolicy("bob", id, { botDailyLimit: 5 });
    await store.sendBotMessage("bob", { ...baseInput, content: "restore", clientMessageId: "bot-4" });
    const aliceList = store.listConversations("alice", { includeArchived: true });
    assert.equal(aliceList.length, 1);
    assert.equal(aliceList[0].archived, false);
  } finally {
    db.close();
  }
});

test("sqlite dm: persistence across reopen and lazy schema ensure", async () => {
  const dir = tempDir("hl-sqlite-dm-reopen-");
  const file = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | undefined;
  try {
    const env = makeEnv();
    db = new SqliteDatabase(file);
    new MigrationRunner(db, gatewayDmMigrations).migrate();
    seedUsers(db);
    const store = new SqliteDmStore(db, env.accounts, env.social);
    await store.load();
    const conversation = await store.openConversation("alice", "bob");
    const id = conversation.id;
    const sent = await store.sendMessage("alice", id, { content: "persisted" });
    await store.sendMessage("bob", id, { content: "reply" });
    await store.updateConversationPrefs("alice", id, { muted: true });
    await store.updateBotPolicy("alice", id, { mode: "draft", botCooldownMs: 1234 });
    await store.markRead("alice", id, { messageId: sent.message.id });
    db.close();
    db = undefined;

    db = new SqliteDatabase(file);
    const reopened = new SqliteDmStore(db, env.accounts, env.social);
    await reopened.load();
    const view = reopened.getConversation("alice", id);
    assert.equal(view.muted, true);
    assert.equal(view.botPolicy?.mode, "draft");
    assert.equal(view.botPolicy?.botCooldownMs, 1234);
    assert.equal(view.lastMessage?.content, "reply");
    assert.equal(view.unread, 1);
    assert.equal(reopened.isMuted("alice", id), true);
    assert.equal(reopened.isMuted("bob", id), false);
    const listed = reopened.listMessages("alice", id);
    assert.deepEqual(
      listed.messages.map((m) => m.content),
      ["persisted", "reply"],
    );

    // Timestamp monotonicity continues after reopen.
    const next = await reopened.sendMessage("alice", id, { content: "after reopen" });
    assert.ok(next.message.createdAt > view.lastMessage!.createdAt);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sqlite dm: import legacy gateway-dm.json preserves ids, timestamps, prefs, reads and clientMessageId", async () => {
  const dir = tempDir("hl-sqlite-dm-import-");
  let db: SqliteDatabase | undefined;
  try {
    const env = makeEnv();
    const jsonStore = new DmStore(dir, env.accounts, env.social);
    await jsonStore.load();
    const conversation = await jsonStore.openConversation("alice", "bob");
    const id = conversation.id;
    const m1 = (await jsonStore.sendMessage("alice", id, { content: "hello", clientMessageId: "c1" })).message;
    const m2 = (await jsonStore.sendMessage("bob", id, { content: "reply" })).message;
    const m3 = (await jsonStore.sendMessage("alice", id, { content: "follow" })).message;
    await jsonStore.updateConversationPrefs("bob", id, { muted: true, archived: true });
    await jsonStore.updateBotPolicy("alice", id, {
      mode: "reply",
      allowBotReplies: false,
      botCooldownMs: 5000,
      botDailyLimit: 3,
    });
    await jsonStore.markRead("bob", id, { messageId: m2.id });
    await jsonStore.deleteConversationForUser("bob", id);
    await jsonStore.flush();

    const jsonAliceList = jsonStore.listConversations("alice", { includeArchived: true });
    const jsonBobList = jsonStore.listConversations("bob", { includeArchived: true });
    const jsonBobHiddenList = jsonStore.listConversations("bob");
    const jsonAlicePolicy = jsonStore.getBotPolicy("alice", id);
    const jsonBobView = jsonStore.getConversation("bob", id);
    const jsonMessages = jsonStore.listMessages("alice", id, { limit: 100 });

    db = new SqliteDatabase(path.join(dir, "gateway.sqlite"));
    new MigrationRunner(db, gatewayDmMigrations).migrate();
    seedUsers(db);
    const result = importLegacyDmJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, { conversations: 1, messages: 3, reads: 2, skipped: 0 });
    assert.equal(importLegacyDmJsonIfNeeded({ dataDir: dir, db }), null);

    const sqliteStore = new SqliteDmStore(db, env.accounts, env.social);
    await sqliteStore.load();
    assert.deepEqual(sqliteStore.listConversations("alice", { includeArchived: true }), jsonAliceList);
    assert.deepEqual(sqliteStore.listConversations("bob", { includeArchived: true }), jsonBobList);
    assert.deepEqual(sqliteStore.listConversations("bob"), jsonBobHiddenList);
    assert.deepEqual(sqliteStore.getBotPolicy("alice", id), jsonAlicePolicy);
    assert.deepEqual(sqliteStore.getConversation("bob", id), jsonBobView);
    assert.deepEqual(sqliteStore.listMessages("alice", id, { limit: 100 }), jsonMessages);

    // Imported clientMessageId idempotency survives roundtrip.
    const idempotent = await sqliteStore.sendMessage("alice", id, {
      content: "again",
      clientMessageId: "c1",
    });
    assert.equal(idempotent.message.id, m1.id);

    // Hidden flag imported: opening clears hidden while keeping mute/archive.
    const reopened = await sqliteStore.openConversation("bob", "alice");
    assert.equal(reopened.muted, true);
    assert.equal(reopened.archived, true);
    assert.equal(reopened.unread, 1);

    // Imported timestamps/IDs preserved.
    const importedMessages = sqliteStore.listMessages("alice", id, { limit: 100 }).messages;
    assert.deepEqual(
      importedMessages.map((m) => ({
        id: m.id,
        content: m.content,
        createdAt: m.createdAt,
        clientMessageId: m.clientMessageId,
      })),
      [m1, m2, m3].map((m) => ({
        id: m.id,
        content: m.content,
        createdAt: m.createdAt,
        clientMessageId: m.clientMessageId,
      })),
    );
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sqlite dm: import skips malformed/orphan legacy entries", async () => {
  const dir = tempDir("hl-sqlite-dm-import-bad-");
  let db: SqliteDatabase | undefined;
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      path.join(dir, "gateway-dm.json"),
      JSON.stringify({
        conversations: [
          { id: "dm-good", userA: "bob", userB: "alice", createdAt: 1000, updatedAt: 2000 },
          { id: "dm-same", userA: "alice", userB: "alice" },
          { id: "dm-orphan", userA: "alice", userB: "ghost" },
        ],
        messages: [
          {
            id: "msg-good",
            conversationId: "dm-good",
            senderType: "user",
            senderUserId: "alice",
            content: "hi",
            createdAt: 1001,
          },
          {
            id: "msg-bad-conv",
            conversationId: "dm-same",
            senderType: "user",
            senderUserId: "alice",
            content: "no",
            createdAt: 1002,
          },
          {
            id: "msg-bad-sender",
            conversationId: "dm-good",
            senderType: "user",
            senderUserId: "ghost",
            content: "no",
            createdAt: 1003,
          },
        ],
        reads: {
          "dm-good": { alice: { lastReadMessageId: "msg-good", readAt: 1500 }, ghost: { readAt: 1600 } },
          "dm-missing": { alice: { readAt: 1700 } },
        },
      }),
    );
    db = new SqliteDatabase(":memory:");
    new MigrationRunner(db, gatewayDmMigrations).migrate();
    seedUsers(db);
    const result = importLegacyDmJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, { conversations: 1, messages: 1, reads: 1, skipped: 6 });
    const conversation = db.get<{ user_a: string; user_b: string; created_at: string; updated_at: string }>(
      "SELECT user_a, user_b, created_at, updated_at FROM dm_conversations WHERE id = ?",
      "dm-good",
    );
    assert.equal(conversation?.user_a, "alice");
    assert.equal(conversation?.user_b, "bob");
    assert.equal(conversation?.created_at, new Date(1000).toISOString());
    assert.equal(conversation?.updated_at, new Date(2000).toISOString());
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sqlite dm: DmStore wrapper delegates to SQLite when database option is provided", async () => {
  const env = makeEnv();
  const db = new SqliteDatabase(":memory:");
  try {
    new MigrationRunner(db, gatewayDmMigrations).migrate();
    seedUsers(db);
    const dataDir = tempDir("hl-dm-wrapper-");
    try {
      const options: DmStoreOptions = { database: db };
      const viaLoggerAndOptions = new DmStore(dataDir, env.accounts, env.social, undefined, options);
      await viaLoggerAndOptions.load();
      const opened = await viaLoggerAndOptions.openConversation("alice", "bob");
      const sent = await viaLoggerAndOptions.sendMessage("alice", opened.id, {
        content: "wrapped",
        clientMessageId: "w1",
      });
      assert.equal(sent.message.content, "wrapped");
      assert.equal(viaLoggerAndOptions.getConversation("alice", opened.id).lastMessage?.content, "wrapped");

      // Options object in 4th position and direct database in 5th/4th also supported.
      const viaOptions = new DmStore(dataDir, env.accounts, env.social, {
        database: db,
        logger: () => {},
      });
      await viaOptions.load();
      assert.equal(viaOptions.listMessages("alice", opened.id).messages.length, 1);
      const viaDirectDb = new DmStore(dataDir, env.accounts, env.social, undefined, db);
      await viaDirectDb.load();
      assert.equal(viaDirectDb.listConversations("alice").length, 1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  } finally {
    db.close();
  }
});

test("sqlite dm: JSON and SQLite backends match core semantics", async () => {
  const env = makeEnv();
  const jsonDir = tempDir("hl-dm-json-compare-");
  const db = new SqliteDatabase(":memory:");
  try {
    new MigrationRunner(db, gatewayDmMigrations).migrate();
    seedUsers(db);
    const jsonStore = new DmStore(jsonDir, env.accounts, env.social);
    const sqliteStore = new SqliteDmStore(db, env.accounts, env.social);
    await jsonStore.load();
    await sqliteStore.load();

    const jc = await jsonStore.openConversation("alice", "bob");
    const sc = await sqliteStore.openConversation("alice", "bob");
    await jsonStore.sendMessage("alice", jc.id, { content: "a", clientMessageId: "k1" });
    await sqliteStore.sendMessage("alice", sc.id, { content: "a", clientMessageId: "k1" });
    await jsonStore.sendMessage("bob", jc.id, { content: "b", clientMessageId: "k2" });
    await sqliteStore.sendMessage("bob", sc.id, { content: "b", clientMessageId: "k2" });
    const jm = (await jsonStore.sendMessage("alice", jc.id, { content: "c" })).message;
    const sm = (await sqliteStore.sendMessage("alice", sc.id, { content: "c" })).message;
    await jsonStore.markRead("bob", jc.id, { messageId: jm.id });
    await sqliteStore.markRead("bob", sc.id, { messageId: sm.id });
    await jsonStore.updateConversationPrefs("alice", jc.id, { muted: true, archived: true });
    await sqliteStore.updateConversationPrefs("alice", sc.id, { muted: true, archived: true });
    await jsonStore.updateBotPolicy("bob", jc.id, { mode: "listen", botDailyLimit: 7 });
    await sqliteStore.updateBotPolicy("bob", sc.id, { mode: "listen", botDailyLimit: 7 });

    const normalized = (messages: Array<Record<string, unknown>>) =>
      messages.map((message) => {
        const copy = { ...message };
        const hasId = typeof copy.id === "string";
        const hasTimestamp = typeof copy.createdAt === "number";
        delete copy.id;
        delete copy.conversationId;
        delete copy.createdAt;
        return { ...copy, hasId, hasTimestamp };
      });
    assert.deepEqual(
      normalized(
        jsonStore.listMessages("alice", jc.id, { limit: 50 }).messages as unknown as Array<
          Record<string, unknown>
        >,
      ),
      normalized(
        sqliteStore.listMessages("alice", sc.id, { limit: 50 }).messages as unknown as Array<
          Record<string, unknown>
        >,
      ),
    );
    assert.deepEqual(jsonStore.getBotPolicy("bob", jc.id), sqliteStore.getBotPolicy("bob", sc.id));

    const shape = (
      store: DmStore | SqliteDmStore,
      userId: string,
      includeArchived = false,
    ) => {
      const list = store.listConversations(userId, { includeArchived });
      if (list.length === 0) return [];
      const view = list[0];
      return [
        {
          participants: view.participants.map((user) => user.id),
          lastContent: view.lastMessage?.content,
          unread: view.unread,
          muted: view.muted,
          archived: view.archived,
          botPolicy: view.botPolicy,
        },
      ];
    };
    assert.deepEqual(shape(jsonStore, "bob"), shape(sqliteStore, "bob"));
    assert.deepEqual(shape(jsonStore, "alice", true), shape(sqliteStore, "alice", true));
  } finally {
    db.close();
    rmSync(jsonDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
