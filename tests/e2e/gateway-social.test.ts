import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";

async function withGateway(fn: (gateway: RunningGateway, base: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-test-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  try {
    await fn(gateway, gateway.url.replace(/\/$/, ""));
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, res };
}

async function bootstrapOwner(gateway: RunningGateway, base: string, username = "admin", password = "admin-pass"): Promise<string> {
  assert.ok(gateway.bootstrapToken);
  const res = await api(base, "POST", "/api/bootstrap", {
    body: { token: gateway.bootstrapToken, username, password },
  });
  assert.equal(res.status, 200);
  return cookieOf(res.res);
}

async function login(base: string, username: string, password: string): Promise<string> {
  const res = await api(base, "POST", "/api/auth/login", { body: { username, password } });
  assert.equal(res.status, 200);
  return cookieOf(res.res);
}

test("Gateway 全局账号：bootstrap、管理员建用户/重置密码与全局 User", async () => {
  await withGateway(async (gateway, base) => {
    const owner = await bootstrapOwner(gateway, base);
    const me = await api(base, "GET", "/api/auth/me", { cookie: owner });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.name, "admin");
    assert.equal(me.body.user.role, "owner");

    const created = await api(base, "POST", "/api/auth/users", {
      cookie: owner,
      body: { username: "alice", password: "alice-pass", role: "member" },
    });
    assert.equal(created.status, 201);
    assert.ok(created.body.user.id);
    assert.notEqual(created.body.user.id, "alice");
    const duplicate = await api(base, "POST", "/api/auth/users", {
      cookie: owner,
      body: { username: "Alice", password: "alice-pass", role: "member" },
    });
    assert.equal(duplicate.status, 409);

    const aliceCookies = await Promise.all([login(base, "alice", "alice-pass"), login(base, "alice", "alice-pass")]);
    assert.notEqual(aliceCookies[0], aliceCookies[1]);
    const reset = await api(base, "POST", `/api/auth/users/${created.body.user.id}/reset-password`, {
      cookie: owner,
      body: { password: "alice-new" },
    });
    assert.equal(reset.status, 200);
    // 管理员重置后旧会话全部失效
    for (const cookie of aliceCookies) {
      const denied = await api(base, "GET", "/api/auth/me", { cookie });
      assert.equal(denied.status, 401);
    }
    assert.ok(await login(base, "alice", "alice-new"));
    const nonAdmin = await api(base, "GET", "/api/auth/users", { cookie: await login(base, "alice", "alice-new") });
    assert.equal(nonAdmin.status, 403);
  });
});

