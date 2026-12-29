import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HttpError, type User } from "@hl/contracts";
import type { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";
import { SocialStore } from "../../packages/gateway/src/social.ts";
import {
  gatewaySocialMigrations,
  importLegacySocialJsonIfNeeded,
  MigrationRunner,
  socialRuntimeMigration,
  SqliteDatabase,
  SqliteSocialStore,
} from "../../packages/gateway/src/storage/index.ts";

const TEST_USERS: Record<string, User> = {
  alice: { id: "alice", name: "Alice", role: "member" },
  bob: { id: "bob", name: "Bob", role: "member" },
  carol: { id: "carol", name: "Carol", role: "member" },
  dave: { id: "dave", name: "Dave", role: "member" },
};

function makeAccounts(): GatewayAccounts {
  return {
    users: { list: () => Object.values(TEST_USERS) },
    user: (id: string) => TEST_USERS[id],
    requireUserById: (id: string) => {
      const user = TEST_USERS[id];
      if (!user) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
      return user;
    },
  } as unknown as GatewayAccounts;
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
  const db = new SqliteDatabase(file);
  new MigrationRunner(db, gatewaySocialMigrations).migrate();
  seedUsers(db);
  const accounts = makeAccounts();
  const store = new SqliteSocialStore(db, accounts);
  return { db, store, accounts };
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function rejectsCode(
  action: () => unknown,
  code: string,
  status?: number,
  message?: string | RegExp,
): Promise<void> {
  await assert.rejects(
    async () => {
      await action();
    },
    (error: unknown) => {
      assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
      assert.equal(error.code, code);
      if (status !== undefined) assert.equal(error.status, status);
      if (message !== undefined) {
        if (typeof message === "string") assert.equal(error.message, message);
        else assert.match(error.message, message);
      }
      return true;
    },
  );
}

test("sqlite social: migration 5 applies after 1-4 and adds social runtime schema", () => {
  assert.equal(socialRuntimeMigration.version, 5);
  const db = new SqliteDatabase(":memory:");
  try {
    const applied = new MigrationRunner(db, gatewaySocialMigrations).migrate();
    assert.deepEqual(applied, [1, 2, 3, 4, 5]);
    assert.deepEqual(new MigrationRunner(db, gatewaySocialMigrations).migrate(), []);
    const columns = (table: string) =>
      db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name);
    for (const column of ["sort_order"]) {
      assert.ok(columns("friend_groups").includes(column));
    }
    for (const column of ["remark", "pinned", "sort_order"]) {
      assert.ok(columns("friends").includes(column));
    }
    assert.ok(columns("friend_requests").includes("updated_at"));
    const tables = new Set(
      db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => row.name),
    );
    assert.ok(tables.has("social_privacy"));
    assert.ok(tables.has("friend_invites"));
    const indexes = new Set(
      db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .map((row) => row.name),
    );
    for (const name of [
      "idx_friend_groups_user_order",
      "idx_friends_user_status",
      "idx_friend_requests_pair",
      "idx_friend_invites_owner",
      "idx_friend_invites_expires",
    ]) {
      assert.ok(indexes.has(name), `missing index ${name}`);
    }
  } finally {
    db.close();
  }
});

test("sqlite social: privacy defaults, update validation, search rules and presence", async () => {
  const { db, store } = makeSqlite();
  try {
    assert.deepEqual(store.privacyOf("bob"), {
      searchableByHandle: true,
      requestPolicy: "everyone",
      showOnline: true,
    });

    const updated = await store.updatePrivacy("bob", {
      searchableByHandle: false,
      requestPolicy: "link-only",
      showOnline: false,
    });
    assert.deepEqual(updated, {
      searchableByHandle: false,
      requestPolicy: "link-only",
      showOnline: false,
    });
    await rejectsCode(
      () => store.updatePrivacy("bob", { requestPolicy: "friends" as never }),
      "INVALID_PRIVACY",
      422,
      "好友请求策略无效",
    );
    assert.equal(store.privacyOf("bob").requestPolicy, "link-only");

    // 搜索按精确 handle（去 @/空白、大小写不敏感），受隐私与拉黑限制
    assert.equal(store.searchByHandle("alice", " @BOB "), null);
    await store.updatePrivacy("bob", { searchableByHandle: true, requestPolicy: "everyone" });
    assert.equal(store.searchByHandle("alice", "@bob")?.id, "bob");
    assert.equal(store.searchByHandle("bob", "bob"), null);
    assert.equal(store.searchByHandle("alice", "missing"), null);
    assert.deepEqual(store.privacyOf("bob"), {
      searchableByHandle: true,
      requestPolicy: "everyone",
      showOnline: false,
    });

    // showOnline 隐私 + 注入 presence provider
    await store.sendRequest("alice", { userId: "bob" });
    const request = store.listRequests("bob").incoming[0]!;
    await store.acceptRequest("bob", request.id);
    store.setPresenceProvider({ isOnline: (userId) => userId === "bob" });
    const hidden = store.listFriends("alice")[0]!;
    assert.equal(hidden.online, false);
    await store.updatePrivacy("bob", { showOnline: true });
    assert.equal(store.listFriends("alice")[0]!.online, true);
    await store.updatePrivacy("bob", { showOnline: false });
    assert.equal(store.listFriends("alice")[0]!.online, false);

    // 拉黑后搜索隐藏
    await store.blockUser("bob", "alice");
    await store.updatePrivacy("alice", { searchableByHandle: true });
    assert.equal(store.searchByHandle("bob", "alice"), null);
  } finally {
    db.close();
  }
});

