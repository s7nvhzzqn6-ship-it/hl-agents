import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { HttpError, type GatewayEvent, type GatewayHostEvent, type SharedMyBotOption, type User } from "@hl/contracts";
import { SharedRoomStore, type SharedRoomDeps } from "../../packages/gateway/src/rooms.ts";
import {
  gatewayRoomsMigrations,
  importLegacyRoomsJsonIfNeeded,
  MigrationRunner,
  roomsRuntimeMigration,
  SqliteDatabase,
  SqliteRoomsStore,
} from "../../packages/gateway/src/storage/index.ts";

const TEST_USERS: Record<string, User> = {
  alice: { id: "alice", name: "Alice", role: "member" },
  bob: { id: "bob", name: "Bob", role: "member" },
  carol: { id: "carol", name: "Carol", role: "member" },
  dave: { id: "dave", name: "Dave", role: "member" },
};

interface BotOption extends SharedMyBotOption {
  homeHostId: string;
}

function makeEnv(options: { friends?: string[]; blocked?: string[] } = {}) {
  const friends = new Set<string>(
    options.friends ??
      ["alice|bob", "alice|carol", "bob|carol", "alice|dave"].map((pair) => {
        const [a, b] = pair.split("|");
        return a! < b! ? `${a}|${b}` : `${b}|${a}`;
      }),
  );
  const blocked = new Set<string>(options.blocked ?? []);
  const onlineUsers = new Set<string>(["alice", "bob", "carol", "dave"]);
  const onlineHosts = new Set<string>(["host-a", "host-b", "host-c", "host-d"]);
  const homes: Record<string, string> = {
    alice: "host-a",
    bob: "host-b",
    carol: "host-c",
    dave: "host-d",
  };
  const botsByOwner = new Map<string, BotOption[]>([
    [
      "alice",
      [{ botId: "a-bot", name: "AliceBot", purpose: "项目管理", online: true, alreadyInRoom: false, homeHostId: "host-a" }],
    ],
    [
      "bob",
      [{ botId: "b-bot", name: "BobBot", purpose: "写代码", online: true, alreadyInRoom: false, homeHostId: "host-b" }],
    ],
    [
      "carol",
      [{ botId: "c-bot", name: "CarolBot", online: true, alreadyInRoom: false, homeHostId: "host-c" }],
    ],
  ]);
  const published: Array<{ userId: string; event: GatewayEvent }> = [];
  const hostPublished: Array<{ hostId: string; event: GatewayHostEvent }> = [];
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const accounts = {
    requireUserById(id: string): User {
      const user = TEST_USERS[id];
      if (!user) throw new HttpError(404, "USER_NOT_FOUND", "用户不存在");
      return user;
    },
  };
  const social = {
    areFriends(a: string, b: string): boolean {
      return friends.has(pairKey(a, b));
    },
    isBlockedBetween(a: string, b: string): boolean {
      return blocked.has(`${a}|${b}`) || blocked.has(`${b}|${a}`);
    },
  };
  const hosts = {
    homeHostId(userId: string): string | undefined {
      return homes[userId];
    },
    verifyHostSecret(hostId: string, secret: string): { id: string; ownerUserId: string } {
      const owner = Object.entries(homes).find(([, host]) => host === hostId)?.[0] ?? "alice";
      if (!secret) throw new HttpError(401, "INVALID_HOST_SECRET", "invalid");
      return { id: hostId, ownerUserId: owner };
    },
  };
  const events = {
    publish(userId: string, event: GatewayEvent): void {
      published.push({ userId, event });
    },
    publishMany(userIds: Iterable<string>, event: GatewayEvent): void {
      for (const userId of userIds) published.push({ userId, event });
    },
  };
  const hostEvents = {
    publish(hostId: string, event: GatewayHostEvent): void {
      hostPublished.push({ hostId, event });
    },
  };
  const deps: SharedRoomDeps = {
    dataDir: "",
    accounts,
    social,
    hosts,
    events,
    hostEvents,
    isUserOnline: (userId) => onlineUsers.has(userId),
    isHostOnline: (hostId) => onlineHosts.has(hostId),
    myBots: (userId) => botsByOwner.get(userId) ?? [],
  };
  return {
    deps,
    published,
    hostPublished,
    onlineUsers,
    onlineHosts,
    botsByOwner,
    friends,
    blocked,
    addFriend(a: string, b: string) {
      friends.add(pairKey(a, b));
    },
    block(a: string, b: string) {
      blocked.add(`${a}|${b}`);
    },
    setBotOnline(owner: string, botId: string, online: boolean) {
      const bot = (botsByOwner.get(owner) ?? []).find((entry) => entry.botId === botId);
      if (bot) bot.online = online;
    },
    setHostOnline(hostId: string, online: boolean) {
      if (online) onlineHosts.add(hostId);
      else onlineHosts.delete(hostId);
    },
  };
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function makeSqlite(file = ":memory:") {
  const env = makeEnv();
  const db = new SqliteDatabase(file);
  const store = new SqliteRoomsStore(db, { ...env.deps, dataDir: "" });
  return { db, store, env };
}

function seedJsonUsers(db: SqliteDatabase): void {
  for (const id of Object.keys(TEST_USERS)) {
    db.run(
      "INSERT OR IGNORE INTO users (id, username, role, password_hash, salt, created_at, updated_at, failed_attempts, locked_until) VALUES (?, ?, 'member', 'hash', 'salt', ?, ?, 0, NULL)",
      id,
      id,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
  }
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

test("sqlite rooms: migration 6 applies after 1-5 and creates shared room tables/indexes", () => {
  assert.equal(roomsRuntimeMigration.version, 6);
  const db = new SqliteDatabase(":memory:");
  try {
    const applied = new MigrationRunner(db, gatewayRoomsMigrations).migrate();
    assert.deepEqual(applied, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(new MigrationRunner(db, gatewayRoomsMigrations).migrate(), []);
    const tables = db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .map((row) => row.name);
    for (const table of [
      "rooms",
      "room_members",
      "room_invites",
      "room_messages",
      "room_turns",
      "room_reads",
      "room_approvals",
    ]) {
      assert.ok(tables.includes(table), `missing table ${table}`);
    }
    const turnColumns = db.all<{ name: string }>("PRAGMA table_info(room_turns)").map((row) => row.name);
    assert.ok(turnColumns.includes("pending_dispatch"));
    assert.ok(turnColumns.includes("reply_seq"));
    assert.ok(turnColumns.includes("handoff_stopped"));
    const seqIndex = db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_room_messages_room_seq'",
    );
    assert.ok(seqIndex);
  } finally {
    db.close();
  }
});

test("sqlite rooms: room, member, invite accept lifecycle persists across reopen", async () => {
  const dir = tempDir("hl-rooms-sqlite-lifecycle-");
  const dbPath = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | null = new SqliteDatabase(dbPath);
  try {
    const env = makeEnv();
    const store = new SqliteRoomsStore(db, { ...env.deps, dataDir: dir });
    const created = store.createRoom("alice", { name: "  发布  小组 ", botIds: ["a-bot"], replyMode: "mentions" });
    assert.match(created.id, /^sroom-/);
    assert.equal(created.name, "发布 小组");
    assert.equal(created.members.filter((m) => m.kind === "user").length, 1);
    assert.equal(created.members.filter((m) => m.kind === "bot").length, 1);
    assert.equal(store.listSummaries("alice").length, 1);
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM rooms")?.count, 1);
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM room_members")?.count, 2);

    const invites = store.inviteUsers("alice", created.id, ["bob"], true, "来协作");
    assert.equal(invites.length, 1);
    assert.equal(invites[0]?.askBot, true);
    assert.equal(env.published.some((entry) => entry.userId === "bob" && entry.event.type === "room.invite"), true);
    const bobInvites = store.listInvites("bob");
    assert.equal(bobInvites.incoming.length, 1);
    const inviteId = bobInvites.incoming[0]!.id;

    // 被邀请人之外不能接受
    await expectCode(() => store.acceptInvite("alice", inviteId), "FORBIDDEN", 403);
    const accepted = store.acceptInvite("bob", inviteId);
    assert.ok(!Array.isArray(accepted) && "room" in accepted && accepted.botRequest.kind === "bot_request");
    const timeline = store.timeline("bob", created.id);
    assert.equal(timeline.room.members.filter((m) => m.kind === "user").length, 2);
    assert.equal(timeline.room.myJoinedSeq, 1);
    assert.equal(timeline.room.lastReadSeq, 1);
    assert.equal(timeline.items.some((item) => item.kind === "notice"), true);
    assert.equal(store.listInvites("bob").incoming.length, 1); // bot_request

    // 数据库中的邀请状态与时间线
    const inviteRow = db.get<{ status: string; ask_bot: number }>(
      "SELECT status, ask_bot FROM room_invites WHERE id = ?",
      inviteId,
    );
    assert.deepEqual({ ...inviteRow }, { status: "accepted", ask_bot: 1 });
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM room_messages")?.count, 1);

    db.close();
    db = new SqliteDatabase(dbPath);
    const env2 = makeEnv();
    const reopened = new SqliteRoomsStore(db, { ...env2.deps, dataDir: dir });
    const reopenedView = reopened.viewRoom("bob", created.id);
    assert.equal(reopenedView.name, "发布 小组");
    assert.equal(reopenedView.members.length, 3);
    assert.equal(reopenedView.ownerUserId, "alice");
    assert.equal(reopenedView.lastSeq, 1);
    assert.equal(reopenedView.lastReadSeq, 1);
    assert.equal(reopenedView.revision, 3);
    const persistedTimeline = reopened.timeline("bob", created.id);
    assert.equal(persistedTimeline.items.length, 1);
    assert.equal(persistedTimeline.items[0]?.kind, "notice");
    assert.equal(reopened.listInvites("bob").incoming.length, 1);
    assert.equal(reopened.listSummaries("bob").length, 1);
    await reopened.load();
    assert.equal(reopened.viewRoom("alice", created.id).lastSeq, 1);
    await reopened.flush();
  } finally {
    db?.close();
    removeDir(dir);
  }
});

test("sqlite rooms: invite boundaries, decline/revoke, bot request and owner transfer", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const room = store.createRoom("alice", { name: "Invite Room" });
    env.block("alice", "carol");
    await expectCode(() => store.inviteUsers("alice", room.id, ["carol"]), "BLOCKED", 403);
    env.blocked.delete("alice|carol");
    env.friends.delete("alice|dave");
    await expectCode(() => store.inviteUsers("alice", room.id, ["dave"]), "NOT_FRIENDS", 403);
    await expectCode(() => store.inviteUsers("bob", room.id, ["carol"]), "NOT_ROOM_MEMBER", 403);

    const [bobInvite] = store.inviteUsers("alice", room.id, ["bob"], false, "hello");
    // 重复邀请复用 pending
    const [dup] = store.inviteUsers("alice", room.id, ["bob"]);
    assert.equal(dup?.id, bobInvite?.id);
    store.declineInvite("bob", bobInvite!.id);
    assert.equal(store.listInvites("bob").incoming.length, 0);
    await expectCode(() => store.acceptInvite("bob", bobInvite!.id), "INVITE_NOT_FOUND", 404);

    const [carolInvite] = store.inviteUsers("alice", room.id, ["carol"]);
    store.revokeInvite("alice", carolInvite!.id);
    await expectCode(() => store.revokeInvite("bob", carolInvite!.id), "FORBIDDEN", 403);
    await expectCode(() => store.acceptInvite("carol", carolInvite!.id), "INVITE_NOT_FOUND", 404);

    // 接受后成为成员，再请求转交群主
    const [again] = store.inviteUsers("alice", room.id, ["bob"]);
    store.acceptInvite("bob", again!.id);
    const botRequest = store.requestBotInvite("bob", room.id, "bob", "带上 Bot");
    assert.equal(botRequest.kind, "bot_request");
    await expectCode(() => store.requestBotInvite("bob", room.id, "carol"), "INVALID_INPUT", 422);
    const transfer = store.requestTransfer("alice", room.id, "bob");
    assert.equal(transfer.kind, "owner_transfer");
    await expectCode(() => store.acceptInvite("alice", transfer.id), "FORBIDDEN", 403);
    const transferred = store.acceptInvite("bob", transfer.id);
    assert.ok(!Array.isArray(transferred) && "ownerUserId" in transferred && transferred.ownerUserId === "bob");
    const view = store.viewRoom("bob", room.id);
    assert.equal(view.myRole, "owner");
    const aliceMember = view.members.find((m) => m.kind === "user" && m.userId === "alice");
    assert.equal(aliceMember?.kind === "user" ? aliceMember.role : undefined, "member");
    assert.equal(store.viewRoom("alice", room.id).myRole, "member");
    const notice = db.get<{ text: string }>(
      "SELECT text FROM room_messages WHERE room_id = ? AND kind = 'notice' ORDER BY seq DESC LIMIT 1",
      room.id,
    );
    assert.match(notice?.text ?? "", /把群主转交给了/);
    await expectCode(() => store.requestTransfer("alice", room.id, "bob"), "NOT_ROOM_OWNER", 403);
    // 过期邀请在 listInvites 时标为 expired（保留原记录）
    db.run("UPDATE room_invites SET status = 'pending', expires_at = ? WHERE id = ?", Date.now() - 1000, botRequest.id);
    const storeReloaded = new SqliteRoomsStore(db, { ...makeEnv().deps, dataDir: "" });
    assert.equal(storeReloaded.listInvites("bob").incoming.some((item) => item.id === botRequest.id), false);
  } finally {
    db.close();
  }
});

test("sqlite rooms: bot management and settings persist with notices and validation", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const room = store.createRoom("alice", { name: "Bot Room" });
    assert.equal(store.myBots("alice", room.id)[0]?.alreadyInRoom, false);
    env.setBotOnline("alice", "a-bot", false);
    await expectCode(() => store.inviteOwnBot("alice", room.id, "a-bot"), "BOT_OFFLINE", 409);
    env.setBotOnline("alice", "a-bot", true);
    await expectCode(() => store.inviteOwnBot("alice", room.id, "b-bot"), "BOT_NOT_OWNED", 403);

    const withBot = store.inviteOwnBot("alice", room.id, "a-bot", {
      nickname: "A 助手",
      respondTo: "room_rules",
      allowBotHandoff: true,
      capabilityProfile: "full",
    });
    const bot = withBot.members.find((m) => m.kind === "bot");
    assert.ok(bot && bot.kind === "bot");
    assert.equal(bot.nickname, "A 助手");
    assert.equal(bot.respondTo, "room_rules");
    assert.equal(bot.allowBotHandoff, true);
    assert.equal(bot.capabilityProfile, "full");
    assert.equal(store.myBots("alice", room.id)[0]?.alreadyInRoom, true);
    await expectCode(() => store.inviteOwnBot("alice", room.id, "a-bot"), "BOT_ALREADY_IN_ROOM", 409);

    const changed = store.updateBotSettings("alice", room.id, bot.id, {
      nickname: "新名字",
      respondTo: "mention_only",
    });
    const updatedBot = changed.members.find((m) => m.id === bot.id);
    assert.ok(updatedBot && updatedBot.kind === "bot");
    assert.equal(updatedBot.nickname, "新名字");
    assert.equal(updatedBot.respondTo, "mention_only");
    assert.equal(updatedBot.allowBotHandoff, false);
    assert.equal(changed.replyMode.kind, "mentions");
    await expectCode(
      () => store.updateBotSettings("bob", room.id, bot.id, { nickname: "x" }),
      "NOT_ROOM_MEMBER",
      403,
    );

    // 改成仅 @ 后仍可改回按规则，notice 与数据库同步
    store.updateBotSettings("alice", room.id, bot.id, { respondTo: "room_rules", allowBotHandoff: true });
    const row = db.get<{ nickname: string; respond_to: string; allow_bot_handoff: number; capability_profile: string; state: string }>(
      "SELECT nickname, respond_to, allow_bot_handoff, capability_profile, state FROM room_members WHERE id = ?",
      bot.id,
    );
    assert.deepEqual({ ...row }, {
      nickname: "新名字",
      respond_to: "room_rules",
      allow_bot_handoff: 1,
      capability_profile: "full",
      state: "active",
    });
    const reloaded = new SqliteRoomsStore(db, { ...makeEnv().deps, dataDir: "" });
    const reloadedBot = reloaded.viewRoom("alice", room.id).members.find((m) => m.id === bot.id);
    assert.ok(reloadedBot && reloadedBot.kind === "bot");
    assert.equal(reloadedBot.nickname, "新名字");
    assert.equal(reloadedBot.allowBotHandoff, true);
    store.removeBot("alice", room.id, bot.id);
    const removedRow = db.get<{ state: string }>("SELECT state FROM room_members WHERE id = ?", bot.id);
    assert.equal(removedRow?.state, "removed");
  } finally {
    db.close();
  }
});

