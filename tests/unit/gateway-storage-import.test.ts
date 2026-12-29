import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { SqliteDatabase } from "../../packages/gateway/src/storage/database.ts";
import {
  backupGatewayJsonFiles,
  importGatewayJsonToSqlite,
} from "../../packages/gateway/src/storage/import-json.ts";

const execFileAsync = promisify(execFile);
const CLI = path.resolve("scripts/migrate-gateway-storage.mjs");
// Windows 下 node --import 需要 file:// URL（相对路径 ./scripts/... 也可以，但这里直接用绝对 URL）。
const LOADER = pathToFileURL(path.resolve("scripts/workspace-ts-loader.mjs")).href;

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const T1 = Date.parse("2026-01-01T00:00:01.000Z");
const T2 = Date.parse("2026-01-01T00:00:02.000Z");
const T3 = Date.parse("2026-01-01T00:00:03.000Z");
const T4 = Date.parse("2026-01-01T00:00:04.000Z");
const T5 = Date.parse("2026-01-01T00:00:05.000Z");
const T_EXPIRES = Date.parse("2030-01-01T00:00:00.000Z");
const ISO_T0 = "2026-01-01T00:00:00.000Z";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeFixture(dataDir: string): void {
  const files: Record<string, unknown> = {
    "users.json": [
      {
        id: "u-alice",
        name: "alice",
        role: "owner",
        passwordHash: "hash-alice",
        salt: "salt-a",
        createdAt: T0,
        failedAttempts: 0,
      },
      {
        id: "u-bob",
        name: "bob",
        role: "member",
        passwordHash: "hash-bob",
        salt: "salt-b",
        createdAt: T1,
        failedAttempts: 2,
        lockedUntil: T2,
      },
      {
        id: "u-carol",
        name: "carol",
        role: "admin",
        passwordHash: "hash-carol",
        salt: "salt-c",
        createdAt: T2,
        failedAttempts: 0,
      },
      { id: "u-invalid" },
      {
        id: "u-alice-dup",
        name: "alice",
        role: "member",
        passwordHash: "hash-dup",
        salt: "salt-dup",
        createdAt: T3,
        failedAttempts: 0,
      },
    ],
    "sessions.json": [
      {
        id: "s1",
        token: "token-alice-secret",
        userId: "u-alice",
        expiresAt: T_EXPIRES,
        createdAt: T0,
      },
      {
        id: "s2",
        token: "token-bob-secret",
        userId: "u-bob",
        expiresAt: T_EXPIRES + 1000,
        createdAt: T1,
        userAgent: "jest",
      },
      {
        id: "s-orphan",
        token: "orphan-token",
        userId: "u-missing",
        expiresAt: T_EXPIRES,
        createdAt: T0,
      },
      { id: "s-invalid", token: "no-expiry", userId: "u-alice", createdAt: T0 },
    ],
    "gateway-hosts.json": {
      hosts: [
        {
          id: "host-1",
          ownerUserId: "u-alice",
          name: "Alice PC",
          platform: "win32",
          version: "1.2.3",
          endpoint: "https://host.example.invalid",
          status: "online",
          desktopControlUserId: "u-bob",
          secretHash: "host-secret-hash",
          bots: [{ id: "b1", name: "Bot" }],
          createdAt: T0,
          lastSeenAt: T1,
          lastHeartbeatAt: T2,
        },
        {
          id: "host-orphan",
          ownerUserId: "u-missing",
          name: "Ghost PC",
          platform: "linux",
          desktopControlUserId: "u-missing",
          createdAt: T0,
        },
      ],
      members: [
        { hostId: "host-1", userId: "u-alice", role: "owner", createdAt: T0 },
        { hostId: "host-1", userId: "u-bob", role: "member", createdAt: T1 },
        { hostId: "missing-host", userId: "u-carol", role: "member", createdAt: T1 },
        { hostId: "host-1", userId: "u-missing", role: "viewer", createdAt: T1 },
      ],
      invites: [
        {
          id: "inv-1",
          tokenHash: "invite-hash-1",
          hostId: "host-1",
          role: "viewer",
          createdBy: "u-alice",
          createdAt: T0,
          expiresAt: T_EXPIRES,
          usedAt: T2,
          usedBy: "u-bob",
        },
        {
          id: "inv-orphan-host",
          tokenHash: "invite-hash-2",
          hostId: "missing-host",
          role: "member",
          createdBy: "u-alice",
          createdAt: T0,
          expiresAt: T_EXPIRES,
        },
        {
          id: "inv-orphan-usedby",
          tokenHash: "invite-hash-3",
          hostId: "host-1",
          role: "member",
          createdBy: "u-alice",
          createdAt: T0,
          expiresAt: T_EXPIRES,
          usedBy: "u-missing",
        },
      ],
      homes: { "u-alice": "host-1", "u-bob": "host-1" },
    },
    "gateway-social.json": {
      friendships: [
        { id: "f1", userA: "u-alice", userB: "u-bob", createdAt: T0 },
        { id: "f2", userA: "u-bob", userB: "u-carol", createdAt: T1 },
        { id: "f3", userA: "u-alice", userB: "u-missing", createdAt: T1 },
      ],
      requests: [
        {
          id: "req1",
          fromUserId: "u-bob",
          toUserId: "u-carol",
          status: "pending",
          message: "hi",
          createdAt: T0,
          updatedAt: T0,
        },
        {
          id: "req2",
          fromUserId: "u-carol",
          toUserId: "u-alice",
          status: "accepted",
          createdAt: T0,
          updatedAt: T2,
        },
        {
          id: "req3",
          fromUserId: "u-bob",
          toUserId: "u-missing",
          status: "pending",
          createdAt: T0,
          updatedAt: T0,
        },
        {
          id: "req4",
          fromUserId: "u-bob",
          toUserId: "u-bob",
          status: "pending",
          createdAt: T0,
          updatedAt: T0,
        },
      ],
      blocks: [
        { userId: "u-carol", blockedUserId: "u-bob", createdAt: T1 },
        { userId: "u-alice", blockedUserId: "u-missing", createdAt: T1 },
      ],
      groups: [
        { id: "g1", ownerUserId: "u-alice", name: "Friends", order: 0, createdAt: T0, updatedAt: T1 },
        { id: "g2", ownerUserId: "u-bob", name: "Work", createdAt: T0, updatedAt: T0 },
        { id: "g3", ownerUserId: "u-missing", name: "Ghost", createdAt: T0, updatedAt: T0 },
      ],
      contacts: [
        {
          ownerUserId: "u-alice",
          friendUserId: "u-bob",
          remark: "Bobby",
          groupId: "g1",
          pinned: true,
          order: 1,
          updatedAt: T3,
        },
        { ownerUserId: "u-bob", friendUserId: "u-alice", groupId: "g2", updatedAt: T4 },
        { ownerUserId: "u-carol", friendUserId: "u-bob", groupId: "g1", updatedAt: T4 },
        { ownerUserId: "u-missing", friendUserId: "u-alice", updatedAt: T4 },
      ],
      friendInvites: [
        {
          id: "finv-1",
          ownerUserId: "u-alice",
          tokenHash: "friend-invite-hash",
          createdAt: T0,
          expiresAt: T_EXPIRES,
          maxUses: 20,
          usedCount: 0,
        },
      ],
      privacy: { "u-alice": { searchableByHandle: false, requestPolicy: "link-only", showOnline: false } },
    },
    "gateway-dm.json": {
      conversations: [
        {
          id: "dm-1",
          userA: "u-bob",
          userB: "u-alice",
          createdAt: T0,
          updatedAt: T2,
          prefs: { "u-alice": { muted: true } },
        },
        { id: "dm-orphan", userA: "u-alice", userB: "u-missing", createdAt: T0, updatedAt: T0 },
      ],
      messages: [
        {
          id: "m1",
          conversationId: "dm-1",
          senderType: "user",
          senderUserId: "u-alice",
          content: "hello",
          clientMessageId: "c1",
          createdAt: T0,
        },
        {
          id: "m2",
          conversationId: "dm-1",
          senderType: "bot",
          senderBotId: "bot-1",
          onBehalfOfUserId: "u-bob",
          content: "hi",
          createdAt: T1,
        },
        {
          id: "m3",
          conversationId: "dm-missing",
          senderType: "user",
          senderUserId: "u-alice",
          content: "lost",
          createdAt: T1,
        },
        {
          id: "m4",
          conversationId: "dm-1",
          senderType: "user",
          senderUserId: "u-missing",
          content: "ghost",
          createdAt: T2,
        },
        {
          id: "m5",
          conversationId: "dm-1",
          senderType: "user",
          senderUserId: "u-alice",
          createdAt: T2,
        },
      ],
      reads: {
        "dm-1": {
          "u-alice": { lastReadMessageId: "m1", readAt: T1 },
          "u-bob": { lastReadMessageId: "m2", readAt: T2 },
        },
        "dm-missing": { "u-alice": { lastReadMessageId: "m3", readAt: T2 } },
      },
    },
    "gateway-rooms.json": {
      rooms: [{ id: "room-1", name: "Room", ownerUserId: "u-alice" }],
      invites: [{ id: "room-inv-1", roomId: "room-1" }],
    },
  };
  // 上面的 reads 增加一个已存在会话但未知用户的条目（通过补充方式写入更直观）。
  const dm = files["gateway-dm.json"] as { reads: Record<string, Record<string, unknown>> };
  dm.reads["dm-1"]!["u-missing"] = { lastReadMessageId: "m1", readAt: T2 };

  for (const [name, data] of Object.entries(files)) {
    writeFileSync(path.join(dataDir, name), JSON.stringify(data, null, 2), "utf8");
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("importGatewayJsonToSqlite: maps all domains, preserves fields, reports skipped/unsupported", () => {
  const dir = tempDir("hl-gw-import-");
  const db = new SqliteDatabase(":memory:");
  try {
    writeFixture(dir);
    const report = importGatewayJsonToSqlite({ dataDir: dir, db });
    assert.equal(report.dryRun, false);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.counts, {
      users: 3,
      sessions: 2,
      hosts: 1,
      hostMembers: 2,
      hostInvites: 2,
      socialFriends: 2,
      socialRequests: 2,
      socialBlocks: 1,
      friendGroups: 2,
      dmConversations: 1,
      dmMessages: 3,
      dmReads: 2,
      rooms: 0,
    });

    const skipped = report.skipped;
    assert.equal(skipped.users_invalid, 1);
    assert.equal(skipped.users_duplicate, 1);
    assert.equal(skipped.users_salt_unsupported, 3);
    assert.equal(skipped.users_failedAttempts_unsupported, 1);
    assert.equal(skipped.users_lockedUntil_unsupported, 1);
    assert.equal(skipped.sessions_invalid, 1);
    assert.equal(skipped.sessions_orphan_user, 1);
    assert.equal(skipped.hosts_orphan_owner, 1);
    assert.equal(skipped.hosts_status_unsupported, 1);
    assert.equal(skipped.hosts_bots_unsupported, 1);
    assert.equal(skipped.hostMembers_orphan_host, 1);
    assert.equal(skipped.hostMembers_orphan_user, 1);
    assert.equal(skipped.hostInvites_orphan_host, 1);
    assert.equal(skipped.hostInvites_orphan_usedBy, 1);
    assert.equal(skipped.homes_unsupported, 2);
    assert.equal(skipped.friendGroups_order_unsupported, 1);
    assert.equal(skipped.friendGroups_orphan_user, 1);
    assert.equal(skipped.socialRequests_invalid, 1);
    assert.equal(skipped.socialRequests_orphan_user, 1);
    assert.equal(skipped.socialBlocks_orphan_user, 1);
    assert.equal(skipped.socialFriends_orphan_user, 1);
    assert.equal(skipped.socialContacts_remark_unsupported, 1);
    assert.equal(skipped.socialContacts_pinned_unsupported, 1);
    assert.equal(skipped.socialContacts_order_unsupported, 1);
    assert.equal(skipped.socialContacts_orphan_group, 1);
    assert.equal(skipped.socialContacts_orphan_user, 1);
    assert.equal(skipped.friendInvites_unsupported, 1);
    assert.equal(skipped.socialPrivacy_unsupported, 1);
    assert.equal(skipped.dmConversations_prefs_unsupported, 1);
    assert.equal(skipped.dmConversations_orphan_user, 1);
    assert.equal(skipped.dmMessages_invalid, 1);
    assert.equal(skipped.dmMessages_orphan_conversation, 1);
    assert.equal(skipped.dmMessages_orphan_user, 1);
    assert.equal(skipped.dmReads_orphan_conversation, 1);
    assert.equal(skipped.dmReads_orphan_user, 1);
    assert.equal(skipped.rooms_unsupported, 1);
    assert.equal(skipped.roomInvites_unsupported, 1);

    // users
    const alice = db.get<{
      id: string;
      username: string;
      role: string;
      password_hash: string;
      created_at: string;
      updated_at: string;
    }>("SELECT * FROM users WHERE id = ?", "u-alice");
    assert.equal(alice?.username, "alice");
    assert.equal(alice?.role, "owner");
    assert.equal(alice?.password_hash, "hash-alice");
    assert.equal(alice?.created_at, ISO_T0);
    assert.equal(alice?.updated_at, ISO_T0);
    assert.equal(db.get("SELECT id FROM users WHERE username = ?", "alice")?.id, "u-alice");
    assert.equal(db.all("SELECT id FROM users").length, 3);

    // sessions: plaintext token is hashed into token_hash
    const s1 = db.get<{
      token_hash: string;
      user_id: string;
      created_at: string;
      expires_at: string;
      last_seen_at: string;
      user_agent: string | null;
      revoked_at: string | null;
    }>("SELECT * FROM sessions WHERE user_id = ?", "u-alice");
    assert.equal(s1?.token_hash, sha256("token-alice-secret"));
    assert.notEqual(s1?.token_hash, "token-alice-secret");
    assert.equal(s1?.expires_at, new Date(T_EXPIRES).toISOString());
    assert.equal(s1?.last_seen_at, ISO_T0);
    assert.equal(s1?.user_agent, null);
    assert.equal(s1?.revoked_at, null);
    const s2 = db.get<{ user_agent: string | null }>("SELECT user_agent FROM sessions WHERE user_id = ?", "u-bob");
    assert.equal(s2?.user_agent, "jest");

    // hosts / members / invites
    const host = db.get<{
      id: string;
      owner_user_id: string;
      name: string;
      platform: string;
      version: string | null;
      endpoint: string | null;
      secret_hash: string | null;
      desktop_control_user_id: string | null;
      created_at: string;
      last_seen_at: string | null;
      last_heartbeat_at: string | null;
    }>("SELECT * FROM hosts WHERE id = ?", "host-1");
    assert.equal(host?.owner_user_id, "u-alice");
    assert.equal(host?.name, "Alice PC");
    assert.equal(host?.platform, "win32");
    assert.equal(host?.version, "1.2.3");
    assert.equal(host?.endpoint, "https://host.example.invalid");
    assert.equal(host?.secret_hash, "host-secret-hash");
    assert.equal(host?.desktop_control_user_id, "u-bob");
    assert.equal(host?.created_at, ISO_T0);
    assert.equal(host?.last_seen_at, new Date(T1).toISOString());
    assert.equal(host?.last_heartbeat_at, new Date(T2).toISOString());
    assert.equal(db.get("SELECT id FROM hosts WHERE id = ?", "host-orphan"), undefined);
    const members = db.all<{ user_id: string; role: string }>(
      "SELECT user_id, role FROM host_members WHERE host_id = ? ORDER BY user_id",
      "host-1",
    );
    assert.deepEqual(
      members.map((row) => ({ user_id: row.user_id, role: row.role })),
      [
        { user_id: "u-alice", role: "owner" },
        { user_id: "u-bob", role: "member" },
      ],
    );
    const inviteCreated = db.get<{ used_by: string | null; used_at: string | null; expires_at: string | null }>(
      "SELECT used_by, used_at, expires_at FROM host_invites WHERE id = ?",
      "inv-1",
    );
    assert.equal(inviteCreated?.used_by, "u-bob");
    assert.equal(inviteCreated?.used_at, new Date(T2).toISOString());
    assert.equal(inviteCreated?.expires_at, new Date(T_EXPIRES).toISOString());
    const inviteOrphanUsedBy = db.get<{ used_by: string | null }>(
      "SELECT used_by FROM host_invites WHERE id = ?",
      "inv-orphan-usedby",
    );
    assert.equal(inviteOrphanUsedBy?.used_by, null);

    // social: groups, symmetric friends, contacts metadata, requests, blocks
    assert.equal(db.all("SELECT id FROM friend_groups").length, 2);
    const friendRows = db.all<{ user_id: string; friend_user_id: string; group_id: string | null; status: string }>(
      "SELECT user_id, friend_user_id, group_id, status FROM friends ORDER BY user_id, friend_user_id",
    );
    assert.equal(friendRows.length, 4);
    const ab = friendRows.find((row) => row.user_id === "u-alice" && row.friend_user_id === "u-bob");
    assert.equal(ab?.group_id, "g1");
    assert.equal(ab?.status, "accepted");
    const ba = friendRows.find((row) => row.user_id === "u-bob" && row.friend_user_id === "u-alice");
    assert.equal(ba?.group_id, "g2");
    const cb = friendRows.find((row) => row.user_id === "u-carol" && row.friend_user_id === "u-bob");
    assert.equal(cb?.group_id, null);
    const req2 = db.get<{ status: string; responded_at: string | null }>(
      "SELECT status, responded_at FROM friend_requests WHERE id = ?",
      "req2",
    );
    assert.equal(req2?.status, "accepted");
    assert.equal(req2?.responded_at, new Date(T2).toISOString());
    const req1 = db.get<{ responded_at: string | null; message: string | null }>(
      "SELECT responded_at, message FROM friend_requests WHERE id = ?",
      "req1",
    );
    assert.equal(req1?.responded_at, null);
    assert.equal(req1?.message, "hi");
    const block = db.get<{ blocker_user_id: string; blocked_user_id: string }>(
      "SELECT blocker_user_id, blocked_user_id FROM blocks",
    );
    assert.equal(block?.blocker_user_id, "u-carol");
    assert.equal(block?.blocked_user_id, "u-bob");

    // dm
    const conv = db.get<{ id: string; user_a: string; user_b: string; updated_at: string }>(
      "SELECT id, user_a, user_b, updated_at FROM dm_conversations WHERE id = ?",
      "dm-1",
    );
    assert.equal(conv?.user_a, "u-alice");
    assert.equal(conv?.user_b, "u-bob");
    assert.equal(conv?.updated_at, new Date(T2).toISOString());
    const ghostMsg = db.get<{ sender_user_id: string | null; content: string }>(
      "SELECT sender_user_id, content FROM dm_messages WHERE id = ?",
      "m4",
    );
    assert.equal(ghostMsg?.sender_user_id, null);
    assert.equal(ghostMsg?.content, "ghost");
    const botMsg = db.get<{
      sender_type: string;
      sender_bot_id: string | null;
      on_behalf_of_user_id: string | null;
    }>("SELECT sender_type, sender_bot_id, on_behalf_of_user_id FROM dm_messages WHERE id = ?", "m2");
    assert.equal(botMsg?.sender_type, "bot");
    assert.equal(botMsg?.sender_bot_id, "bot-1");
    assert.equal(botMsg?.on_behalf_of_user_id, "u-bob");
    assert.equal(db.all("SELECT id FROM dm_messages").length, 3);
    const reads = db.all<{ conversation_id: string; user_id: string; last_read_message_id: string | null }>(
      "SELECT conversation_id, user_id, last_read_message_id FROM dm_reads ORDER BY user_id",
    );
    assert.deepEqual(
      reads.map((row) => ({
        conversation_id: row.conversation_id,
        user_id: row.user_id,
        last_read_message_id: row.last_read_message_id,
      })),
      [
        { conversation_id: "dm-1", user_id: "u-alice", last_read_message_id: "m1" },
        { conversation_id: "dm-1", user_id: "u-bob", last_read_message_id: "m2" },
      ],
    );

    // rerun is idempotent: counts 0, no duplicate rows, skipped duplicates reported.
    const beforeCounts = {
      users: db.all("SELECT id FROM users").length,
      sessions: db.all("SELECT token_hash FROM sessions").length,
      hosts: db.all("SELECT id FROM hosts").length,
      members: db.all("SELECT host_id FROM host_members").length,
      invites: db.all("SELECT id FROM host_invites").length,
      friends: db.all("SELECT user_id FROM friends").length,
      requests: db.all("SELECT id FROM friend_requests").length,
      blocks: db.all("SELECT blocker_user_id FROM blocks").length,
      groups: db.all("SELECT id FROM friend_groups").length,
      conversations: db.all("SELECT id FROM dm_conversations").length,
      messages: db.all("SELECT id FROM dm_messages").length,
      reads: db.all("SELECT conversation_id FROM dm_reads").length,
    };
    const second = importGatewayJsonToSqlite({ dataDir: dir, db });
    assert.deepEqual(second.errors, []);
    for (const [key, value] of Object.entries(second.counts)) {
      assert.equal(value, 0, `rerun count ${key} should be 0`);
    }
    assert.ok((second.skipped.users_duplicate ?? 0) >= 3);
    assert.ok((second.skipped.socialFriends_duplicate ?? 0) >= 2);
    assert.ok((second.skipped.dmMessages_duplicate ?? 0) >= 3);
    const afterCounts = {
      users: db.all("SELECT id FROM users").length,
      sessions: db.all("SELECT token_hash FROM sessions").length,
      hosts: db.all("SELECT id FROM hosts").length,
      members: db.all("SELECT host_id FROM host_members").length,
      invites: db.all("SELECT id FROM host_invites").length,
      friends: db.all("SELECT user_id FROM friends").length,
      requests: db.all("SELECT id FROM friend_requests").length,
      blocks: db.all("SELECT blocker_user_id FROM blocks").length,
      groups: db.all("SELECT id FROM friend_groups").length,
      conversations: db.all("SELECT id FROM dm_conversations").length,
      messages: db.all("SELECT id FROM dm_messages").length,
      reads: db.all("SELECT conversation_id FROM dm_reads").length,
    };
    assert.deepEqual(afterCounts, beforeCounts);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("importGatewayJsonToSqlite: dryRun reports counts but rolls back schema and rows", () => {
  const dir = tempDir("hl-gw-import-dry-");
  const db = new SqliteDatabase(":memory:");
  try {
    writeFixture(dir);
    const logs: Array<Record<string, unknown>> = [];
    const dry = importGatewayJsonToSqlite({
      dataDir: dir,
      db,
      dryRun: true,
      logger: (event) => logs.push(event),
    });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.errors, []);
    assert.equal(dry.counts.users, 3);
    assert.equal(dry.counts.hosts, 1);
    assert.equal(dry.counts.dmMessages, 3);
    assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE type = 'table'"), []);
    // logger events must not contain secrets / hashes
    const serializedLogs = JSON.stringify(logs);
    assert.doesNotMatch(serializedLogs, /hash-alice|token-alice-secret|host-secret-hash|invite-hash-1/);

    // Same DB can then be migrated + imported for real.
    const real = importGatewayJsonToSqlite({ dataDir: dir, db });
    assert.equal(real.dryRun, false);
    assert.equal(real.counts.users, 3);
    assert.equal(db.all("SELECT id FROM users").length, 3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("importGatewayJsonToSqlite: missing files are no-ops; corrupt JSON reports error without clearing rows", () => {
  const emptyDir = tempDir("hl-gw-import-empty-");
  const corruptDir = tempDir("hl-gw-import-corrupt-");
  const db = new SqliteDatabase(":memory:");
  try {
    const empty = importGatewayJsonToSqlite({ dataDir: emptyDir, db });
    assert.deepEqual(empty.errors, []);
    assert.deepEqual(empty.skipped, {});
    assert.equal(empty.counts.users, 0);

    // Pre-seed a valid database, then try importing a corrupt social file.
    writeFileSync(
      path.join(corruptDir, "users.json"),
      JSON.stringify([
        { id: "u-x", name: "xuser", role: "owner", passwordHash: "hash-x", salt: "s", createdAt: T0 },
      ]),
      "utf8",
    );
    writeFileSync(path.join(corruptDir, "gateway-social.json"), "{ not valid json", "utf8");
    writeFileSync(path.join(corruptDir, "gateway-dm.json"), JSON.stringify({ conversations: [], messages: [], reads: {} }), "utf8");

    const pre = importGatewayJsonToSqlite({ dataDir: corruptDir, db });
    assert.equal(pre.errors.length, 1);
    assert.match(pre.errors[0]!, /gateway-social\.json/);
    assert.equal(pre.counts.users, 1);
    assert.equal(db.all("SELECT id FROM users").length, 1);

    const again = importGatewayJsonToSqlite({ dataDir: corruptDir, db });
    assert.equal(again.errors.length, 1);
    assert.match(again.errors[0]!, /JSON 解析失败/);
    assert.equal(db.all("SELECT id FROM users").length, 1);
    assert.equal(again.counts.users, 0);
  } finally {
    db.close();
    rmSync(emptyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(corruptDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("backupGatewayJsonFiles: snapshots JSON + existing SQLite under backups/pre-sqlite-<timestamp>", () => {
  const dir = tempDir("hl-gw-import-backup-");
  try {
    writeFixture(dir);
    const dbPath = path.join(dir, "gateway.sqlite");
    writeFileSync(dbPath, "fake-sqlite-bytes", "utf8");
    const now = new Date("2026-01-02T03:04:05.678Z");
    const result = backupGatewayJsonFiles({ dataDir: dir, dbPath, now });
    assert.equal(
      result.backupDir,
      path.join(dir, "backups", "pre-sqlite-2026-01-02T03-04-05-678Z"),
    );
    assert.equal(result.sqliteBackup, "gateway.sqlite");
    assert.ok(result.files.includes("users.json"));
    assert.ok(result.files.includes("gateway-dm.json"));
    assert.ok(result.files.includes("gateway-rooms.json"));
    for (const name of result.files) {
      assert.deepEqual(
        readFileSync(path.join(result.backupDir, name)),
        readFileSync(path.join(dir, name)),
      );
    }
    assert.equal(readFileSync(path.join(result.backupDir, "gateway.sqlite"), "utf8"), "fake-sqlite-bytes");
    // JSON sources untouched
    assert.ok(JSON.parse(readFileSync(path.join(dir, "users.json"), "utf8")).length > 0);

    // No existing SQLite: still snapshots JSON and reports sqliteBackup null.
    const noDb = backupGatewayJsonFiles({ dataDir: dir, dbPath: path.join(dir, "missing.sqlite"), now });
    assert.equal(noDb.sqliteBackup, null);
    assert.ok(noDb.files.includes("users.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("migrate-gateway-storage CLI: --dry-run writes nothing, real run creates SQLite, --backup snapshots JSON", async () => {
  const dir = tempDir("hl-gw-import-cli-");
  try {
    writeFixture(dir);
    const usersBefore = readFileSync(path.join(dir, "users.json"), "utf8");
    const dbPath = path.join(dir, "gateway.sqlite");

    const dry = await execFileAsync(
      process.execPath,
      ["--import", LOADER, CLI, "--data-dir", dir, "--db", dbPath, "--dry-run"],
      { cwd: process.cwd() },
    );
    const dryReport = JSON.parse(dry.stdout) as {
      dryRun: boolean;
      counts: Record<string, number>;
      errors: string[];
    };
    assert.equal(dryReport.dryRun, true);
    assert.deepEqual(dryReport.errors, []);
    assert.equal(dryReport.counts.users, 3);
    assert.equal(existsSync(dbPath), false);

    const real = await execFileAsync(
      process.execPath,
      ["--import", LOADER, CLI, "--data-dir", dir, "--db", dbPath, "--backup"],
      { cwd: process.cwd() },
    );
    const realReport = JSON.parse(real.stdout) as {
      dryRun: boolean;
      counts: Record<string, number>;
      errors: string[];
    };
    assert.equal(realReport.dryRun, false);
    assert.deepEqual(realReport.errors, []);
    assert.equal(realReport.counts.users, 3);
    assert.equal(realReport.counts.dmMessages, 3);
    assert.equal(existsSync(dbPath), true);
    assert.equal(readFileSync(path.join(dir, "users.json"), "utf8"), usersBefore);
    assert.ok(readdirSync(path.join(dir, "backups")).some((name) => name.startsWith("pre-sqlite-")));

    const db = new SqliteDatabase(dbPath);
    try {
      assert.equal(db.all("SELECT id FROM users").length, 3);
      assert.equal(db.all("SELECT id FROM dm_conversations").length, 1);
    } finally {
      db.close();
    }

    // Running again does not duplicate rows.
    const second = await execFileAsync(
      process.execPath,
      ["--import", LOADER, CLI, "--data-dir", dir, "--db", dbPath],
      { cwd: process.cwd() },
    );
    const secondReport = JSON.parse(second.stdout) as { counts: Record<string, number>; errors: string[] };
    assert.deepEqual(secondReport.errors, []);
    assert.equal(secondReport.counts.users, 0);
    const verify = new SqliteDatabase(dbPath);
    try {
      assert.equal(verify.all("SELECT id FROM users").length, 3);
    } finally {
      verify.close();
    }

    // Corrupt JSON makes CLI exit non-zero while still printing report.
    writeFileSync(path.join(dir, "gateway-social.json"), "{broken", "utf8");
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          ["--import", LOADER, CLI, "--data-dir", dir, "--db", dbPath],
          { cwd: process.cwd() },
        ),
      (error: unknown) => {
        const err = error as { code?: number; stdout?: string };
        assert.equal(err.code, 1);
        const report = JSON.parse(err.stdout ?? "{}") as { errors?: string[] };
        assert.ok(report.errors?.some((message) => message.includes("gateway-social.json")));
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