test("sqlite social: friend requests send/list/accept/reject/cancel and errors", async () => {
  const { db, store } = makeSqlite();
  try {
    await rejectsCode(() => store.sendRequest("alice", { handle: "ghost" }), "USER_NOT_FOUND", 404);
    await rejectsCode(() => store.sendRequest("alice", { userId: "ghost" }), "USER_NOT_FOUND", 404);
    await rejectsCode(() => store.sendRequest("alice", { userId: "alice" }), "SELF_FRIEND", 422);

    const first = await store.sendRequest("alice", { handle: "@Bob", message: "  hello  " });
    assert.equal(first.request.status, "pending");
    assert.equal(first.request.from.id, "alice");
    assert.equal(first.request.to.id, "bob");
    assert.equal(first.request.message, "hello");
    assert.equal(first.autoAccepted, undefined);
    assert.equal(first.request.createdAt, first.request.updatedAt);

    await rejectsCode(
      () => store.sendRequest("alice", { userId: "bob" }),
      "REQUEST_PENDING",
      409,
      "好友请求已发送，等待对方处理",
    );
    const second = await store.sendRequest("carol", { userId: "bob" });
    assert.equal(second.request.status, "pending");

    const bobIncoming = store.listRequests("bob").incoming;
    assert.deepEqual(
      new Set(bobIncoming.map((request) => request.from.id)),
      new Set(["alice", "carol"]),
    );
    for (let i = 1; i < bobIncoming.length; i += 1) {
      assert.ok(bobIncoming[i - 1]!.createdAt >= bobIncoming[i]!.createdAt);
    }
    assert.equal(store.listRequests("alice").outgoing.length, 1);
    assert.equal(store.listRequests("alice").incoming.length, 0);

    // 仅接收方/发送方可以操作
    await rejectsCode(() => store.acceptRequest("carol", first.request.id), "FORBIDDEN", 403);
    await rejectsCode(() => store.rejectRequest("carol", first.request.id), "FORBIDDEN", 403);
    await rejectsCode(() => store.cancelRequest("bob", first.request.id), "FORBIDDEN", 403);
    await rejectsCode(() => store.acceptRequest("bob", "missing"), "REQUEST_NOT_FOUND", 404);

    const rejected = await store.rejectRequest("bob", second.request.id);
    assert.equal(rejected.status, "rejected");
    assert.ok(rejected.updatedAt >= rejected.createdAt);
    await rejectsCode(() => store.acceptRequest("bob", second.request.id), "REQUEST_CLOSED", 409);

    const cancelled = await store.cancelRequest("alice", first.request.id);
    assert.equal(cancelled.status, "cancelled");
    await rejectsCode(() => store.cancelRequest("alice", first.request.id), "REQUEST_CLOSED", 409);
    assert.deepEqual(store.listRequests("bob"), { incoming: [], outgoing: [] });

    const third = await store.sendRequest("dave", { userId: "bob" });
    const friend = await store.acceptRequest("bob", third.request.id);
    assert.equal(friend.user.id, "dave");
    assert.equal(store.areFriends("bob", "dave"), true);
    assert.equal(store.areFriends("dave", "bob"), true);
    await rejectsCode(
      () => store.sendRequest("bob", { userId: "dave" }),
      "ALREADY_FRIENDS",
      409,
      "已经是好友",
    );
    await rejectsCode(
      () => store.acceptRequest("bob", third.request.id),
      "REQUEST_CLOSED",
      409,
    );

    // 拉黑会取消双方待处理请求，再接受返回已处理
    const pending = await store.sendRequest("alice", { userId: "carol" });
    await store.blockUser("carol", "alice");
    await rejectsCode(
      () => store.acceptRequest("carol", pending.request.id),
      "REQUEST_CLOSED",
      409,
    );
    // 拉黑后直接按 id 发送也被拦截
    await rejectsCode(
      () => store.sendRequest("alice", { userId: "carol" }),
      "BLOCKED",
      403,
    );
  } finally {
    db.close();
  }
});

test("sqlite social: reverse request auto-accepts and privacy policies block direct requests", async () => {
  const { db, store } = makeSqlite();
  try {
    const b2a = await store.sendRequest("bob", { handle: "alice" });
    assert.equal(b2a.request.status, "pending");
    // 第三个用户同发请求，自动接受后应被取消
    const c2a = await store.sendRequest("carol", { userId: "alice" });
    const a2b = await store.sendRequest("alice", { handle: "bob" });
    assert.ok(a2b.autoAccepted);
    assert.equal(a2b.autoAccepted.user.id, "bob");
    assert.equal(a2b.request.status, "accepted");
    assert.equal(store.areFriends("alice", "bob"), true);
    assert.equal(store.listRequests("bob").incoming.length, 0);
    // Carol 发给 Alice 的请求与 Alice-Bob 无关，仍保持待处理
    assert.equal(store.listRequests("alice").incoming.length, 1);
    assert.equal(store.listRequests("carol").outgoing.length, 1);
    const row = db.get<{ status: string }>(
      "SELECT status FROM friend_requests WHERE id = ?",
      c2a.request.id,
    );
    assert.equal(row?.status, "pending");
    // 已接受请求及同对的其它 pending 清理：再发一条 carol->bob 后由 bob 接受 alice? 无需；
    // 验证 accepted 请求落库
    const acceptedRow = db.get<{ status: string }>(
      "SELECT status FROM friend_requests WHERE id = ?",
      b2a.request.id,
    );
    assert.equal(acceptedRow?.status, "accepted");

    // 清理 carol->alice 的待处理请求后测试隐私策略
    await store.cancelRequest("carol", c2a.request.id);

    // privacy nobody / link-only 拒绝直接请求，且只暴露统一错误
    await store.updatePrivacy("carol", { requestPolicy: "nobody" });
    await rejectsCode(
      () => store.sendRequest("alice", { userId: "carol" }),
      "FRIEND_REQUESTS_CLOSED",
      403,
      "对方暂不接收好友请求",
    );
    await store.updatePrivacy("carol", { requestPolicy: "link-only" });
    await rejectsCode(
      () => store.sendRequest("alice", { userId: "carol" }),
      "FRIEND_REQUESTS_CLOSED",
      403,
      "对方仅接受好友邀请链接",
    );
  } finally {
    db.close();
  }
});