test("Gateway 好友：请求、隐私、反向自动接受、分组/备注与拉黑", async () => {
  await withGateway(async (gateway, base) => {
    const owner = await bootstrapOwner(gateway, base);
    for (const name of ["alice", "bob", "carol"]) {
      const r = await api(base, "POST", "/api/auth/users", {
        cookie: owner,
        body: { username: name, password: name + "-pass", role: "member" },
      });
      assert.equal(r.status, 201);
    }
    const alice = await login(base, "alice", "alice-pass");
    const bob = await login(base, "bob", "bob-pass");
    const carol = await login(base, "carol", "carol-pass");

    // 好友请求：按 handle 搜索 + 发送
    const search = await api(base, "GET", "/api/users/search?handle=@bob", { cookie: alice });
    assert.equal(search.status, 200);
    assert.equal(search.body.user.name, "bob");
    const sent = await api(base, "POST", "/api/friends/requests", {
      cookie: alice,
      body: { handle: "bob", message: "一起用 Bot" },
    });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.request.status, "pending");
    const bobRequests = await api(base, "GET", "/api/friends/requests", { cookie: bob });
    assert.equal(bobRequests.body.incoming.length, 1);
    assert.equal(bobRequests.body.incoming[0].from.name, "alice");

    // 非接收方不能接受
    const steal = await api(base, "POST", `/api/friends/requests/${sent.body.request.id}/accept`, { cookie: carol });
    assert.equal(steal.status, 403);

    const accepted = await api(base, "POST", `/api/friends/requests/${sent.body.request.id}/accept`, { cookie: bob });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.friend.user.name, "alice");

    // 双向好友列表 + 分组/备注
    const group = await api(base, "POST", "/api/friend-groups", { cookie: alice, body: { name: "同事" } });
    assert.equal(group.status, 201);
    const renamed = await api(base, "PATCH", `/api/friend-groups/${group.body.group.id}`, {
      cookie: alice,
      body: { name: "工作" },
    });
    assert.equal(renamed.body.group.name, "工作");
    const contact = await api(base, "PATCH", `/api/friends/${search.body.user.id}`, {
      cookie: alice,
      body: { remark: "Bob 同学", groupId: group.body.group.id, pinned: true, order: 1 },
    });
    assert.equal(contact.status, 200);
    assert.equal(contact.body.friend.remark, "Bob 同学");
    assert.equal(contact.body.friend.groupId, group.body.group.id);
    assert.equal(contact.body.friend.pinned, true);
    const bobFriends = await api(base, "GET", "/api/friends", { cookie: bob });
    assert.equal(bobFriends.body.friends.length, 1);
    assert.equal(bobFriends.body.friends[0].remark, undefined);

    // 删除分组 → 好友回到未分组
    const delGroup = await api(base, "DELETE", `/api/friend-groups/${group.body.group.id}`, { cookie: alice });
    assert.equal(delGroup.status, 200);
    const aliceFriends = await api(base, "GET", "/api/friends", { cookie: alice });
    assert.equal(aliceFriends.body.friends[0].groupId, undefined);

    // 反向发送好友请求自动接受（Carol <-> Alice）
    const c2a = await api(base, "POST", "/api/friends/requests", { cookie: carol, body: { handle: "alice" } });
    assert.equal(c2a.status, 201);
    const a2c = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "carol" } });
    assert.equal(a2c.status, 201);
    assert.ok(a2c.body.autoAccepted);
    assert.equal(a2c.body.autoAccepted.user.name, "carol");

    // 隐私：关闭搜索后不能通过 handle 找到
    const privacy = await api(base, "PATCH", "/api/me/privacy", {
      cookie: carol,
      body: { searchableByHandle: false, requestPolicy: "nobody" },
    });
    assert.equal(privacy.body.privacy.searchableByHandle, false);
    const hidden = await api(base, "GET", "/api/users/search?handle=carol", { cookie: bob });
    assert.equal(hidden.status, 404);

    // 拉黑：解除好友、无法私聊/加好友
    const aliceMe = await api(base, "GET", "/api/auth/me", { cookie: alice });
    const block = await api(base, "POST", "/api/friends/blocks", { cookie: bob, body: { userId: aliceMe.body.user.id } });
    assert.equal(block.status, 200);
    const blocks = await api(base, "GET", "/api/friends/blocks", { cookie: bob });
    assert.equal(blocks.body.blocks.length, 1);
    assert.equal(blocks.body.blocks[0].name, "alice");
    const blockedFriends = await api(base, "GET", "/api/friends", { cookie: alice });
    assert.equal(blockedFriends.body.friends.length, 1); // 只剩 Carol
    const dmBlocked = await api(base, "POST", "/api/dm/conversations", { cookie: alice, body: { userId: search.body.user.id } });
    assert.equal(dmBlocked.status, 403);
    const requestBlocked = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
    assert.equal(requestBlocked.status, 404); // 被拉黑后按 handle 搜索直接隐藏
    const requestBlockedById = await api(base, "POST", "/api/friends/requests", {
      cookie: alice,
      body: { userId: search.body.user.id },
    });
    assert.equal(requestBlockedById.status, 403);
  });
});

