import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
  HttpError,
  type GatewayEvent,
  type GatewayHostEvent,
  type SharedMyBotOption,
  type SharedRoomPostView,
  type User,
} from "@hl/contracts";
import { SharedRoomFileStore } from "../../packages/gateway/src/room-files.ts";
import { SharedRoomStore, type SharedRoomDeps } from "../../packages/gateway/src/rooms.ts";
import { SqliteDatabase, SqliteRoomsStore } from "../../packages/gateway/src/storage/index.ts";

const USERS: Record<string, User> = {
  alice: { id: "alice", name: "Alice", role: "member" },
  bob: { id: "bob", name: "Bob", role: "member" },
  carol: { id: "carol", name: "Carol", role: "member" },
  dave: { id: "dave", name: "Dave", role: "member" },
};

function makeEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hl-shared-room-features-"));
  const events: Array<{ userId: string; event: GatewayEvent }> = [];
  const botOptions: Array<SharedMyBotOption & { homeHostId: string }> = [
    { botId: "a-bot", name: "AliceBot", purpose: "研究", online: true, alreadyInRoom: false, homeHostId: "host-a" },
  ];
  const deps: SharedRoomDeps = {
    dataDir: dir,
    accounts: {
      requireUserById(id: string): User {
        const user = USERS[id];
        if (!user) throw new HttpError(404, "USER_NOT_FOUND", "not found");
        return user;
      },
    },
    social: { areFriends: () => true, isBlockedBetween: () => false },
    hosts: {
      homeHostId: (userId) => (userId === "alice" ? "host-a" : undefined),
      verifyHostSecret: (hostId) => ({ id: hostId, ownerUserId: hostId === "host-a" ? "alice" : "bob" }),
    },
    events: {
      publish(userId, event) {
        events.push({ userId, event });
      },
      publishMany(userIds, event) {
        for (const userId of userIds) events.push({ userId, event });
      },
      subscriberCount: () => 1,
    },
    hostEvents: { publish(_hostId: string, _event: GatewayHostEvent) {} },
    isUserOnline: () => true,
    isHostOnline: (hostId) => hostId === "host-a",
    myBots: (userId) => (userId === "alice" ? botOptions : []),
  };
  return { dir, deps, events };
}