test("sqlite rooms: posts seq, idempotency, member visibility, pagination and read cursor", async () => {
  const { db, store } = makeSqlite();
  try {
    const room = store.createRoom("alice", { name: "Timeline" });
    const first = store.postMessage("alice", room.id, { clientPostId: "cp-1", text: "@Alice before join" });
    assert.equal(first.post.seq, 1);
    assert.equal(first.reused, undefined);
    const reused = store.postMessage("alice", room.id, { clientPostId: "cp-1", text: "@Alice different text ignored" });
    assert.equal(reused.reused, true);
    assert.equal(reused.post.id, first.post.id);
    assert.equal(reused.post.text, "@Alice before join");
    await expectCode(() => store.postMessage("bob", room.id, { text: "x" }), "NOT_ROOM_MEMBER", 403);
    await expectCode(() => store.postMessage("alice", room.id, { text: "  " }), "INVALID_INPUT", 422);

    const invite = store.inviteUsers("alice", room.id, ["bob"])[0]!;
    store.acceptInvite("bob", invite.id); // seq 2 notice
    const secret = store.postMessage("alice", room.id, { clientPostId: "cp-2", text: "@Alice after join" });
    assert.equal(secret.post.seq, 3);
    store.postMessage("bob", room.id, { clientPostId: "cp-3", text: "@Alice bob reply" }); // seq 4

    const bobTimeline = store.timeline("bob", room.id);
    assert.equal(bobTimeline.items.length, 3);
    assert.deepEqual(bobTimeline.items.map((item) => item.kind), ["notice", "post", "post"]);
    assert.equal(bobTimeline.room.lastSeq, 4);
    assert.equal(bobTimeline.oldestSeq, 2);

    const page1 = store.timeline("alice", room.id, undefined, 2);
    assert.equal(page1.items.length, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.items[0]?.kind, "post");
    const page2 = store.timeline("alice", room.id, page1.oldestSeq, 2);
    assert.equal(page2.items.length, 2);
    assert.deepEqual(page2.items.map((item) => item.kind), ["post", "notice"]);
    assert.equal(page2.hasMore, false);
    assert.equal(store.timeline("alice", room.id, undefined, 0).items.length, 1);

    const aliceSummaryBefore = store.listSummaries("bob")[0]!;
    assert.ok(aliceSummaryBefore.unreadCount >= 1);
    assert.ok(aliceSummaryBefore.lastMessage?.text);
    store.read("bob", room.id, 4);
    assert.equal(store.viewRoom("bob", room.id).lastReadSeq, 4);
    store.read("bob", room.id, 3);
    assert.equal(store.viewRoom("bob", room.id).lastReadSeq, 4);
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM room_messages")?.count, 4);
    const readRow = db.get<{ last_read_seq: number }>(
      "SELECT last_read_seq FROM room_reads WHERE room_id = ? AND user_id = ?",
      room.id,
      "bob",
    );
    assert.equal(readRow?.last_read_seq, 4);

    const reloaded = new SqliteRoomsStore(db, { ...makeEnv().deps, dataDir: "" });
    const reloadedTimeline = reloaded.timeline("alice", room.id, undefined, 10);
    assert.equal(reloadedTimeline.room.lastSeq, 4);
    assert.equal(reloadedTimeline.items.length, 4);
    assert.equal(reloadedTimeline.items[1]?.kind, "notice");
    assert.equal(reloadedTimeline.items[2]?.kind, "post");
    assert.equal(reloaded.viewRoom("bob", room.id).lastReadSeq, 4);
  } finally {
    db.close();
  }
});