test("sqlite social: groups CRUD, validation, reorder and delete resets contacts", async () => {
  const { db, store } = makeSqlite();
  try {
    const request = await store.sendRequest("alice", { userId: "bob" });
    await store.acceptRequest("bob", request.request.id);

    await rejectsCode(() => store.createGroup("alice", "   "), "EMPTY_GROUP_NAME", 422);
    await rejectsCode(() => store.createGroup("alice", "x".repeat(25)), "GROUP_NAME_TOO_LONG", 422);

    const work = await store.createGroup("alice", " 工作 ");
    assert.equal(work.name, "工作");
    assert.equal(work.order, 0);
    await rejectsCode(() => store.createGroup("alice", "工作"), "GROUP_EXISTS", 409);
    const friends = await store.createGroup("alice", "Friends");
    assert.equal(friends.order, 1);

    const renamed = await store.renameGroup("alice", friends.id, "好友");
    assert.equal(renamed.name, "好友");
    assert.equal(renamed.order, 1);
    await rejectsCode(() => store.renameGroup("alice", friends.id, "工作"), "GROUP_EXISTS", 409);
    await rejectsCode(() => store.renameGroup("bob", friends.id, "别人"), "GROUP_NOT_FOUND", 404);
    await rejectsCode(() => store.renameGroup("alice", "missing", "x"), "GROUP_NOT_FOUND", 404);

    const reordered = await store.reorderGroups("alice", [friends.id, work.id]);
    assert.deepEqual(
      reordered.map((group) => [group.name, group.order]),
      [
        ["好友", 0],
        ["工作", 1],
      ],
    );
    await rejectsCode(
      () => store.reorderGroups("alice", [work.id]),
      "INVALID_GROUP_ORDER",
      422,
      "分组顺序不完整",
    );
    await rejectsCode(
      () => store.reorderGroups("alice", [work.id, "missing"]),
      "INVALID_GROUP_ORDER",
      422,
    );

    await store.updateContact("alice", "bob", { groupId: friends.id, remark: "Bob 同学" });
    const beforeDelete = store.listFriends("alice")[0]!;
    assert.equal(beforeDelete.groupId, friends.id);
    await store.deleteGroup("alice", friends.id);
    const afterDelete = store.listFriends("alice")[0]!;
    assert.equal(afterDelete.groupId, undefined);
    assert.equal(afterDelete.remark, "Bob 同学");
    assert.deepEqual(
      store.listGroups("alice").map((group) => group.id),
      [work.id],
    );
    await rejectsCode(() => store.deleteGroup("alice", friends.id), "GROUP_NOT_FOUND", 404);
    // 分组名大小写不敏感查重
    await store.createGroup("alice", "Work");
    await rejectsCode(() => store.createGroup("alice", "WORK"), "GROUP_EXISTS", 409);
  } finally {
    db.close();
  }
});

test("sqlite social: contacts remark/pinned/order, sorting and field clearing", async () => {
  const { db, store } = makeSqlite();
  try {
    for (const friend of ["bob", "carol", "dave"]) {
      const req = await store.sendRequest("alice", { userId: friend });
      await store.acceptRequest(friend, req.request.id);
    }
    const group = await store.createGroup("alice", "同事");

    await rejectsCode(
      () => store.updateContact("alice", "ghost", { remark: "x" }),
      "NOT_FRIENDS",
      404,
    );
    await rejectsCode(
      () => store.updateContact("alice", "bob", { groupId: "missing" }),
      "GROUP_NOT_FOUND",
      404,
    );

    const bob = await store.updateContact("alice", "bob", {
      remark: "  Bob 备注超出长度会被截断到三十二个字符以内  ",
      groupId: group.id,
      pinned: true,
      order: 2,
    });
    assert.equal(bob.remark, "Bob 备注超出长度会被截断到三十二个字符以内".slice(0, 32));
    assert.equal(bob.groupId, group.id);
    assert.equal(bob.pinned, true);
    assert.equal(bob.order, 2);

    await store.updateContact("alice", "carol", { pinned: true, order: 1 });
    await store.updateContact("alice", "dave", { remark: "Dave", order: 0 });

    const listed = store.listFriends("alice");
    // pinned 优先，其次 order 升序
    assert.deepEqual(
      listed.map((entry) => entry.user.id),
      ["carol", "bob", "dave"],
    );
    // Alice 还保持独立的默认偏好：对方视角无备注/置顶
    const bobView = store.listFriends("bob");
    assert.equal(bobView[0]!.user.id, "alice");
    assert.equal(bobView[0]!.remark, undefined);
    assert.equal(bobView[0]!.pinned, undefined);

    // 清除字段
    const cleared = await store.updateContact("alice", "bob", {
      remark: "",
      groupId: null,
      pinned: false,
      order: null,
    });
    assert.equal(cleared.remark, undefined);
    assert.equal(cleared.groupId, undefined);
    assert.equal(cleared.pinned, undefined);
    assert.equal(cleared.order, undefined);
    await store.updateContact("alice", "carol", { pinned: false, order: null });
    const afterClear = store.listFriends("alice");
    // dave order=0 最前，其余无 order 按名称（Bob < Carol）
    assert.deepEqual(
      afterClear.map((entry) => entry.user.id),
      ["dave", "bob", "carol"],
    );

    await store.removeFriend("alice", "dave");
    await rejectsCode(() => store.removeFriend("alice", "dave"), "NOT_FRIENDS", 404);
    assert.equal(store.areFriends("alice", "dave"), false);
    await rejectsCode(
      () => store.updateContact("alice", "dave", { remark: "x" }),
      "NOT_FRIENDS",
      404,
    );
  } finally {
    db.close();
  }
});