async function expectHttpError(action: () => unknown, status: number, code: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected HttpError ${status} ${code}`);
}

function findPost(store: SharedRoomStore, userId: string, roomId: string, postId: string): SharedRoomPostView {
  const timeline = store.timeline(userId, roomId, undefined, 60);
  const found = timeline.items.find((item) => item.kind === "post" && item.post.id === postId);
  assert.ok(found && found.kind === "post");
  return found.post;
}

test("shared room: mention-required validation, attachments, reply, edit, delete, reactions, search, typing and read states", async () => {
  const env = makeEnv();
  const store = new SharedRoomStore(env.deps);
  try {
    await store.load();
    const room = store.createRoom("alice", { name: "功能群", botIds: ["a-bot"], replyMode: "mentions" });
    const inviteBob = store.inviteUsers("alice", room.id, ["bob"])[0]!;
    const inviteCarol = store.inviteUsers("alice", room.id, ["carol"])[0]!;
    store.acceptInvite("bob", inviteBob.id);
    store.acceptInvite("carol", inviteCarol.id);

    // 仅 @ 模式：没有有效 @ 时后端拒绝
    await expectHttpError(() => store.postMessage("alice", room.id, { text: "没有提及" }), 422, "MENTION_REQUIRED");
    await expectHttpError(() => store.postMessage("alice", room.id, { text: "@Dave 不在群里" }), 422, "MENTION_REQUIRED");
    await expectHttpError(() => store.postMessage("alice", room.id, { text: "   " }), 422, "INVALID_INPUT");

    // 带附件发帖
    const first = store.postMessage("alice", room.id, {
      clientPostId: "cp-1",
      text: "@Bob 请看图片",
      attachments: [{ id: "att-1", name: "pic.png", mime: "image/png", size: 123, kind: "image" }],
    });
    assert.ok(first.post.seq >= 1);
    assert.equal(first.post.attachments?.length, 1);
    assert.equal(first.post.attachments?.[0]?.kind, "image");
    assert.equal(first.post.canEdit, true);
    assert.equal(first.post.canDelete, true);

    const bobView = findPost(store, "bob", room.id, first.post.id);
    assert.ok(!bobView.canEdit);
    assert.ok(!bobView.canDelete);

    // 引用回复
    const reply = store.postMessage("bob", room.id, {
      clientPostId: "cp-2",
      text: "@Alice 收到",
      replyToPostId: first.post.id,
    });
    assert.equal(reply.post.replyTo?.id, first.post.id);
    assert.equal(reply.post.replyTo?.authorName, "Alice");
    assert.equal(reply.post.replyTo?.text, "@Bob 请看图片");
    await expectHttpError(
      () => store.postMessage("bob", room.id, { text: "@Alice hi", replyToPostId: "missing" }),
      404,
      "POST_NOT_FOUND",
    );

    // 编辑
    await expectHttpError(() => store.editMessage("alice", room.id, reply.post.id, "改别人消息"), 403, "FORBIDDEN");
    const edited = store.editMessage("bob", room.id, reply.post.id, "@Alice 收到啦");
    assert.equal(edited.text, "@Alice 收到啦");
    assert.ok(edited.editedAt && edited.editedAt > 0);
    assert.equal(findPost(store, "alice", room.id, reply.post.id).text, "@Alice 收到啦");

    // 表情回应（toggle 与多人计数）
    let reacted = store.reactMessage("alice", room.id, reply.post.id, "👍");
    assert.equal(reacted.reactions?.length, 1);
    assert.deepEqual(reacted.reactions?.[0]?.userIds, ["alice"]);
    assert.equal(reacted.reactions?.[0]?.mine, true);
    reacted = store.reactMessage("bob", room.id, reply.post.id, "👍");
    assert.deepEqual(reacted.reactions?.[0]?.userIds.sort(), ["alice", "bob"]);
    reacted = store.reactMessage("bob", room.id, reply.post.id, "👍");
    assert.deepEqual(reacted.reactions?.[0]?.userIds, ["alice"]);
    const carolReacted = store.reactMessage("carol", room.id, reply.post.id, "🎉");
    assert.equal(carolReacted.reactions?.length, 2);
    assert.equal(findPost(store, "alice", room.id, reply.post.id).reactions?.find((r) => r.emoji === "🎉")?.mine, false);
    await expectHttpError(() => store.reactMessage("alice", room.id, reply.post.id, " "), 422, "INVALID_EMOJI");

    // Bot 回合完成后的全局搜索（含回复）
    const botPost = store.postMessage("alice", room.id, { clientPostId: "cp-3", text: "@AliceBot 帮我总结" });
    const turn = botPost.post.turns[0]!;
    store.reportFromHost("host-a", "alice", {
      roomId: room.id,
      turnId: turn.id,
      botId: "a-bot",
      botMemberId: turn.botMemberId,
      sessionId: "s-1",
      status: "completed",
      text: "这是总结内容",
    });
    const replyHits = store.searchMessages("alice", "总结", { roomId: room.id }).filter((hit) => hit.kind === "reply");
    assert.equal(replyHits.length, 1);
    assert.equal(replyHits[0]?.kind, "reply");
    assert.equal(replyHits[0]?.authorName, "AliceBot");
    assert.match(replyHits[0]!.snippet, /总结/);
    assert.equal(store.searchMessages("bob", "收到啦").length, 1);
    assert.equal(store.searchMessages("dave", "收到啦").length, 0);

    // 输入状态事件只发给其他成员
    env.events.length = 0;
    store.typing("alice", room.id);
    const typingEvents = env.events.filter((entry) => entry.event.type === "room.typing");
    assert.deepEqual(typingEvents.map((entry) => entry.userId).sort(), ["bob", "carol"]);
    const typingEvent = typingEvents[0]?.event;
    assert.ok(typingEvent && typingEvent.type === "room.typing");
    assert.equal(typingEvent.name, "Alice");

    // 已读游标暴露给房间视图
    store.read("bob", room.id, store.viewRoom("alice", room.id).lastSeq);
    const roomView = store.viewRoom("alice", room.id);
    const bobRead = roomView.readStates?.find((entry) => entry.userId === "bob");
    assert.ok(bobRead && bobRead.lastReadSeq >= reply.post.seq);

    // 撤回：他人不可撤回；发送者或群主可撤回；撤回后不可引用/编辑/回应
    await expectHttpError(() => store.deleteMessage("carol", room.id, first.post.id), 403, "FORBIDDEN");
    const deleted = store.deleteMessage("alice", room.id, first.post.id);
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.text, "");
    assert.equal(deleted.attachments, undefined);
    assert.equal(deleted.turns.length, 0);
    const afterDelete = findPost(store, "bob", room.id, first.post.id);
    assert.equal(afterDelete.deleted, true);
    await expectHttpError(() => store.editMessage("alice", room.id, first.post.id, "x"), 409, "POST_DELETED");
    await expectHttpError(() => store.reactMessage("alice", room.id, first.post.id, "👍"), 409, "POST_DELETED");
    await expectHttpError(
      () => store.postMessage("bob", room.id, { text: "@Alice 回复", replyToPostId: first.post.id }),
      409,
      "POST_DELETED",
    );
    // 群主可撤回他人消息
    const ownerDelete = store.deleteMessage("alice", room.id, reply.post.id);
    assert.equal(ownerDelete.deleted, true);
  } finally {
    store.shutdown();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test("shared room: SQLite store persists message extras across reopen", async () => {
  const env = makeEnv();
  const db = new SqliteDatabase(":memory:");
  try {
    const store = new SqliteRoomsStore(db, env.deps);
    const room = store.createRoom("alice", { name: "SQLite 功能群", replyMode: "mentions" });
    const invite = store.inviteUsers("alice", room.id, ["bob"])[0]!;
    store.acceptInvite("bob", invite.id);
    const first = store.postMessage("alice", room.id, {
      text: "@Bob 第一条",
      attachments: [{ id: "att-sqlite", name: "doc.pdf", mime: "application/pdf", size: 2048, kind: "file" }],
    });
    const reply = store.postMessage("bob", room.id, { text: "@Alice 回复", replyToPostId: first.post.id });
    store.editMessage("bob", room.id, reply.post.id, "@Alice 已编辑回复");
    store.reactMessage("alice", room.id, first.post.id, "❤️");

    // 重新打开同一数据库：所有扩展字段仍存在
    const reopened = new SqliteRoomsStore(db, env.deps);
    const timeline = reopened.timeline("alice", room.id);
    const posts = timeline.items.filter((item) => item.kind === "post").map((item) => (item.kind === "post" ? item.post : null));
    const loadedFirst = posts.find((post) => post?.id === first.post.id);
    const loadedReply = posts.find((post) => post?.id === reply.post.id);
    assert.equal(loadedFirst?.attachments?.[0]?.name, "doc.pdf");
    assert.equal(loadedFirst?.attachments?.[0]?.kind, "file");
    assert.equal(loadedFirst?.reactions?.[0]?.emoji, "❤️");
    assert.equal(loadedReply?.text, "@Alice 已编辑回复");
    assert.ok(loadedReply?.editedAt && loadedReply.editedAt > 0);
    assert.equal(loadedReply?.replyTo?.id, first.post.id);

    // 撤回后持久化
    reopened.deleteMessage("bob", room.id, reply.post.id);
    const reopenedAgain = new SqliteRoomsStore(db, env.deps);
    const third = reopenedAgain.timeline("alice", room.id);
    const deletedItem = third.items.find((item) => item.kind === "post" && item.post.id === reply.post.id);
    assert.ok(deletedItem && deletedItem.kind === "post");
    assert.equal(deletedItem.post.deleted, true);
  } finally {
    db.close();
    rmSync(env.dir, { recursive: true, force: true });
  }
});

test("shared room file store: saves, reads, resolves and rejects cross-room references", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hl-shared-room-files-"));
  try {
    const files = new SharedRoomFileStore(dir);
    const saved = await files.save({
      roomId: "room-a",
      ownerId: "alice",
      name: "我的 图片.png",
      mime: "image/png",
      data: Buffer.from([1, 2, 3, 4]),
    });
    assert.equal(saved.kind, "image");
    assert.equal(saved.size, 4);
    assert.equal(saved.name, "我的 图片.png");
    const read = await files.read(saved.id);
    assert.deepEqual(read?.data, Buffer.from([1, 2, 3, 4]));
    const resolved = await files.resolve("room-a", [{ id: saved.id }, { id: saved.id }, { id: "../../etc" }]).catch((error) => {
      assert.ok(error instanceof HttpError);
      return null;
    });
    assert.equal(resolved, null);

    const ok = await files.resolve("room-a", [{ id: saved.id }, { id: saved.id }]);
    assert.equal(ok.length, 1);
    assert.equal(ok[0]?.id, saved.id);

    await expectHttpError(() => files.resolve("room-b", [{ id: saved.id }]), 422, "ATTACHMENT_NOT_FOUND");
    await expectHttpError(
      () => files.save({ roomId: "room-a", ownerId: "alice", name: "empty.bin", mime: "", data: Buffer.alloc(0) }),
      422,
      "EMPTY_FILE",
    );
    assert.equal((await files.save({ roomId: "room-a", ownerId: "alice", name: "v.mp4", mime: "video/mp4", data: Buffer.from([0]) })).kind, "video");
    assert.equal((await files.save({ roomId: "room-a", ownerId: "alice", name: "a.txt", mime: "text/plain", data: Buffer.from("hi") })).kind, "file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