test("sqlite rooms: turn dispatch, host reports, retry, stop and offline skip persist", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const room = store.createRoom("alice", {
      name: "Turns",
      botIds: ["a-bot"],
      replyMode: "bot",
      defaultBotId: "a-bot",
    });
    const posted = store.postMessage("alice", room.id, { text: "run task" });
    const turn = posted.post.turns[0]!;
    assert.equal(turn.status, "queued");
    const requested = env.hostPublished.find((entry) => entry.event.type === "room.turn.requested");
    assert.ok(requested && requested.hostId === "host-a");
    assert.equal((requested.event as any).job.promptText, "run task");
    const queuedRow = db.get<{ status: string; pending_dispatch: number }>(
      "SELECT status, pending_dispatch FROM room_turns WHERE id = ?",
      turn.id,
    );
    assert.deepEqual({ ...queuedRow }, { status: "queued", pending_dispatch: 1 });

    store.reportFromHost("host-a", "alice", {
      roomId: room.id,
      turnId: turn.id,
      botId: turn.botId,
      botMemberId: turn.botMemberId,
      sessionId: "",
      status: "started",
    });
    let view = store.timeline("alice", room.id);
    let postView = view.items.find((item) => item.kind === "post");
    assert.equal(postView?.kind === "post" ? postView.post.turns[0]?.status : undefined, "running");
    assert.equal(db.get<{ status: string }>("SELECT status FROM room_turns WHERE id = ?", turn.id)?.status, "running");

    store.reportFromHost("host-a", "alice", {
      roomId: room.id,
      turnId: turn.id,
      botId: turn.botId,
      botMemberId: turn.botMemberId,
      sessionId: "",
      status: "completed",
      text: "  finished  ",
    });
    view = store.timeline("alice", room.id);
    postView = view.items.find((item) => item.kind === "post");
    const doneTurn = postView?.kind === "post" ? postView.post.turns[0] : undefined;
    assert.equal(doneTurn?.status, "done");
    assert.equal(doneTurn?.text, "finished");
    const doneRow = db.get<{ status: string; text: string; reply_seq: number; pending_dispatch: number }>(
      "SELECT status, text, reply_seq, pending_dispatch FROM room_turns WHERE id = ?",
      turn.id,
    );
    assert.equal(doneRow?.status, "done");
    assert.equal(doneRow?.text, "finished");
    assert.equal(doneRow?.pending_dispatch, 0);
    assert.ok((doneRow?.reply_seq ?? 0) > 1);
    assert.equal(store.listSummaries("alice")[0]?.lastMessage?.text, "finished");

    // stop then retry
    const second = store.postMessage("alice", room.id, { text: "second" });
    const turn2 = second.post.turns[0]!;
    const stopView = store.stopTurn("alice", room.id, turn2.id);
    assert.equal(stopView.id, room.id);
    assert.ok(env.hostPublished.some((entry) => entry.event.type === "room.turn.stop"));
    const stoppedPost = store.timeline("alice", room.id).items.find((item) => item.kind === "post" && item.post.seq === second.post.seq);
    assert.equal(stoppedPost?.kind === "post" ? stoppedPost.post.turns[0]?.status : undefined, "stopped");
    await expectCode(() => store.retryTurn("alice", room.id, "missing-turn"), "TURN_NOT_FOUND", 404);

    const requestCountBefore = env.hostPublished.filter((entry) => entry.event.type === "room.turn.requested").length;
    store.retryTurn("alice", room.id, turn2.id);
    const requestsAfter = env.hostPublished.filter((entry) => entry.event.type === "room.turn.requested");
    assert.equal(requestsAfter.length, requestCountBefore + 1);
    const retriedJob = (requestsAfter.at(-1)!.event as any).job;
    assert.equal(retriedJob.attempt, 2);
    const retriedTurnId = retriedJob.turnId as string;
    store.reportFromHost("host-a", "alice", {
      roomId: room.id,
      turnId: retriedTurnId,
      botId: turn2.botId,
      botMemberId: turn2.botMemberId,
      sessionId: "",
      status: "failed",
      errorMessage: "boom",
    });
    const failedRow = db.get<{ status: string; error_message: string; ended_at: number }>(
      "SELECT status, error_message, ended_at FROM room_turns WHERE id = ?",
      retriedTurnId,
    );
    assert.equal(failedRow?.status, "failed");
    assert.equal(failedRow?.error_message, "boom");
    assert.ok((failedRow?.ended_at ?? 0) > 0);
    // 错误详情只给 Bot 主人
    const invite = store.inviteUsers("alice", room.id, ["bob"])[0]!;
    store.acceptInvite("bob", invite.id);
    const bobPost = store.timeline("bob", room.id).items.find((item) => item.kind === "post" && item.post.seq === second.post.seq);
    if (bobPost?.kind === "post") {
      const bobTurn = bobPost.post.turns.find((entry) => entry.id === retriedTurnId);
      assert.equal(bobTurn?.status, "failed");
      assert.equal(bobTurn?.errorMessage, undefined);
      assert.equal(bobTurn?.canRetry, undefined);
    }
    const alicePost = store.timeline("alice", room.id).items.find((item) => item.kind === "post" && item.post.seq === second.post.seq);
    if (alicePost?.kind === "post") {
      const aliceTurn = alicePost.post.turns.find((entry) => entry.id === retriedTurnId);
      assert.equal(aliceTurn?.errorMessage, "boom");
      assert.equal(aliceTurn?.canRetry, true);
    }
    await expectCode(() => store.retryTurn("bob", room.id, retriedTurnId), "NOT_BOT_OWNER", 403);

    // offline host => skipped/offline, no dispatch
    env.setHostOnline("host-a", false);
    const beforeOfflineRequests = env.hostPublished.filter((entry) => entry.event.type === "room.turn.requested").length;
    const offline = store.postMessage("alice", room.id, { text: "offline" });
    assert.equal(offline.post.turns[0]?.status, "skipped");
    assert.equal(env.hostPublished.filter((entry) => entry.event.type === "room.turn.requested").length, beforeOfflineRequests);
    const offlineRow = db.get<{ status: string; skip_reason: string; pending_dispatch: number }>(
      "SELECT status, skip_reason, pending_dispatch FROM room_turns WHERE id = ?",
      offline.post.turns[0]!.id,
    );
    assert.deepEqual({ ...offlineRow }, { status: "skipped", skip_reason: "offline", pending_dispatch: 0 });

    const reloaded = new SqliteRoomsStore(db, { ...makeEnv().deps, dataDir: "" });
    const reloadedTurns = reloaded.timeline("alice", room.id).items.flatMap((item) =>
      item.kind === "post" ? item.post.turns : [],
    );
    assert.equal(reloadedTurns.some((entry) => entry.id === turn.id && entry.status === "done"), true);
    assert.equal(reloadedTurns.some((entry) => entry.id === retriedTurnId && entry.status === "failed"), true);
  } finally {
    db.close();
  }
});