test("Gateway 纯文字私聊：仅好友、幂等、多设备未读/已读与越权拒绝", async () => {
  await withGateway(async (gateway, base) => {
    const owner = await bootstrapOwner(gateway, base);
    for (const name of ["alice", "bob", "carol"]) {
      await api(base, "POST", "/api/auth/users", {
        cookie: owner,
        body: { username: name, password: name + "-pass", role: "member" },
      });
    }
    const alice = await login(base, "alice", "alice-pass");
    const alicePhone = await login(base, "alice", "alice-pass");
    const bob = await login(base, "bob", "bob-pass");
    const carol = await login(base, "carol", "carol-pass");
    const bobMe = await api(base, "GET", "/api/auth/me", { cookie: bob });

    // 非好友不能建会话
    const notFriend = await api(base, "POST", "/api/dm/conversations", { cookie: alice, body: { userId: bobMe.body.user.id } });
    assert.equal(notFriend.status, 403);

    const req = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
    await api(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
    const opened = await api(base, "POST", "/api/dm/conversations", { cookie: alice, body: { userId: bobMe.body.user.id } });
    assert.equal(opened.status, 200);
    const conversationId = opened.body.conversation.id;

    const first = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: { content: "你好 Bob", clientMessageId: "m-1" },
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.message.content, "你好 Bob");
    const duplicate = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: { content: "重复请求内容不同也不重复发", clientMessageId: "m-1" },
    });
    assert.equal(duplicate.status, 201);
    assert.equal(duplicate.body.message.id, first.body.message.id);

    // 另一台设备 / 对方看到未读
    const bobConversations = await api(base, "GET", "/api/dm/conversations", { cookie: bob });
    assert.equal(bobConversations.body.conversations.length, 1);
    assert.equal(bobConversations.body.conversations[0].unread, 1);
    const alicePhoneConversations = await api(base, "GET", "/api/dm/conversations", { cookie: alicePhone });
    assert.equal(alicePhoneConversations.body.conversations[0].unread, 0);

    const history = await api(base, "GET", `/api/dm/conversations/${conversationId}/messages?limit=50`, { cookie: bob });
    assert.equal(history.body.messages.length, 1);
    // 第三方不能读取/发送
    const intrude = await api(base, "GET", `/api/dm/conversations/${conversationId}/messages`, { cookie: carol });
    assert.equal(intrude.status, 403);
    const intrudeSend = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: carol,
      body: { content: "越权" },
    });
    assert.equal(intrudeSend.status, 403);

    const read = await api(base, "POST", `/api/dm/conversations/${conversationId}/read`, {
      cookie: bob,
      body: { messageId: first.body.message.id },
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.conversation.unread, 0);
    const bobAgain = await api(base, "GET", "/api/dm/conversations", { cookie: bob });
    assert.equal(bobAgain.body.conversations[0].unread, 0);

    // 空消息拒绝
    const empty = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: bob,
      body: { content: "   " },
    });
    assert.equal(empty.status, 422);

    // SSE：Alice 的第二台设备收到新消息事件
    const controller = new AbortController();
    const streamRes = await fetch(base + "/api/events", { headers: { cookie: alicePhone }, signal: controller.signal });
    assert.equal(streamRes.headers.get("content-type")?.split(";")[0], "text/event-stream");
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // 先读掉连接注释
    await reader.read();
    const reply = await api(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: bob,
      body: { content: "收到", clientMessageId: "m-2" },
    });
    assert.equal(reply.status, 201);
    while (!buffer.includes("dm.message")) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE timeout")), 3000)),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    assert.match(buffer, /dm\.message/);
    assert.match(buffer, /收到/);
  });
});