test("sqlite social: blocks remove friendships/requests and unblock restores access", async () => {
  const { db, store } = makeSqlite();
  try {
    await rejectsCode(() => store.blockUser("alice", "alice"), "SELF_BLOCK", 422);
    await rejectsCode(() => store.blockUser("alice", "ghost"), "USER_NOT_FOUND", 404);

    const req = await store.sendRequest("alice", { userId: "bob" });
    await store.acceptRequest("bob", req.request.id);
    await store.updateContact("alice", "bob", { remark: "BFF" });
    const pending = await store.sendRequest("carol", { userId: "bob" });

    await store.blockUser("bob", "carol");
    assert.equal(store.hasBlocked("bob", "carol"), true);
    assert.equal(store.hasBlocked("carol", "bob"), false);
    assert.equal(store.isBlockedBetween("carol", "bob"), true);
    assert.deepEqual(store.listBlocks("bob").map((u) => u.id), ["carol"]);
    assert.equal(
      db.get<{ status: string }>("SELECT status FROM friend_requests WHERE id = ?", pending.request.id)
        ?.status,
      "cancelled",
    );

    await store.blockUser("bob", "alice");
    assert.equal(store.areFriends("alice", "bob"), false);
    assert.deepEqual(store.listFriends("alice"), []);
    assert.deepEqual(store.listFriends("bob"), []);
    const contact = db.get<{ remark: string | null }>(
      "SELECT remark FROM friends WHERE user_id = 'alice' AND friend_user_id = 'bob'",
    );
    assert.equal(contact, undefined);
    await rejectsCode(
      () => store.sendRequest("alice", { userId: "bob" }),
      "BLOCKED",
      403,
    );
    await rejectsCode(
      () => store.sendRequest("carol", { userId: "bob" }),
      "BLOCKED",
      403,
    );

    // 幂等拉黑不重复增加
    await store.blockUser("bob", "carol");
    assert.equal(store.listBlocks("bob").length, 2);
    await store.unblockUser("bob", "carol");
    await store.unblockUser("bob", "missing");
    assert.deepEqual(store.listBlocks("bob").map((u) => u.id), ["alice"]);
    assert.equal(store.isBlockedBetween("bob", "carol"), false);
  } finally {
    db.close();
  }
});

test("sqlite social: friend invites token hashing, accept, maxUses, revoke, expiry and policies", async () => {
  const { db, store } = makeSqlite();
  try {
    const invite = await store.createFriendInvite("bob", { maxUses: 1 });
    assert.match(invite.id, /^finv-/);
    assert.match(invite.token, /^[0-9a-f]{48}$/);
    assert.equal(invite.maxUses, 1);
    assert.ok(invite.expiresAt - invite.createdAt >= 5 * 60_000);

    const stored = db.get<{ token_hash: string; accepted_by_json: string | null }>(
      "SELECT token_hash, accepted_by_json FROM friend_invites WHERE id = ?",
      invite.id,
    );
    assert.equal(stored?.token_hash, createHash("sha256").update(invite.token).digest("hex"));
    assert.notEqual(stored?.token_hash, invite.token);
    assert.equal(stored?.accepted_by_json, null);

    const summaries = store.listFriendInvites("bob");
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.status, "pending");
    assert.equal("token" in (summaries[0] as unknown as Record<string, unknown>), false);
    assert.equal(store.listFriendInvites("alice").length, 0);

    const friend = await store.acceptFriendInvite("alice", invite.token);
    assert.equal(friend.user.id, "bob");
    assert.equal(store.areFriends("alice", "bob"), true);
    assert.equal(store.listFriendInvites("bob")[0]!.usedCount, 1);
    assert.equal(store.listFriendInvites("bob")[0]!.status, "used");

    await rejectsCode(
      () => store.acceptFriendInvite("carol", invite.token),
      "INVITE_USED",
      409,
      "邀请链接已用完",
    );
    await rejectsCode(() => store.acceptFriendInvite("bob", invite.token), "SELF_FRIEND", 422);
    await rejectsCode(() => store.acceptFriendInvite("alice", "bad token"), "INVITE_NOT_FOUND", 404);
    await rejectsCode(() => store.acceptFriendInvite("alice", "x".repeat(257)), "INVITE_NOT_FOUND", 404);
    await rejectsCode(
      () => store.revokeFriendInvite("bob", invite.id),
      "INVITE_USED",
      409,
      "邀请已用完，无法撤销",
    );

    // 已成好友再次接受不消耗次数（返回好友视图）
    const again = await store.createFriendInvite("bob", { maxUses: 2 });
    await store.acceptFriendInvite("alice", again.token);
    assert.equal(store.listFriendInvites("bob").find((i) => i.id === again.id)?.usedCount, 0);
    await store.acceptFriendInvite("carol", again.token);
    assert.equal(store.listFriendInvites("bob").find((i) => i.id === again.id)?.usedCount, 1);

    // 撤销
    const revokable = await store.createFriendInvite("bob", { maxUses: 5 });
    const revoked = await store.revokeFriendInvite("bob", revokable.id);
    assert.equal(revoked.status, "revoked");
    assert.ok(revoked.revokedAt);
    await rejectsCode(
      () => store.revokeFriendInvite("bob", revokable.id),
      "INVITE_REVOKED",
      409,
      "邀请已撤销",
    );
    await rejectsCode(
      () => store.acceptFriendInvite("dave", revokable.token),
      "INVITE_REVOKED",
      409,
      "邀请已撤销",
    );
    await rejectsCode(() => store.revokeFriendInvite("alice", revokable.id), "INVITE_NOT_FOUND", 404);
    await rejectsCode(() => store.revokeFriendInvite("bob", "missing"), "INVITE_NOT_FOUND", 404);

    // 过期（直接改库时间模拟）
    const expiring = await store.createFriendInvite("bob", { maxUses: 5 });
    db.run(
      "UPDATE friend_invites SET expires_at = ? WHERE id = ?",
      new Date(Date.now() - 1000).toISOString(),
      expiring.id,
    );
    await rejectsCode(
      () => store.acceptFriendInvite("dave", expiring.token),
      "INVITE_EXPIRED",
      410,
      "邀请已过期",
    );
    await rejectsCode(
      () => store.revokeFriendInvite("bob", expiring.id),
      "INVITE_EXPIRED",
      409,
      "邀请已过期",
    );
    assert.equal(store.listFriendInvites("bob").find((i) => i.id === expiring.id)?.status, "expired");

    // link-only 仍允许邀请链接；nobody 拒绝
    await store.updatePrivacy("dave", { requestPolicy: "link-only" });
    const daveInvite = await store.createFriendInvite("dave", { maxUses: 1 });
    await rejectsCode(
      () => store.sendRequest("bob", { userId: "dave" }),
      "FRIEND_REQUESTS_CLOSED",
      403,
    );
    const joined = await store.acceptFriendInvite("bob", daveInvite.token);
    assert.equal(joined.user.id, "dave");
    await store.updatePrivacy("dave", { requestPolicy: "nobody" });
    const blockedByPrivacy = await store.createFriendInvite("dave", { maxUses: 1 });
    await rejectsCode(
      () => store.acceptFriendInvite("carol", blockedByPrivacy.token),
      "FRIEND_REQUESTS_CLOSED",
      403,
    );

    // 拉黑后邀请不可接受
    const bobInvite = await store.createFriendInvite("bob", { maxUses: 1 });
    await store.blockUser("bob", "carol");
    await rejectsCode(
      () => store.acceptFriendInvite("carol", bobInvite.token),
      "BLOCKED",
      403,
    );
  } finally {
    db.close();
  }
});