test("sqlite rooms: approval lifecycle persists metadata and enforces owner isolation", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const room = store.createRoom("alice", {
      name: "Approval",
      botIds: ["a-bot"],
      replyMode: "bot",
      defaultBotId: "a-bot",
    });
    const posted = store.postMessage("alice", room.id, { text: "use tools" });
    const turn = posted.post.turns[0]!;
    const approvalPromise = store.createApprovalFromHost("host-a", "alice", {
      roomId: room.id,
      turnId: turn.id,
      botId: turn.botId,
      tool: "bash",
      risk: "high",
      input: "{\"cmd\":\"ls\"}",
    });
    const pending = store.pendingApprovalViews("alice");
    assert.equal(pending.length, 1);
    const approval = pending[0]!;
    assert.equal(approval.tool, "bash");
    assert.equal(approval.risk, "high");
    const timeline = store.timeline("alice", room.id);
    assert.equal(timeline.pendingApprovalForMe, true);
    assert.equal(timeline.approvalsForMe?.length, 1);
    const item = timeline.items.find((entry) => entry.kind === "post");
    assert.equal(item?.kind === "post" ? item.post.turns[0]?.status : undefined, "waiting_approval");
    const approvalRow = db.get<{ status: string; tool: string; owner_user_id: string }>(
      "SELECT status, tool, owner_user_id FROM room_approvals WHERE id = ?",
      approval.id,
    );
    assert.deepEqual({ ...approvalRow }, { status: "pending", tool: "bash", owner_user_id: "alice" });
    await expectCode(() => store.resolveApproval("alice", "missing-approval", true), "APPROVAL_NOT_FOUND", 404);
    await expectCode(() => store.resolveApproval("bob", approval.id, true), "NOT_BOT_OWNER", 403);
    const invite = store.inviteUsers("alice", room.id, ["bob"])[0]!;
    store.acceptInvite("bob", invite.id);
    await expectCode(() => store.resolveApproval("bob", approval.id, true), "NOT_BOT_OWNER", 403);
    await expectCode(
      () =>
        store.createApprovalFromHost("host-b", "bob", {
          roomId: room.id,
          turnId: turn.id,
          botId: turn.botId,
          tool: "bash",
          risk: "high",
          input: "{}",
        }),
      "FORBIDDEN",
      403,
    );
    store.resolveApproval("alice", approval.id, true);
    assert.equal(await approvalPromise, true);
    assert.equal(store.pendingApprovalViews("alice").length, 0);
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM room_approvals")?.count, 0);
    const runningRow = db.get<{ status: string }>("SELECT status FROM room_turns WHERE id = ?", turn.id);
    assert.equal(runningRow?.status, "running");
    assert.ok(env.hostPublished.some((entry) => entry.event.type === "room.turn.requested"));
  } finally {
    db.close();
  }
});