test("Gateway 主机：主电脑归属、共享成员、邀请与唯一桌面控制用户", async () => {
  await withGateway(async (gateway, base) => {
    const owner = await bootstrapOwner(gateway, base);
    for (const name of ["alice", "bob", "carol"]) {
      await api(base, "POST", "/api/auth/users", {
        cookie: owner,
        body: { username: name, password: name + "-pass", role: "member" },
      });
    }
    const alice = await login(base, "alice", "alice-pass");
    const bob = await login(base, "bob", "bob-pass");
    const carol = await login(base, "carol", "carol-pass");
    const aliceMe = (await api(base, "GET", "/api/auth/me", { cookie: alice })).body.user;
    const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;

    const registered = await api(base, "POST", "/api/hosts", {
      cookie: alice,
      body: { id: "alice-pc", name: "Alice 的 Windows", platform: "win32" },
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.body.host.isHome, true);
    assert.equal(registered.body.host.desktopControlUserId, aliceMe.id);
    assert.ok(registered.body.hostSecret);

    // 第二台 Host 不自动改主电脑
    const second = await api(base, "POST", "/api/hosts", {
      cookie: alice,
      body: { id: "alice-laptop", name: "Alice 笔记本", platform: "win32" },
    });
    assert.equal(second.body.host.isHome, false);
    const listed = await api(base, "GET", "/api/hosts", { cookie: alice });
    assert.equal(listed.body.homeHostId, "alice-pc");
    assert.equal(listed.body.hosts.length, 2);

    // 邀请 Bob 加入共享主机；Bob 尚无主电脑 → 该 Host 成为他的主电脑
    const invite = await api(base, "POST", "/api/hosts/alice-pc/invites", {
      cookie: alice,
      body: { role: "member" },
    });
    assert.equal(invite.status, 201);
    const accepted = await api(base, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, { cookie: bob });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.host.isHome, true);
    assert.equal(accepted.body.host.role, "member");
    // 一次性邀请
    const replay = await api(base, "POST", `/api/host-invites/${invite.body.invite.token}/accept`, { cookie: carol });
    assert.equal(replay.status, 409);

    // Bob 随后注册自己的电脑：不再抢走主电脑
    const bobOwn = await api(base, "POST", "/api/hosts", {
      cookie: bob,
      body: { id: "bob-pc", name: "Bob 的电脑", platform: "win32" },
    });
    assert.equal(bobOwn.body.host.isHome, false);
    const bobHosts = await api(base, "GET", "/api/hosts", { cookie: bob });
    assert.equal(bobHosts.body.homeHostId, "alice-pc");
    assert.equal(bobHosts.body.hosts.length, 2);

    // Carol 已有自己的主电脑，接受共享邀请后不改变主电脑
    await api(base, "POST", "/api/hosts", { cookie: carol, body: { id: "carol-pc", name: "Carol PC" } });
    const carolInvite = await api(base, "POST", "/api/hosts/alice-pc/invites", {
      cookie: alice,
      body: { role: "viewer" },
    });
    await api(base, "POST", `/api/host-invites/${carolInvite.body.invite.token}/accept`, { cookie: carol });
    const carolHosts = await api(base, "GET", "/api/hosts", { cookie: carol });
    assert.equal(carolHosts.body.homeHostId, "carol-pc");
    assert.equal(carolHosts.body.hosts.find((h: any) => h.id === "alice-pc")?.isHome, false);

    // 唯一桌面控制用户：只有 Host owner 能指定，且目标必须是成员
    const bobSet = await api(base, "POST", "/api/hosts/alice-pc/desktop-control", {
      cookie: bob,
      body: { userId: bobMe.id },
    });
    assert.equal(bobSet.status, 403);
    const setDesktop = await api(base, "POST", "/api/hosts/alice-pc/desktop-control", {
      cookie: alice,
      body: { userId: bobMe.id },
    });
    assert.equal(setDesktop.status, 200);
    assert.equal(setDesktop.body.host.desktopControlUserId, bobMe.id);
    const hostView = await api(base, "GET", "/api/hosts/alice-pc", { cookie: alice });
    assert.equal(hostView.body.host.desktopControlUserId, bobMe.id);

    // 成员角色管理
    const roleChange = await api(base, "PATCH", `/api/hosts/alice-pc/members/${bobMe.id}`, {
      cookie: alice,
      body: { role: "admin" },
    });
    assert.equal(roleChange.status, 200);
    // 主电脑在该主机的成员不能直接移除，需先迁移主电脑
    const removeHome = await api(base, "DELETE", `/api/hosts/alice-pc/members/${bobMe.id}`, { cookie: alice });
    assert.equal(removeHome.status, 409);
    // 非主电脑成员（Carol）可被移除
    const carolMe = (await api(base, "GET", "/api/auth/me", { cookie: carol })).body.user;
    const removeCarol = await api(base, "DELETE", `/api/hosts/alice-pc/members/${carolMe.id}`, { cookie: alice });
    assert.equal(removeCarol.status, 200);
    const carolAfter = await api(base, "GET", `/api/hosts/alice-pc`, { cookie: carol });
    assert.equal(carolAfter.status, 403);

    // 主机凭证心跳：错误拒绝，正确更新在线状态
    const badHeartbeat = await fetch(base + "/api/host/heartbeat", {
      method: "POST",
      headers: { "x-host-id": "alice-pc", "x-host-secret": "bad" },
    });
    assert.equal(badHeartbeat.status, 401);
    const goodHeartbeat = await fetch(base + "/api/host/heartbeat", {
      method: "POST",
      headers: { "x-host-id": "alice-pc", "x-host-secret": registered.body.hostSecret },
    });
    assert.equal(goodHeartbeat.status, 200);
  });
});