test("sqlite social: QR-style single active invite and 50 active invite limit", async () => {
  const { db, store } = makeSqlite();
  try {
    const stale = await store.createFriendInvite("alice", { maxUses: 20 });
    const fresh = await store.createFriendInvite("alice", { maxUses: 20 });
    await store.revokeFriendInvite("alice", stale.id);
    const pending = store.listFriendInvites("alice").filter((invite) => invite.status === "pending");
    assert.deepEqual(
      pending.map((invite) => invite.id),
      [fresh.id],
    );

    // 使用默认 7 天 TTL，最多 50 个进行中的邀请
    for (let i = 0; i < 50; i += 1) {
      await store.createFriendInvite("bob", { maxUses: 1 });
    }
    assert.equal(
      store.listFriendInvites("bob").filter((invite) => invite.status === "pending").length,
      50,
    );
    await rejectsCode(
      () => store.createFriendInvite("bob", { maxUses: 1 }),
      "TOO_MANY_INVITES",
      409,
      "进行中的好友邀请过多，请先撤销部分邀请",
    );
  } finally {
    db.close();
  }
});

test("sqlite social: persists across reopen and preserves timestamps/token hashes", async () => {
  const dir = tempDir("hl-social-persist-");
  const file = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | undefined;
  try {
    const first = makeSqlite(file);
    db = first.db;
    const request = await first.store.sendRequest("alice", { userId: "bob", message: "persist" });
    assert.equal(request.request.status, "pending");
    await first.store.acceptRequest("bob", request.request.id);
    const group = await first.store.createGroup("alice", "Friends");
    const contact = await first.store.updateContact("alice", "bob", {
      remark: "Bob",
      groupId: group.id,
      pinned: true,
      order: 3,
    });
    await first.store.updatePrivacy("bob", { searchableByHandle: false, requestPolicy: "link-only" });
    const invite = await first.store.createFriendInvite("bob", { maxUses: 2 });
    await first.store.blockUser("carol", "dave");
    const friendsBefore = first.store.listFriends("alice");
    const groupsBefore = first.store.listGroups("alice");
    const invitesBefore = first.store.listFriendInvites("bob");
    const friendSince = contact.friendSince;
    db.close();
    db = undefined;

    db = new SqliteDatabase(file);
    seedUsers(db);
    const store = new SqliteSocialStore(db, makeAccounts());
    await store.load();
    assert.deepEqual(store.listFriends("alice"), friendsBefore);
    assert.equal(store.listFriends("alice")[0]!.friendSince, friendSince);
    assert.deepEqual(store.listGroups("alice"), groupsBefore);
    assert.deepEqual(store.listFriendInvites("bob"), invitesBefore);
    assert.equal(store.listFriendInvites("bob")[0]!.status, "pending");
    assert.deepEqual(store.privacyOf("bob"), {
      searchableByHandle: false,
      requestPolicy: "link-only",
      showOnline: true,
    });
    assert.deepEqual(store.listBlocks("carol").map((u) => u.id), ["dave"]);

    // 重开后旧邀请 token 依然可接受（只存哈希）
    const friend = await store.acceptFriendInvite("dave", invite.token);
    assert.equal(friend.user.id, "bob");
    assert.equal(store.areFriends("bob", "dave"), true);
    assert.equal(store.listFriendInvites("bob")[0]!.usedCount, 1);
    await store.flush();
  } finally {
    db?.close();
    removeDir(dir);
  }
});