test("sqlite rooms: redispatchPending recovers queued turns after restart without resending completed", () => {
  const dir = tempDir("hl-rooms-redispatch-");
  const dbPath = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | null = new SqliteDatabase(dbPath);
  try {
    const env = makeEnv();
    const store = new SqliteRoomsStore(db, { ...env.deps, dataDir: dir });
    const room = store.createRoom("alice", {
      name: "Recovery",
      botIds: ["a-bot"],
      replyMode: "bot",
      defaultBotId: "a-bot",
    });
    const p1 = store.postMessage("alice", room.id, { text: "queued" });
    const queuedTurn = p1.post.turns[0]!;
    const p2 = store.postMessage("alice", room.id, { text: "done" });
    const doneTurn = p2.post.turns[0]!;
    store.reportFromHost("host-a", "alice", {
      roomId: room.id,
      turnId: doneTurn.id,
      botId: doneTurn.botId,
      botMemberId: doneTurn.botMemberId,
      sessionId: "",
      status: "completed",
      text: "ok",
    });
    db.close();
    db = new SqliteDatabase(dbPath);
    const env2 = makeEnv();
    const reopened = new SqliteRoomsStore(db, { ...env2.deps, dataDir: dir });
    reopened.redispatchPending();
    const jobs = env2.hostPublished
      .filter((entry) => entry.event.type === "room.turn.requested")
      .map((entry) => (entry.event as any).job);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].turnId, queuedTurn.id);
    assert.equal(jobs[0].roomId, room.id);
    // 已完成的回合保持 done 且未重新投递
    const doneRow = db.get<{ status: string; pending_dispatch: number }>(
      "SELECT status, pending_dispatch FROM room_turns WHERE id = ?",
      doneTurn.id,
    );
    assert.deepEqual({ ...doneRow }, { status: "done", pending_dispatch: 0 });
    const queuedRow = db.get<{ status: string; pending_dispatch: number }>(
      "SELECT status, pending_dispatch FROM room_turns WHERE id = ?",
      queuedTurn.id,
    );
    assert.deepEqual({ ...queuedRow }, { status: "queued", pending_dispatch: 1 });
  } finally {
    db?.close();
    removeDir(dir);
  }
});

