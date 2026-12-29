import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startGateway, type RunningGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res, text };
}

test("Gateway social routes wired: search/requests/invites/groups/blocks with auth and CSRF", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-social-wired-"));
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir: path.join(dir, "gateway"),
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    const base = gateway.url.replace(/\/$/, "");

    const adminLogin = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminLogin.status, 200);
    const admin = cookieOf(adminLogin.res);

    for (const name of ["alice", "bob", "carol"]) {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const login = async (name: string) => {
      const res = await api(base, "POST", "/api/auth/login", {
        body: { username: name, password: `${name}-pass` },
      });
      assert.equal(res.status, 200);
      return cookieOf(res.res);
    };
    const alice = await login("alice");
    const bob = await login("bob");
    const carol = await login("carol");
    const aliceMe = (await api(base, "GET", "/api/auth/me", { cookie: alice })).body.user;
    const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;

    // 未认证与用户搜索
    const unauthenticated = await api(base, "GET", "/api/users/search?handle=bob");
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.body.error.code, "UNAUTHENTICATED");

    const search = await api(base, "GET", "/api/users/search?handle=@bob", { cookie: alice });
    assert.equal(search.status, 200);
    assert.equal(search.body.user.id, bobMe.id);
    assert.equal(search.body.user.name, "bob");

    const missing = await api(base, "GET", "/api/users/search?handle=ghost", { cookie: alice });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "USER_NOT_FOUND");
    assert.equal(missing.body.error.message, "未找到可添加的用户");

    // CSRF：跨源写请求被拒绝且不产生好友请求
    const csrf = await api(base, "POST", "/api/friends/requests", {
      cookie: alice,
      headers: { origin: "https://evil.example" },
      body: { handle: "bob" },
    });
    assert.equal(csrf.status, 403);
    assert.equal(csrf.body.error.code, "CSRF_REJECTED");
    const noRequests = await api(base, "GET", "/api/friends/requests", { cookie: bob });
    assert.equal(noRequests.status, 200);
    assert.equal(noRequests.body.incoming.length, 0);

    // 好友请求：发送、列表、非接收方拒绝、接受
    const sent = await api(base, "POST", "/api/friends/requests", {
      cookie: alice,
      body: { handle: "bob", message: "hi bob" },
    });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.request.status, "pending");
    assert.equal(sent.body.request.from.id, aliceMe.id);
    assert.equal(sent.body.request.to.id, bobMe.id);

    const bobRequests = await api(base, "GET", "/api/friends/requests", { cookie: bob });
    assert.equal(bobRequests.status, 200);
    assert.equal(bobRequests.body.incoming.length, 1);
    assert.equal(bobRequests.body.incoming[0].id, sent.body.request.id);
    assert.equal(bobRequests.body.outgoing.length, 0);

    const steal = await api(base, "POST", `/api/friends/requests/${sent.body.request.id}/accept`, {
      cookie: carol,
    });
    assert.equal(steal.status, 403);

    const accepted = await api(base, "POST", `/api/friends/requests/${sent.body.request.id}/accept`, {
      cookie: bob,
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.friend.user.id, aliceMe.id);
    assert.equal(accepted.body.friend.user.name, "alice");

    const aliceFriends = await api(base, "GET", "/api/friends", { cookie: alice });
    assert.equal(aliceFriends.status, 200);
    assert.equal(aliceFriends.body.friends.length, 1);
    assert.equal(aliceFriends.body.friends[0].user.id, bobMe.id);
    assert.deepEqual(aliceFriends.body.groups, []);

    // 好友邀请：创建、列表、接受、撤销、无效 token
    const inviteCreated = await api(base, "POST", "/api/friend-invites", {
      cookie: alice,
      body: { expiresInMs: 60_000, maxUses: 2 },
    });
    assert.equal(inviteCreated.status, 201);
    assert.ok(inviteCreated.body.invite.id.startsWith("finv-"));
    assert.equal(typeof inviteCreated.body.invite.token, "string");
    assert.equal(inviteCreated.body.invite.maxUses, 2);

    const inviteList = await api(base, "GET", "/api/friend-invites", { cookie: alice });
    assert.equal(inviteList.status, 200);
    assert.equal(inviteList.body.invites.length, 1);
    assert.equal(inviteList.body.invites[0].id, inviteCreated.body.invite.id);
    assert.equal(inviteList.body.invites[0].status, "pending");
    assert.equal(inviteList.body.invites[0].usedCount, 0);

    const inviteAccepted = await api(
      base,
      "POST",
      `/api/friend-invites/${inviteCreated.body.invite.token}/accept`,
      { cookie: carol },
    );
    assert.equal(inviteAccepted.status, 200);
    assert.equal(inviteAccepted.body.friend.user.id, aliceMe.id);

    const badToken = await api(base, "POST", "/api/friend-invites/not-a-token/accept", {
      cookie: bob,
    });
    assert.equal(badToken.status, 404);
    assert.equal(badToken.body.error.code, "INVITE_NOT_FOUND");

    const secondInvite = await api(base, "POST", "/api/friend-invites", {
      cookie: alice,
      body: { maxUses: 1 },
    });
    assert.equal(secondInvite.status, 201);
    const revoked = await api(base, "DELETE", `/api/friend-invites/${secondInvite.body.invite.id}`, {
      cookie: alice,
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.invite.status, "revoked");

    // 好友分组：创建、重命名、排序、校验与删除
    const workGroup = await api(base, "POST", "/api/friend-groups", {
      cookie: alice,
      body: { name: "Work" },
    });
    assert.equal(workGroup.status, 201);
    const groupId = workGroup.body.group.id as string;
    const renamed = await api(base, "PATCH", `/api/friend-groups/${groupId}`, {
      cookie: alice,
      body: { name: "Team" },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.group.name, "Team");

    const otherGroup = await api(base, "POST", "/api/friend-groups", {
      cookie: alice,
      body: { name: "Other" },
    });
    assert.equal(otherGroup.status, 201);
    const otherId = otherGroup.body.group.id as string;

    const reordered = await api(base, "POST", "/api/friend-groups/reorder", {
      cookie: alice,
      body: { groupIds: [otherId, groupId] },
    });
    assert.equal(reordered.status, 200);
    assert.deepEqual(
      reordered.body.groups.map((group: any) => group.id),
      [otherId, groupId],
    );

    const badOrder = await api(base, "POST", "/api/friend-groups/reorder", {
      cookie: alice,
      body: { groupIds: "not-an-array" },
    });
    assert.equal(badOrder.status, 422);
    assert.equal(badOrder.body.error.code, "INVALID_GROUP_ORDER");
    assert.equal(badOrder.body.error.message, "groupIds 必须是字符串数组");

    const badGroup = await api(base, "POST", "/api/friend-groups", {
      cookie: alice,
      body: {},
    });
    assert.equal(badGroup.status, 422);
    assert.equal(badGroup.body.error.code, "INVALID_INPUT");
    assert.equal(badGroup.body.error.message, "name 必须是字符串");

    const contact = await api(base, "PATCH", `/api/friends/${bobMe.id}`, {
      cookie: alice,
      body: { remark: "Bobby", groupId, pinned: true, order: 2 },
    });
    assert.equal(contact.status, 200);
    assert.equal(contact.body.friend.remark, "Bobby");
    assert.equal(contact.body.friend.groupId, groupId);
    assert.equal(contact.body.friend.pinned, true);
    assert.equal(contact.body.friend.order, 2);

    const deletedGroup = await api(base, "DELETE", `/api/friend-groups/${groupId}`, {
      cookie: alice,
    });
    assert.equal(deletedGroup.status, 200);
    assert.deepEqual(deletedGroup.body, { ok: true });
    const afterGroupDelete = await api(base, "GET", "/api/friends", { cookie: alice });
    const bobContact = afterGroupDelete.body.friends.find((entry: any) => entry.user.id === bobMe.id);
    assert.equal(bobContact.groupId, undefined);
    assert.equal(bobContact.remark, "Bobby");

    // 拉黑与解除拉黑
    const invalidBlock = await api(base, "POST", "/api/friends/blocks", {
      cookie: bob,
      body: { userId: 42 },
    });
    assert.equal(invalidBlock.status, 422);
    assert.equal(invalidBlock.body.error.code, "INVALID_INPUT");
    assert.equal(invalidBlock.body.error.message, "userId 必须是字符串");

    const blocked = await api(base, "POST", "/api/friends/blocks", {
      cookie: bob,
      body: { userId: aliceMe.id },
    });
    assert.equal(blocked.status, 200);
    assert.deepEqual(blocked.body, { ok: true });

    const blocks = await api(base, "GET", "/api/friends/blocks", { cookie: bob });
    assert.equal(blocks.status, 200);
    assert.equal(blocks.body.blocks.length, 1);
    assert.equal(blocks.body.blocks[0].id, aliceMe.id);

    const bobFriendsAfterBlock = await api(base, "GET", "/api/friends", { cookie: bob });
    assert.equal(
      bobFriendsAfterBlock.body.friends.some((entry: any) => entry.user.id === aliceMe.id),
      false,
    );

    const unblocked = await api(base, "DELETE", `/api/friends/blocks/${aliceMe.id}`, {
      cookie: bob,
    });
    assert.equal(unblocked.status, 200);
    assert.deepEqual(unblocked.body, { ok: true });
    const blocksAfter = await api(base, "GET", "/api/friends/blocks", { cookie: bob });
    assert.deepEqual(blocksAfter.body.blocks, []);

    // 删除好友
    const removed = await api(base, "DELETE", `/api/friends/${aliceMe.id}`, { cookie: carol });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { ok: true });
    const carolFriends = await api(base, "GET", "/api/friends", { cookie: carol });
    assert.equal(
      carolFriends.body.friends.some((entry: any) => entry.user.id === aliceMe.id),
      false,
    );
  } finally {
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