test("sqlite social: cleanupUser removes all social state and acceptedBy references", async () => {
  const { db, store } = makeSqlite();
  try {
    const bobInvite = await store.createFriendInvite("bob", { maxUses: 5 });
    await store.acceptFriendInvite("alice", bobInvite.token);
    const reqCA = await store.sendRequest("carol", { userId: "alice" });
    assert.equal(reqCA.request.status, "pending");
    await store.createGroup("alice", "G");
    await store.updateContact("alice", "bob", { remark: "B" });
    await store.updatePrivacy("alice", { searchableByHandle: false });
    await store.blockUser("alice", "dave");
    await store.blockUser("dave", "alice");
    const ownInvite = await store.createFriendInvite("alice", { maxUses: 5 });

    await store.cleanupUser("alice");
    assert.equal(store.areFriends("alice", "bob"), false);
    assert.equal(store.areFriends("bob", "alice"), false);
    assert.deepEqual(store.listFriends("bob"), []);
    assert.deepEqual(store.listRequests("alice"), { incoming: [], outgoing: [] });
    assert.deepEqual(store.listRequests("bob"), { incoming: [], outgoing: [] });
    assert.deepEqual(store.listRequests("carol"), { incoming: [], outgoing: [] });
    assert.deepEqual(store.listBlocks("alice"), []);
    assert.deepEqual(store.listBlocks("dave"), []);
    assert.deepEqual(store.listGroups("alice"), []);
    assert.deepEqual(store.privacyOf("alice"), {
      searchableByHandle: true,
      requestPolicy: "everyone",
      showOnline: true,
    });
    assert.equal(
      db.get("SELECT id FROM friend_invites WHERE id = ?", ownInvite.id),
      undefined,
    );
    const bobInviteSummary = store.listFriendInvites("bob").find((i) => i.id === bobInvite.id)!;
    assert.equal(bobInviteSummary.usedCount, 1);
    const acceptedRow = db.get<{ accepted_by_json: string | null }>(
      "SELECT accepted_by_json FROM friend_invites WHERE id = ?",
      bobInvite.id,
    );
    assert.equal(acceptedRow?.accepted_by_json, "[]");
  } finally {
    db.close();
  }
});

test("sqlite social: legacy JSON import roundtrip matches JSON semantics", async () => {
  const dir = tempDir("hl-social-import-");
  let db: SqliteDatabase | undefined;
  try {
    const accounts = makeAccounts();
    const jsonStore = new SocialStore(dir, accounts);
    await jsonStore.load();
    await jsonStore.updatePrivacy("alice", {
      searchableByHandle: false,
      requestPolicy: "link-only",
      showOnline: false,
    });
    await jsonStore.updatePrivacy("carol", { requestPolicy: "nobody" });

    const g1 = await jsonStore.createGroup("alice", "Work");
    const g2 = await jsonStore.createGroup("alice", "Friends");
    await jsonStore.renameGroup("alice", g2.id, "好友");
    await jsonStore.reorderGroups("alice", [g2.id, g1.id]);

    const reqAB = await jsonStore.sendRequest("alice", { handle: "bob", message: "hi" });
    await jsonStore.acceptRequest("bob", reqAB.request.id);
    const reqDB = await jsonStore.sendRequest("dave", { userId: "bob" });
    await jsonStore.acceptRequest("bob", reqDB.request.id);

    await jsonStore.updateContact("alice", "bob", {
      remark: "Bob 同学",
      groupId: g2.id,
      pinned: true,
      order: 1,
    });
    await jsonStore.updateContact("bob", "alice", { remark: "Alice" });

    await jsonStore.sendRequest("alice", { userId: "dave", message: "pending" });
    const rejectedReq = await jsonStore.sendRequest("carol", { userId: "dave" });
    await jsonStore.rejectRequest("dave", rejectedReq.request.id);
    await jsonStore.blockUser("carol", "alice");

    const inviteBob = await jsonStore.createFriendInvite("bob", { maxUses: 2 });
    await jsonStore.acceptFriendInvite("carol", inviteBob.token);
    const inviteAlice = await jsonStore.createFriendInvite("alice", { maxUses: 5 });
    await jsonStore.revokeFriendInvite("alice", inviteAlice.id);
    const inviteDave = await jsonStore.createFriendInvite("dave", { maxUses: 1 });
    await jsonStore.flush();

    db = new SqliteDatabase(":memory:");
    new MigrationRunner(db, gatewaySocialMigrations).migrate();
    seedUsers(db);
    const result = importLegacySocialJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, {
      friendships: 3,
      requests: 4,
      blocks: 1,
      groups: 2,
      contacts: 2,
      friendInvites: 3,
      privacy: 2,
      skipped: 0,
    });
    // 表非空时不再重复导入
    assert.equal(importLegacySocialJsonIfNeeded({ dataDir: dir, db }), null);

    const sqliteStore = new SqliteSocialStore(db, accounts);
    await sqliteStore.load();
    for (const userId of Object.keys(TEST_USERS)) {
      assert.deepEqual(sqliteStore.listFriends(userId), jsonStore.listFriends(userId));
      assert.deepEqual(sqliteStore.listGroups(userId), jsonStore.listGroups(userId));
      assert.deepEqual(sqliteStore.listRequests(userId), jsonStore.listRequests(userId));
      assert.deepEqual(sqliteStore.listBlocks(userId), jsonStore.listBlocks(userId));
      assert.deepEqual(sqliteStore.listFriendInvites(userId), jsonStore.listFriendInvites(userId));
      assert.deepEqual(sqliteStore.privacyOf(userId), jsonStore.privacyOf(userId));
    }
    // 导入的已拒绝请求仍在库中保留状态与时间戳
    const rejectedRow = db.get<{ status: string; updated_at: string; responded_at: string }>(
      "SELECT status, updated_at, responded_at FROM friend_requests WHERE id = ?",
      rejectedReq.request.id,
    );
    assert.equal(rejectedRow?.status, "rejected");
    assert.equal(rejectedRow?.updated_at, rejectedRow?.responded_at);

    // 导入的邀请 token 仍可用；哈希已保存且无明文
    const row = db.get<{ token_hash: string }>(
      "SELECT token_hash FROM friend_invites WHERE id = ?",
      inviteDave.id,
    );
    assert.equal(row?.token_hash, createHash("sha256").update(inviteDave.token).digest("hex"));
    const accepted = await sqliteStore.acceptFriendInvite("alice", inviteDave.token);
    assert.equal(accepted.user.id, "dave");
    assert.equal(sqliteStore.areFriends("alice", "dave"), true);
    assert.equal(sqliteStore.listRequests("alice").incoming.length, 0);
    assert.equal(sqliteStore.listRequests("dave").incoming.length, 0);

    // 兼容清理
    await sqliteStore.cleanupUser("dave");
    assert.equal(sqliteStore.areFriends("alice", "dave"), false);
  } finally {
    db?.close();
    removeDir(dir);
  }
});