test("sqlite rooms: member removal/leave, dissolve cleanup, shutdown resolves pending approvals", async () => {
  const { db, store, env } = makeSqlite();
  try {
    const room = store.createRoom("alice", {
      name: "Cleanup",
      botIds: ["a-bot"],
      replyMode: "bot",
      defaultBotId: "a-bot",
    });
    const invite = store.inviteUsers("alice", room.id, ["bob"])[0]!;
    store.acceptInvite("bob", invite.id);
    const posted = store.postMessage("alice", room.id, { text: "hi" });
    const turnId = posted.post.turns[0]!.id;
    const approvalPromise = store.createApprovalFromHost("host-a", "alice", {
      roomId: room.id,
      turnId,
      botId: posted.post.turns[0]!.botId,
      tool: "bash",
      risk: "low",
      input: "{}",
    });
    assert.equal(store.pendingApprovalViews("alice").length, 1);
    store.shutdown();
    assert.equal(await approvalPromise, false);
    assert.equal(store.pendingApprovalViews("alice").length, 0);
    assert.equal(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM room_approvals")?.count, 0);
    store.stopTurn("alice", room.id, turnId);

    // 移除成员会级联取消其 Bot 的回合并持久化 notice
    const bot2 = store.inviteOwnBot("bob", room.id, "b-bot");
    const bobBot = bot2.members.find((member) => member.kind === "bot" && member.botId === "b-bot");
    assert.ok(bobBot && bobBot.kind === "bot");
    store.removeUser("alice", room.id, "bob");
    assert.equal(store.viewRoom("alice", room.id).members.some((m) => m.kind === "user" && m.userId === "bob"), false);
    const memberRow = db.get<{ state: string }>(
      "SELECT state FROM room_members WHERE id = ?",
      bobBot.id,
    );
    assert.equal(memberRow?.state, "removed");
    await expectCode(() => store.leaveRoom("alice", room.id), "OWNER_CANNOT_LEAVE", 409);

    // 解散房间清理全部子表，但保留孤儿邀请记录与 JSON 语义一致
    store.dissolveRoom("alice", room.id);
    for (const table of ["rooms", "room_members", "room_messages", "room_turns", "room_reads", "room_approvals"]) {
      assert.equal(
        db.get<{ count: number }>("SELECT COUNT(*) AS count FROM " + table)?.count,
        0,
        table,
      );
    }
    assert.equal(store.listSummaries("alice").length, 0);
    await expectCode(() => store.viewRoom("alice", room.id), "ROOM_NOT_FOUND", 404);
    assert.ok(env.hostPublished.some((entry) => entry.event.type === "room.turn.stop"));
  } finally {
    db.close();
  }
});

test("sqlite rooms: legacy JSON import roundtrip preserves ids, seq, statuses and timestamps", async () => {
  const dir = tempDir("hl-rooms-import-");
  const db = new SqliteDatabase(":memory:");
  try {
    const env = makeEnv();
    env.deps.dataDir = dir;
    const jsonStore = new SharedRoomStore(env.deps);
    await jsonStore.load();
    const created = jsonStore.createRoom("alice", {
      name: "Legacy Room",
      botIds: ["a-bot"],
      replyMode: "bot",
      defaultBotId: "a-bot",
    });
    const posted = jsonStore.postMessage("alice", created.id, { clientPostId: "legacy-1", text: "hello legacy" });
    const turn = posted.post.turns[0]!;
    jsonStore.reportFromHost("host-a", "alice", {
      roomId: created.id,
      turnId: turn.id,
      botId: turn.botId,
      botMemberId: turn.botMemberId,
      sessionId: "",
      status: "started",
    });
    jsonStore.reportFromHost("host-a", "alice", {
      roomId: created.id,
      turnId: turn.id,
      botId: turn.botId,
      botMemberId: turn.botMemberId,
      sessionId: "",
      status: "completed",
      text: "legacy reply",
    });
    const invite = jsonStore.inviteUsers("alice", created.id, ["bob"], true, "join us")[0]!;
    jsonStore.acceptInvite("bob", invite.id);
    jsonStore.requestBotInvite("bob", created.id, "alice", "bring a bot");
    jsonStore.requestTransfer("alice", created.id, "bob");
    jsonStore.read("bob", created.id, 1);
    await jsonStore.flush();

    new MigrationRunner(db, gatewayRoomsMigrations).migrate();
    seedJsonUsers(db);
    const result = importLegacyRoomsJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, {
      rooms: 1,
      members: 2,
      bots: 1,
      invites: 4,
      messages: 2,
      turns: 1,
      skipped: 0,
    });
    assert.equal(importLegacyRoomsJsonIfNeeded({ dataDir: dir, db }), null);

    const roomRow = db.get<{ id: string; owner_user_id: string; last_seq: number; revision: number }>(
      "SELECT id, owner_user_id, last_seq, revision FROM rooms WHERE id = ?",
      created.id,
    );
    assert.equal(roomRow?.id, created.id);
    assert.equal(roomRow?.owner_user_id, "alice");
    assert.equal(roomRow?.last_seq, 3);
    assert.ok((roomRow?.revision ?? 0) >= 2);
    const turnRow = db.get<{ id: string; status: string; text: string; reply_seq: number; pending_dispatch: number }>(
      "SELECT id, status, text, reply_seq, pending_dispatch FROM room_turns WHERE id = ?",
      turn.id,
    );
    assert.deepEqual({ ...turnRow }, {
      id: turn.id,
      status: "done",
      text: "legacy reply",
      reply_seq: 2,
      pending_dispatch: 0,
    });
    const seqs = db
      .all<{ seq: number }>("SELECT seq FROM room_messages WHERE room_id = ? ORDER BY seq", created.id)
      .map((row) => row.seq);
    assert.deepEqual(seqs, [1, 3]);

    const sqliteStore = new SqliteRoomsStore(db, { ...makeEnv().deps, dataDir: dir });
    assert.deepEqual(sqliteStore.viewRoom("alice", created.id), jsonStore.viewRoom("alice", created.id));
    assert.deepEqual(sqliteStore.viewRoom("bob", created.id), jsonStore.viewRoom("bob", created.id));
    assert.deepEqual(sqliteStore.listSummaries("alice"), jsonStore.listSummaries("alice"));
    assert.deepEqual(sqliteStore.listSummaries("bob"), jsonStore.listSummaries("bob"));
    assert.deepEqual(sqliteStore.listInvites("bob"), jsonStore.listInvites("bob"));
    const timelineSql = sqliteStore.timeline("alice", created.id);
    const timelineJson = jsonStore.timeline("alice", created.id);
    assert.deepEqual({ ...timelineSql, now: 0 }, { ...timelineJson, now: 0 });

    const continued = sqliteStore.postMessage("alice", created.id, { clientPostId: "after", text: "after import" });
    assert.equal(continued.post.seq, 4);
    assert.equal(db.get<{ last_seq: number }>("SELECT last_seq FROM rooms WHERE id = ?", created.id)?.last_seq, 4);
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("sqlite rooms: legacy import handles missing/corrupt files and skips malformed entries safely", () => {
  const dir = tempDir("hl-rooms-import-bad-");
  const db = new SqliteDatabase(":memory:");
  try {
    new MigrationRunner(db, gatewayRoomsMigrations).migrate();
    seedJsonUsers(db);
    assert.equal(importLegacyRoomsJsonIfNeeded({ dataDir: dir, db }), null);
    writeFileSync(path.join(dir, "gateway-rooms.json"), "{ not valid json", "utf8");
    assert.deepEqual(importLegacyRoomsJsonIfNeeded({ dataDir: dir, db }), {
      rooms: 0,
      members: 0,
      bots: 0,
      invites: 0,
      messages: 0,
      turns: 0,
      skipped: 1,
    });
    writeFileSync(path.join(dir, "gateway-rooms.json"), "[]", "utf8");
    assert.equal(importLegacyRoomsJsonIfNeeded({ dataDir: dir, db })?.skipped, 1);

    writeFileSync(
      path.join(dir, "gateway-rooms.json"),
      JSON.stringify({
        rooms: [
          {
            id: "r-good",
            name: "Good",
            ownerUserId: "alice",
            revision: 2,
            createdAt: 1000,
            updatedAt: 2000,
            lastSeq: 5,
            replyMode: { kind: "bot", botMemberId: "m-bot" },
            autoHandoff: { enabled: false, maxAutoTurns: 5 },
            members: [
              {
                id: "m-user",
                kind: "user",
                userId: "alice",
                nickname: "Alice",
                role: "owner",
                joinedSeq: 0,
                joinedAt: 1000,
                state: "active",
              },
              {
                id: "m-bot",
                kind: "bot",
                botId: "abot",
                botName: "ABot",
                ownerUserId: "alice",
                homeHostId: "host-a",
                nickname: "Ab",
                sessionId: "s1",
                joinedSeq: 0,
                joinedAt: 1000,
                respondTo: "room_rules",
                allowBotHandoff: true,
                capabilityProfile: "full",
                state: "active",
              },
              { id: "m-bad", kind: "user" },
            ],
            posts: [
              {
                id: "p1",
                clientPostId: "c1",
                seq: 1,
                authorUserId: "alice",
                text: "hello",
                createdAt: 1100,
                autoWoken: ["m-bot"],
                autoUsed: 0,
                turns: [
                  {
                    id: "t1",
                    postId: "p1",
                    botMemberId: "m-bot",
                    botId: "abot",
                    ownerUserId: "alice",
                    homeHostId: "host-a",
                    sessionId: "s1",
                    nickname: "Ab",
                    trigger: "default",
                    status: "done",
                    text: "resp",
                    createdAt: 1200,
                    startedAt: 1200,
                    endedAt: 1300,
                    attempt: 1,
                    replySeq: 2,
                  },
                ],
              },
              { id: "p-bad" },
              { id: "p-dup", clientPostId: "c2", seq: 1, authorUserId: "alice", text: "dup", createdAt: 1150 },
            ],
            notices: [
              { id: "n1", seq: 3, text: "notice", createdAt: 1400 },
              { id: "n-bad", text: "missing seq" },
            ],
            reads: { alice: 3 },
          },
          { id: "r-bad", name: "", ownerUserId: "alice" },
          "not a room",
        ],
        invites: [
          {
            id: "inv1",
            kind: "user_invite",
            roomId: "r-good",
            inviterUserId: "alice",
            targetUserId: "bob",
            status: "pending",
            createdAt: 1500,
            expiresAt: 9_999_999_999_999,
          },
          { id: "inv-bad", kind: "weird" },
        ],
      }),
      "utf8",
    );
    const result = importLegacyRoomsJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, {
      rooms: 1,
      members: 1,
      bots: 1,
      invites: 1,
      messages: 2,
      turns: 1,
      skipped: 7,
    });
    const room = db.get<{ name: string; last_seq: number; auto_handoff_enabled: number; auto_handoff_max_turns: number }>(
      "SELECT name, last_seq, auto_handoff_enabled, auto_handoff_max_turns FROM rooms WHERE id = 'r-good'",
    );
    assert.deepEqual({ ...room }, {
      name: "Good",
      last_seq: 5,
      auto_handoff_enabled: 0,
      auto_handoff_max_turns: 5,
    });
    const store = new SqliteRoomsStore(db, { ...makeEnv().deps, dataDir: dir });
    const view = store.viewRoom("alice", "r-good");
    assert.equal(view.members.length, 2);
    assert.equal(view.replyMode.kind, "bot");
    assert.equal(store.listInvites("bob").incoming.length, 1);
    // 再次导入因表非空而跳过
    assert.equal(importLegacyRoomsJsonIfNeeded({ dataDir: dir, db }), null);
  } finally {
    db.close();
    removeDir(dir);
  }
});

test("sqlite rooms: SharedRoomStore wrapper delegates in flexible option positions without JSON file", async () => {
  const dir = tempDir("hl-rooms-wrapper-");
  const dbA = new SqliteDatabase(":memory:");
  const dbB = new SqliteDatabase(":memory:");
  const dbC = new SqliteDatabase(":memory:");
  try {
    const env = makeEnv();
    const viaDeps = new SharedRoomStore({ ...env.deps, dataDir: dir, database: dbA });
    await viaDeps.load();
    const roomA = viaDeps.createRoom("alice", { name: "Via deps" });
    viaDeps.inviteUsers("alice", roomA.id, ["bob"]);
    viaDeps.postMessage("alice", roomA.id, { text: "@Alice stored" });
    assert.equal(dbA.get<{ count: number }>("SELECT COUNT(*) AS count FROM rooms")?.count, 1);
    assert.equal(dbA.get<{ count: number }>("SELECT COUNT(*) AS count FROM room_messages")?.count, 1);
    assert.equal(existsSync(path.join(dir, "gateway-rooms.json")), false);

    const envB = makeEnv();
    const viaOptions = new SharedRoomStore({ ...envB.deps, dataDir: dir }, { database: dbB });
    await viaOptions.load();
    viaOptions.createRoom("alice", { name: "Via options" });
    assert.equal(dbB.get<{ count: number }>("SELECT COUNT(*) AS count FROM rooms")?.count, 1);
    assert.equal(viaOptions.listSummaries("alice")[0]?.name, "Via options");

    const envC = makeEnv();
    const viaDirect = new SharedRoomStore({ ...envC.deps, dataDir: dir }, dbC);
    await viaDirect.load();
    viaDirect.createRoom("alice", { name: "Via direct db" });
    assert.equal(dbC.get<{ count: number }>("SELECT COUNT(*) AS count FROM rooms")?.count, 1);
    assert.equal(viaDirect.listSummaries("alice")[0]?.name, "Via direct db");

    const directSqlite = new SqliteRoomsStore(dbA, { ...makeEnv().deps, dataDir: dir });
    assert.equal(directSqlite.listSummaries("alice")[0]?.name, "Via deps");
    assert.equal(directSqlite.timeline("alice", roomA.id).items.length, 1);

    await viaDeps.flush();
    viaDeps.shutdown();
    viaOptions.shutdown();
    viaDirect.shutdown();
    assert.equal(dbA.isOpen, true);
  } finally {
    dbA.close();
    dbB.close();
    dbC.close();
    removeDir(dir);
  }
});

function normalizeShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeShape);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "now") {
        out[key] = 0;
        continue;
      }
      out[key] = normalizeShape(entry);
    }
    return out;
  }
  if (typeof value === "number") return Math.abs(value) >= 1_000_000_000_000 ? 0 : value;
  if (typeof value === "string") {
    if (/^sroom-/.test(value)) return "sroom-*";
    if (/^rinv-/.test(value)) return "rinv-*";
    if (/^sp-/.test(value)) return "sp-*";
    if (/^st-/.test(value)) return "st-*";
    if (/^rt-/.test(value)) return "rt-*";
    if (/^rn-/.test(value)) return "rn-*";
    if (/^sra-/.test(value)) return "sra-*";
    if (/^u:/.test(value)) return "u:*";
    if (/^b:/.test(value)) return "b:*";
    if (/^srs-/.test(value)) return "srs-*";
  }
  return value;
}

