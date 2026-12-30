import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { HttpError, type GatewayEvent, type GatewayHostEvent, type SharedMyBotOption, type User } from "@hl/contracts";
import { SharedRoomStore, type SharedRoomDeps } from "../../packages/gateway/src/rooms.ts";
import type { GatewayPushPayload } from "../../packages/gateway/src/push.ts";

const USERS: Record<string, User> = {
  alice: { id: "alice", name: "Alice", role: "member" },
  bob: { id: "bob", name: "Bob", role: "member" },
};

function makeEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hl-shared-room-push-"));
  const pushed: Array<{ userIds: string[]; payload: GatewayPushPayload }> = [];
  const subscribers = new Map<string, number>();
  const botOptions: Array<SharedMyBotOption & { homeHostId: string }> = [
    { botId: "a-bot", name: "AliceBot", purpose: "测试", online: true, alreadyInRoom: false, homeHostId: "host-a" },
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
    social: {
      areFriends: () => true,
      isBlockedBetween: () => false,
    },
    hosts: {
      homeHostId: (userId) => (userId === "alice" ? "host-a" : userId === "bob" ? "host-b" : undefined),
      verifyHostSecret: (hostId) => ({ id: hostId, ownerUserId: hostId === "host-a" ? "alice" : "bob" }),
    },
    events: {
      publish(_userId: string, _event: GatewayEvent) {},
      publishMany(_userIds: Iterable<string>, _event: GatewayEvent) {},
      subscriberCount: (userId) => subscribers.get(userId) ?? 0,
    },
    hostEvents: { publish(_hostId: string, _event: GatewayHostEvent) {} },
    push: {
      async notifyUsers(userIds, payload) {
        pushed.push({ userIds: [...userIds], payload });
        return { sent: userIds.length, failed: 0 };
      },
    },
    isUserOnline: () => true,
    isHostOnline: (hostId) => hostId === "host-a",
    myBots: (userId) => (userId === "alice" ? botOptions : []),
  };
  return { dir, deps, pushed, subscribers };
}

test("shared room push: invites, mentions, all-member mentions, normal messages and bot replies only push offline users", async () => {
  const env = makeEnv();
  const store = new SharedRoomStore(env.deps);
  try {
    await store.load();
    const room = store.createRoom("alice", { name: "推送测试群", botIds: ["a-bot"], replyMode: "mentions" });
    // Invite push to Bob.
    const [invite] = store.inviteUsers("alice", room.id, ["bob"]);
    assert.ok(invite);
    assert.equal(env.pushed.at(-1)?.payload.title, "hl · 群聊邀请");
    assert.deepEqual(env.pushed.at(-1)?.userIds, ["bob"]);
    assert.match(env.pushed.at(-1)!.payload.url ?? "", /invites/);

    store.acceptInvite("bob", invite.id);

    // Normal message pushes other offline members.
    env.pushed.length = 0;
    store.postMessage("alice", room.id, { clientPostId: "n1", text: "@Alice 普通消息" });
    assert.equal(env.pushed.at(-1)?.payload.title, "hl · 群聊消息");
    assert.deepEqual(env.pushed.at(-1)?.userIds, ["bob"]);
    assert.match(env.pushed.at(-1)!.payload.body, /Alice 在「推送测试群」：@Alice 普通消息/);

    // Mentioning a user changes push title/body.
    env.pushed.length = 0;
    store.postMessage("alice", room.id, { clientPostId: "n2", text: "@Bob 看一下" });
    assert.equal(env.pushed.at(-1)?.payload.title, "hl · 群聊提及");
    assert.match(env.pushed.at(-1)!.payload.body, /提到了你/);

    // @所有人 mentions all other users once.
    env.pushed.length = 0;
    store.postMessage("alice", room.id, { clientPostId: "n3", text: "@所有人 开会" });
    assert.equal(env.pushed.length, 1);
    assert.equal(env.pushed[0]!.payload.title, "hl · 群聊提及");
    assert.match(env.pushed[0]!.payload.body, /@所有人/);

    // Connected SSE subscriber receives no push.
    env.subscribers.set("bob", 1);
    env.pushed.length = 0;
    store.postMessage("alice", room.id, { clientPostId: "n4", text: "@Alice 在线消息" });
    assert.equal(env.pushed.length, 0);
    env.subscribers.set("bob", 0);

    // Trigger a turn and simulate bot completion -> push to both active users who are offline.
    env.pushed.length = 0;
    const posted = store.postMessage("alice", room.id, { clientPostId: "n5", text: "@AliceBot 帮我总结" });
    const turnId = posted.post.turns[0]!.id;
    store.reportFromHost("host-a", "alice", { roomId: room.id, turnId, botId: "a-bot", botMemberId: posted.post.turns[0]!.botMemberId, sessionId: "test-session", status: "completed", text: "这是总结" });
    const replyPush = env.pushed.find((entry) => entry.payload.title === "hl · 群聊回复");
    assert.ok(replyPush);
    assert.deepEqual(replyPush.userIds.sort(), ["alice", "bob"]);
    assert.match(replyPush.payload.body, /AliceBot 在「推送测试群」：这是总结/);
  } finally {
    store.shutdown();
    rmSync(env.dir, { recursive: true, force: true });
  }
});