test("sqlite social: legacy import skips malformed/orphan entries and rejects corrupt files", async () => {
  const dir = tempDir("hl-social-import-bad-");
  const db = new SqliteDatabase(":memory:");
  try {
    new MigrationRunner(db, gatewaySocialMigrations).migrate();
    seedUsers(db);
    assert.equal(importLegacySocialJsonIfNeeded({ dataDir: dir, db }), null);

    writeFileSync(path.join(dir, "gateway-social.json"), "{ not valid json", "utf8");
    assert.throws(
      () => importLegacySocialJsonIfNeeded({ dataDir: dir, db }),
      /Failed to read legacy gateway-social\.json/,
    );
    writeFileSync(path.join(dir, "gateway-social.json"), "[]", "utf8");
    assert.throws(
      () => importLegacySocialJsonIfNeeded({ dataDir: dir, db }),
      /must be a JSON object/,
    );

    writeFileSync(
      path.join(dir, "gateway-social.json"),
      JSON.stringify({
        groups: [
          { id: "g1", ownerUserId: "alice", name: "Good", order: 3, createdAt: 1000, updatedAt: 2000 },
          { id: "g-orphan", ownerUserId: "ghost", name: "X" },
          { id: "g-noname", ownerUserId: "alice" },
        ],
        friendships: [
          { id: "f1", userA: "alice", userB: "bob", createdAt: 1100 },
          { userA: "alice", userB: "alice" },
          { userA: "alice", userB: "ghost" },
        ],
        contacts: [
          {
            ownerUserId: "alice",
            friendUserId: "bob",
            remark: "B",
            groupId: "g1",
            pinned: true,
            order: 5,
            updatedAt: 1200,
          },
          { ownerUserId: "alice", friendUserId: "carol", remark: "orphan" },
        ],
        requests: [
          {
            id: "r1",
            fromUserId: "bob",
            toUserId: "alice",
            status: "pending",
            message: "hi",
            createdAt: 1300,
            updatedAt: 1300,
          },
          { id: "r-bad-status", fromUserId: "bob", toUserId: "alice", status: "weird" },
          { id: "r-orphan", fromUserId: "bob", toUserId: "ghost" },
        ],
        blocks: [
          { userId: "bob", blockedUserId: "carol", createdAt: 1400 },
          { userId: "bob", blockedUserId: "bob" },
        ],
        friendInvites: [
          {
            id: "i1",
            ownerUserId: "bob",
            tokenHash: "hash1",
            createdAt: 1500,
            expiresAt: 9_999_999_999_999,
            maxUses: 2,
            usedCount: 0,
          },
          { id: "i-bad", ownerUserId: "bob", tokenHash: "hash2", createdAt: 1500 },
        ],
        privacy: {
          alice: { searchableByHandle: false, requestPolicy: "nobody", showOnline: false },
          ghost: { searchableByHandle: false },
          bob: "bad",
        },
      }),
      "utf8",
    );
    const result = importLegacySocialJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, {
      friendships: 1,
      requests: 1,
      blocks: 1,
      groups: 1,
      contacts: 1,
      friendInvites: 1,
      privacy: 1,
      skipped: 11,
    });
    const store = new SqliteSocialStore(db, makeAccounts());
    assert.deepEqual(store.listGroups("alice").map((g) => [g.name, g.order]), [["Good", 3]]);
    assert.equal(store.listFriends("alice")[0]!.remark, "B");
    assert.equal(store.listFriends("alice")[0]!.pinned, true);
    assert.equal(store.listFriends("alice")[0]!.order, 5);
    assert.deepEqual(store.listRequests("alice").incoming[0]?.from.id, "bob");
    assert.deepEqual(store.listBlocks("bob").map((u) => u.id), ["carol"]);
    assert.equal(store.listFriendInvites("bob")[0]?.id, "i1");
    assert.equal(store.privacyOf("alice").requestPolicy, "nobody");
    assert.equal(store.privacyOf("bob").requestPolicy, "everyone");
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("sqlite social: malformed rows are skipped/fallback without crashing reads", async () => {
  const { db, store } = makeSqlite();
  try {
    store.privacyOf("alice"); // ensure schema via public method
    // 无效状态/时间的好友行不计入
    db.run(
      `INSERT INTO friends (user_id, friend_user_id, group_id, status, created_at, updated_at, remark, pinned, sort_order)
       VALUES ('alice', 'bob', NULL, 'weird', 'not-a-date', 'not-a-date', 'X', 1, 1)`,
    );
    db.run(
      `INSERT INTO friends (user_id, friend_user_id, group_id, status, created_at, updated_at, remark, pinned, sort_order)
       VALUES ('alice', 'carol', NULL, 'accepted', 'not-a-date', 'not-a-date', 'BadTime', 0, NULL)`,
    );
    assert.equal(store.areFriends("alice", "bob"), false);
    const friends = store.listFriends("alice");
    assert.deepEqual(friends.map((entry) => entry.user.id), ["carol"]);
    assert.equal(friends[0]!.remark, "BadTime");

    // 无效请求状态/时间不列出
    db.run(
      `INSERT INTO friend_requests (id, from_user_id, to_user_id, message, status, created_at, responded_at, updated_at)
       VALUES ('bad1', 'bob', 'alice', 'x', 'bogus', ?, NULL, ?)`,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    db.run(
      `INSERT INTO friend_requests (id, from_user_id, to_user_id, message, status, created_at, responded_at, updated_at)
       VALUES ('bad2', 'bob', 'alice', 'x', 'pending', 'not-a-date', NULL, 'not-a-date')`,
    );
    db.run(
      `INSERT INTO friend_requests (id, from_user_id, to_user_id, message, status, created_at, responded_at, updated_at)
       VALUES ('good1', 'bob', 'alice', 'ok', 'pending', ?, NULL, ?)`,
      new Date(1000).toISOString(),
      new Date(1000).toISOString(),
    );
    assert.deepEqual(store.listRequests("alice").incoming.map((r) => r.id), ["good1"]);
    await rejectsCode(() => store.rejectRequest("alice", "bad2"), "REQUEST_NOT_FOUND", 404);

    // 无效分组时间跳过，正常分组仍列出；非法 privacy policy 回退默认值
    db.run(
      `INSERT INTO friend_groups (id, user_id, name, created_at, updated_at, sort_order)
       VALUES ('badgroup', 'alice', 'Bad', 'nope', 'nope', 0)`,
    );
    db.run(
      `INSERT INTO social_privacy (user_id, searchable_by_handle, request_policy, show_online, updated_at)
       VALUES ('alice', 1, 'bogus', 0, 'nope')`,
    );
    assert.deepEqual(store.listGroups("alice"), []);
    assert.deepEqual(store.privacyOf("alice"), {
      searchableByHandle: true,
      requestPolicy: "everyone",
      showOnline: false,
    });

    // 无效邀请（max_uses=0 / 坏时间）跳过；非法 accepted_by_json 不崩溃
    db.run(
      `INSERT INTO friend_invites (id, owner_user_id, token_hash, created_at, expires_at, max_uses, used_count, accepted_by_json, revoked_at)
       VALUES ('badinv1', 'bob', 'h1', 'nope', 'nope', 1, 0, NULL, NULL)`,
    );
    db.run(
      `INSERT INTO friend_invites (id, owner_user_id, token_hash, created_at, expires_at, max_uses, used_count, accepted_by_json, revoked_at)
       VALUES ('badinv2', 'bob', 'h2', ?, ?, 0, 0, NULL, NULL)`,
      new Date().toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
    );
    db.run(
      `INSERT INTO friend_invites (id, owner_user_id, token_hash, created_at, expires_at, max_uses, used_count, accepted_by_json, revoked_at)
       VALUES ('goodinv', 'bob', 'h3', ?, ?, 2, 1, '{not json', NULL)`,
      new Date().toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
    );
    const invites = store.listFriendInvites("bob");
    assert.deepEqual(invites.map((i) => [i.id, i.status, i.usedCount]), [["goodinv", "pending", 1]]);
  } finally {
    db.close();
  }
});

test("sqlite social: malformed accepted_by_json invite can still be accepted", async () => {
  const { db, store } = makeSqlite();
  try {
    store.privacyOf("alice");
    db.run(
      `INSERT INTO friend_invites (id, owner_user_id, token_hash, created_at, expires_at, max_uses, used_count, accepted_by_json, revoked_at)
       VALUES ('goodinv', 'bob', ?, ?, ?, 2, 1, '{not json', NULL)`,
      createHash("sha256").update("tok-good").digest("hex"),
      new Date().toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
    );
    const friend = await store.acceptFriendInvite("alice", "tok-good");
    assert.equal(friend.user.id, "bob");
    const updated = store.listFriendInvites("bob").find((i) => i.id === "goodinv")!;
    assert.equal(updated.usedCount, 2);
    assert.equal(updated.status, "used");
  } finally {
    db.close();
  }
});

test("sqlite social: SocialStore wrapper delegates to SQLite and preserves JSON default", async () => {
  const dir = tempDir("hl-social-wrapper-");
  const db = new SqliteDatabase(":memory:");
  try {
    new MigrationRunner(db, gatewaySocialMigrations).migrate();
    seedUsers(db);
    const accounts = makeAccounts();

    const viaOptions4 = new SocialStore(dir, accounts, undefined, { database: db });
    await viaOptions4.load();
    const invite = await viaOptions4.createFriendInvite("bob", { maxUses: 2 });
    const accepted = await viaOptions4.acceptFriendInvite("alice", invite.token);
    assert.equal(accepted.user.id, "bob");
    assert.equal(viaOptions4.areFriends("alice", "bob"), true);

    const viaOptions3 = new SocialStore(dir, accounts, { database: db, logger: () => {} });
    await viaOptions3.load();
    assert.equal(viaOptions3.listFriends("alice")[0]?.user.id, "bob");

    const viaDirect = new SocialStore(dir, accounts, db);
    await viaDirect.load();
    assert.equal(viaDirect.listFriends("bob")[0]?.user.id, "alice");

    // 未提供 database 时保持 JSON 文件存储
    const jsonDir = path.join(dir, "json");
    const jsonStore = new SocialStore(jsonDir, accounts);
    await jsonStore.load();
    await jsonStore.updatePrivacy("alice", { searchableByHandle: false });
    await jsonStore.flush();
    assert.equal(existsSync(path.join(jsonDir, "gateway-social.json")), true);
    assert.equal(existsSync(path.join(dir, "gateway-social.json")), false);
    assert.equal(existsSync(path.join(jsonDir, "gateway.sqlite")), false);

    // 4th 参数作为 logger 仍兼容
    const logged: unknown[] = [];
    const viaLogger = new SocialStore(dir, accounts, undefined, (event: unknown) => {
      logged.push(event);
    });
    await viaLogger.load();
    await viaLogger.updatePrivacy("carol", { showOnline: false });
    await viaLogger.flush();
    assert.equal(viaLogger.privacyOf("carol").showOnline, false);
  } finally {
    db.close();
    removeDir(dir);
  }
});