async function captureError(action: () => unknown): Promise<{ status: number; code: string } | null> {
  try {
    await action();
    return null;
  } catch (error) {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    return { status: error.status, code: error.code };
  }
}

test("sqlite rooms: JSON and SQLite stores expose equivalent semantics for shared flows", async () => {
  const jsonDir = tempDir("hl-rooms-compare-json-");
  const sqlDir = tempDir("hl-rooms-compare-sql-");
  const jsonEnv = makeEnv();
  jsonEnv.deps.dataDir = jsonDir;
  const sqlEnv = makeEnv();
  sqlEnv.deps.dataDir = sqlDir;
  const db = new SqliteDatabase(":memory:");
  try {
    const jsonStore = new SharedRoomStore(jsonEnv.deps);
    await jsonStore.load();
    const sqlStore = new SqliteRoomsStore(db, { ...sqlEnv.deps, dataDir: sqlDir });
    await sqlStore.load();

    const run = async (store: SharedRoomStore | SqliteRoomsStore) => {
      const errors = [];
      errors.push(await captureError(() => store.createRoom("alice", { name: "   " })));
      errors.push(await captureError(() => store.inviteUsers("alice", "missing", ["bob"])));
      const room = store.createRoom("alice", {
        name: "Compare Room",
        botIds: ["a-bot"],
        replyMode: "bot",
        defaultBotId: "a-bot",
      });
      const invite = store.inviteUsers("alice", room.id, ["bob"], true, "note")[0]!;
      errors.push(await captureError(() => store.acceptInvite("alice", invite.id)));
      const accepted = store.acceptInvite("bob", invite.id);
      const timelineBefore = store.timeline("bob", room.id);
      const posted = store.postMessage("bob", room.id, { clientPostId: "cp-x", text: "hello @AliceBot" });
      const reused = store.postMessage("bob", room.id, { clientPostId: "cp-x", text: "ignored" });
      const turn = posted.post.turns[0]!;
      errors.push(await captureError(() => store.resolveApproval("bob", "missing", true)));
      const summaryWorking = store.listSummaries("bob")[0];
      store.reportFromHost("host-a", "alice", {
        roomId: room.id,
        turnId: turn.id,
        botId: turn.botId,
        botMemberId: turn.botMemberId,
        sessionId: "",
        status: "completed",
        text: "reply text",
      });
      const read = store.read("bob", room.id, 99);
      const summaryAfter = store.listSummaries("alice");
      const summaryBob = store.listSummaries("bob");
      const viewAlice = store.viewRoom("alice", room.id);
      const timeline = store.timeline("alice", room.id);
      const invitesBob = store.listInvites("bob");
      const bots = store.myBots("alice", room.id);
      return {
        errors,
        room,
        accepted,
        timelineBefore,
        posted,
        reused,
        summaryWorking,
        read,
        summaryAfter,
        summaryBob,
        viewAlice,
        timeline,
        invitesBob,
        bots,
      };
    };
    const jsonResult = normalizeShape(await run(jsonStore)) as { errors: unknown };
    const sqlResult = normalizeShape(await run(sqlStore));
    assert.deepEqual(sqlResult, jsonResult);
    assert.deepEqual(jsonResult.errors, [
      { status: 422, code: "INVALID_ROOM" },
      { status: 404, code: "ROOM_NOT_FOUND" },
      { status: 403, code: "FORBIDDEN" },
      { status: 404, code: "APPROVAL_NOT_FOUND" },
    ]);
    // JSON 路径仍然写文件，SQLite 路径不写
    await jsonStore.flush();
    assert.equal(existsSync(path.join(jsonDir, "gateway-rooms.json")), true);
    assert.equal(existsSync(path.join(sqlDir, "gateway-rooms.json")), false);
  } finally {
    db.close();
    removeDir(jsonDir);
    removeDir(sqlDir);
  }
});

