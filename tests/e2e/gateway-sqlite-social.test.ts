import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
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

async function login(base: string, name: string): Promise<string> {
  const res = await api(base, "POST", "/api/auth/login", {
    body: { username: name, password: `${name}-pass` },
  });
  assert.equal(res.status, 200, `login failed for ${name}: ${res.text}`);
  return cookieOf(res.res);
}

test("Gateway SQLite Social runtime: legacy social.json + users import, operations, restart persistence, ready ok", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-social-e2e-"));
  const dataDir = path.join(dir, "gateway");
  const previousStorage = process.env.HL_GATEWAY_STORAGE;
  const logs: Array<Record<string, unknown>> = [];
  let gateway: RunningGateway | undefined;
  try {
    // 阶段一：JSON 模式生成旧版 users.json / gateway-social.json
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gateway.storageMode, "json");
    const jsonBase = gateway.url.replace(/\/$/, "");
    const adminRes = await api(jsonBase, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminRes.status, 200);
    const admin = cookieOf(adminRes.res);
    const userIds: Record<string, string> = {};
    for (const name of ["alice", "bob", "carol", "dave"]) {
      const created = await api(jsonBase, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
      userIds[name] = created.body.user.id as string;
    }
    const jsonAlice = await login(jsonBase, "alice");
    const jsonBob = await login(jsonBase, "bob");
    const jsonCarol = await login(jsonBase, "carol");

    // 好友关系（已接受请求）+ 分组 + 联系人偏好
    const req = await api(jsonBase, "POST", "/api/friends/requests", {
      cookie: jsonAlice,
      body: { handle: "bob", message: "hi" },
    });
    assert.equal(req.status, 201);
    const accepted = await api(jsonBase, "POST", `/api/friends/requests/${req.body.request.id}/accept`, {
      cookie: jsonBob,
    });
    assert.equal(accepted.status, 200);

    const group = await api(jsonBase, "POST", "/api/friend-groups", {
      cookie: jsonAlice,
      body: { name: "同事" },
    });
    assert.equal(group.status, 201);
    const contact = await api(jsonBase, "PATCH", `/api/friends/${userIds.bob}`, {
      cookie: jsonAlice,
      body: { remark: "Bob 同学", groupId: group.body.group.id, pinned: true, order: 1 },
    });
    assert.equal(contact.status, 200);
    assert.equal(contact.body.friend.remark, "Bob 同学");

    // 待处理请求（alice -> carol）
    const pending = await api(jsonBase, "POST", "/api/friends/requests", {
      cookie: jsonAlice,
      body: { handle: "carol", message: "pending legacy" },
    });
    assert.equal(pending.status, 201);

    // 拉黑（bob 拉黑 carol）
    const block = await api(jsonBase, "POST", "/api/friends/blocks", {
      cookie: jsonBob,
      body: { userId: userIds.carol },
    });
    assert.equal(block.status, 200);

    // 好友邀请（未使用）
    const invite = await api(jsonBase, "POST", "/api/friend-invites", {
      cookie: jsonAlice,
      body: { maxUses: 2 },
    });
    assert.equal(invite.status, 201);

    // 隐私设置（carol 关闭搜索）
    const privacy = await api(jsonBase, "PATCH", "/api/me/privacy", {
      cookie: jsonCarol,
      body: { searchableByHandle: false, requestPolicy: "nobody", showOnline: false },
    });
    assert.equal(privacy.status, 200);
    assert.equal(privacy.body.privacy.searchableByHandle, false);

    await gateway.close();
    gateway = undefined;
    assert.equal(existsSync(path.join(dataDir, "gateway-social.json")), true);
    assert.equal(existsSync(path.join(dataDir, "users.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);

    // 阶段二：HL_GATEWAY_STORAGE=sqlite 启动，迁移 1..7 + 旧 JSON 导入
    process.env.HL_GATEWAY_STORAGE = "sqlite";
    gateway = await startGateway({
      dataDir,
      port: 0,
      logger: (event) => logs.push(event),
    });
    assert.equal(gateway.storageMode, "sqlite");
    assert.ok(gateway.database);
    assert.equal(gateway.database.healthCheck().ok, true);
    const sqliteBase = gateway.url.replace(/\/$/, "");
    const ready = await api(sqliteBase, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.checks.storage, "ok");

    const appliedVersions = gateway.database
      .all<{ version: number | bigint }>("SELECT version FROM schema_migrations ORDER BY version ASC")
      .map((row) => Number(row.version));
    assert.deepEqual(appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(logs.some((event) => event.event === "gateway.storage.legacy_auth_imported"));
    const socialImported = logs.find((event) => event.event === "gateway.storage.legacy_social_imported");
    assert.ok(socialImported, "expected legacy social import log");
    assert.equal(socialImported.friendships, 1);
    assert.equal(socialImported.requests, 2);
    assert.equal(socialImported.blocks, 1);
    assert.equal(socialImported.groups, 1);
    assert.equal(socialImported.contacts, 1);
    assert.equal(socialImported.friendInvites, 1);
    assert.equal(socialImported.privacy, 1);
    assert.equal(socialImported.skipped, 0);

    const alice = await login(sqliteBase, "alice");
    const bob = await login(sqliteBase, "bob");
    const carol = await login(sqliteBase, "carol");
    const dave = await login(sqliteBase, "dave");
    const meAlice = (await api(sqliteBase, "GET", "/api/auth/me", { cookie: alice })).body.user;
    const meBob = (await api(sqliteBase, "GET", "/api/auth/me", { cookie: bob })).body.user;
    const meCarol = (await api(sqliteBase, "GET", "/api/auth/me", { cookie: carol })).body.user;
    const meDave = (await api(sqliteBase, "GET", "/api/auth/me", { cookie: dave })).body.user;
    assert.equal(meAlice.id, userIds.alice);
    assert.equal(meBob.id, userIds.bob);
    assert.equal(meCarol.id, userIds.carol);
    assert.equal(meDave.id, userIds.dave);

    // 导入后的好友、分组、联系人偏好
    const aliceFriends = await api(sqliteBase, "GET", "/api/friends", { cookie: alice });
    assert.equal(aliceFriends.status, 200);
    assert.equal(aliceFriends.body.friends.length, 1);
    const aliceBob = aliceFriends.body.friends[0];
    assert.equal(aliceBob.user.id, userIds.bob);
    assert.equal(aliceBob.remark, "Bob 同学");
    assert.equal(aliceBob.groupId, group.body.group.id);
    assert.equal(aliceBob.pinned, true);
    assert.equal(aliceBob.order, 1);
    assert.deepEqual(
      aliceFriends.body.groups.map((g: any) => [g.name, g.order]),
      [["同事", 0]],
    );

    // 导入后的待处理请求、拉黑、邀请、隐私
    const aliceRequests = await api(sqliteBase, "GET", "/api/friends/requests", { cookie: alice });
    assert.equal(aliceRequests.status, 200);
    assert.equal(aliceRequests.body.outgoing.length, 1);
    assert.equal(aliceRequests.body.outgoing[0].to.id, userIds.carol);
    const pendingRequestId = aliceRequests.body.outgoing[0].id as string;
    const bobRequests = await api(sqliteBase, "GET", "/api/friends/requests", { cookie: bob });
    assert.equal(bobRequests.body.incoming.length, 0);
    assert.equal(bobRequests.body.outgoing.length, 0);

    const bobBlocks = await api(sqliteBase, "GET", "/api/friends/blocks", { cookie: bob });
    assert.equal(bobBlocks.status, 200);
    assert.deepEqual(
      bobBlocks.body.blocks.map((entry: any) => entry.id),
      [userIds.carol],
    );
    const bobInvites = await api(sqliteBase, "GET", "/api/friend-invites", { cookie: bob });
    assert.equal(bobInvites.status, 200);
    assert.equal(bobInvites.body.invites.length, 0);
    const aliceInvites = await api(sqliteBase, "GET", "/api/friend-invites", { cookie: alice });
    assert.equal(aliceInvites.status, 200);
    assert.equal(aliceInvites.body.invites.length, 1);
    assert.equal(aliceInvites.body.invites[0].maxUses, 2);

    const carolPrivacy = await api(sqliteBase, "GET", "/api/me/privacy", { cookie: carol });
    assert.equal(carolPrivacy.status, 200);
    assert.deepEqual(carolPrivacy.body.privacy, {
      searchableByHandle: false,
      requestPolicy: "nobody",
      showOnline: false,
    });
    const carolMe = await api(sqliteBase, "GET", "/api/auth/me", { cookie: carol });
    assert.deepEqual(carolMe.body.privacy, {
      searchableByHandle: false,
      requestPolicy: "nobody",
      showOnline: false,
    });
    const hiddenSearch = await api(sqliteBase, "GET", "/api/users/search?handle=carol", {
      cookie: alice,
    });
    assert.equal(hiddenSearch.status, 404);
    const visibleSearch = await api(sqliteBase, "GET", "/api/users/search?handle=bob", {
      cookie: alice,
    });
    assert.equal(visibleSearch.status, 200);
    assert.equal(visibleSearch.body.user.id, userIds.bob);

    // SQLite 运行时写入：接受请求、分组、联系人备注、邀请、拉黑、隐私
    const acceptPending = await api(sqliteBase, "POST", `/api/friends/requests/${pendingRequestId}/accept`, {
      cookie: carol,
    });
    assert.equal(acceptPending.status, 200);
    assert.equal(acceptPending.body.friend.user.id, userIds.alice);
    const carolFriends = await api(sqliteBase, "GET", "/api/friends", { cookie: carol });
    assert.ok(carolFriends.body.friends.some((f: any) => f.user.id === userIds.alice));

    const newGroup = await api(sqliteBase, "POST", "/api/friend-groups", {
      cookie: bob,
      body: { name: "SQLite组" },
    });
    assert.equal(newGroup.status, 201);
    const renamedGroup = await api(sqliteBase, "PATCH", `/api/friend-groups/${newGroup.body.group.id}`, {
      cookie: bob,
      body: { name: "SQLite组2" },
    });
    assert.equal(renamedGroup.status, 200);
    assert.equal(renamedGroup.body.group.name, "SQLite组2");

    const updatedContact = await api(sqliteBase, "PATCH", `/api/friends/${userIds.bob}`, {
      cookie: alice,
      body: { remark: "SQLite Bob", pinned: false, order: 2 },
    });
    assert.equal(updatedContact.status, 200);
    assert.equal(updatedContact.body.friend.remark, "SQLite Bob");
    assert.equal(updatedContact.body.friend.groupId, group.body.group.id);
    assert.ok(!updatedContact.body.friend.pinned);

    const newInvite = await api(sqliteBase, "POST", "/api/friend-invites", {
      cookie: bob,
      body: { maxUses: 1 },
    });
    assert.equal(newInvite.status, 201);
    const acceptInvite = await api(
      sqliteBase,
      "POST",
      `/api/friend-invites/${newInvite.body.invite.token}/accept`,
      { cookie: dave },
    );
    assert.equal(acceptInvite.status, 200);
    assert.equal(acceptInvite.body.friend.user.id, userIds.bob);
    const daveFriends = await api(sqliteBase, "GET", "/api/friends", { cookie: dave });
    assert.ok(daveFriends.body.friends.some((f: any) => f.user.id === userIds.bob));
    const revokeInvite = await api(sqliteBase, "POST", "/api/friend-invites", {
      cookie: bob,
      body: { maxUses: 1 },
    });
    assert.equal(revokeInvite.status, 201);
    const revoked = await api(sqliteBase, "DELETE", `/api/friend-invites/${revokeInvite.body.invite.id}`, {
      cookie: bob,
    });
    assert.equal(revoked.status, 200);

    const unblock = await api(sqliteBase, "DELETE", `/api/friends/blocks/${userIds.carol}`, {
      cookie: bob,
    });
    assert.equal(unblock.status, 200);
    const blockedAgain = await api(sqliteBase, "POST", "/api/friends/blocks", {
      cookie: alice,
      body: { userId: userIds.dave },
    });
    assert.equal(blockedAgain.status, 200);
    const aliceBlocks = await api(sqliteBase, "GET", "/api/friends/blocks", { cookie: alice });
    assert.deepEqual(
      aliceBlocks.body.blocks.map((entry: any) => entry.id),
      [userIds.dave],
    );

    const privacyUpdate = await api(sqliteBase, "PATCH", "/api/me/privacy", {
      cookie: carol,
      body: { searchableByHandle: true, requestPolicy: "everyone", showOnline: true },
    });
    assert.equal(privacyUpdate.status, 200);
    assert.equal(privacyUpdate.body.privacy.searchableByHandle, true);
    const visibleCarol = await api(sqliteBase, "GET", "/api/users/search?handle=carol", {
      cookie: alice,
    });
    assert.equal(visibleCarol.status, 200);
    assert.equal(visibleCarol.body.user.id, userIds.carol);

    const readyAfterWrites = await api(sqliteBase, "GET", "/api/ready");
    assert.equal(readyAfterWrites.status, 200);
    assert.equal(readyAfterWrites.body.checks.storage, "ok");

    await gateway.close();
    gateway = undefined;

    // 阶段三：SQLite 重启后社交数据持久化，且不再重复导入旧 JSON
    logs.length = 0;
    gateway = await startGateway({
      dataDir,
      port: 0,
      storageMode: "sqlite",
      logger: (event) => logs.push(event),
    });
    assert.equal(gateway.storageMode, "sqlite");
    assert.equal(gateway.database?.healthCheck().ok, true);
    const restartBase = gateway.url.replace(/\/$/, "");
    const restartReady = await api(restartBase, "GET", "/api/ready");
    assert.equal(restartReady.status, 200);
    assert.equal(restartReady.body.checks.storage, "ok");
    assert.equal(
      logs.some((event) => event.event === "gateway.storage.legacy_social_imported"),
      false,
      "existing social rows must not be re-imported",
    );
    assert.deepEqual(
      gateway.database
        .all<{ version: number | bigint }>("SELECT version FROM schema_migrations ORDER BY version ASC")
        .map((row) => Number(row.version)),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );

    const aliceRestart = await login(restartBase, "alice");
    const bobRestart = await login(restartBase, "bob");
    const carolRestart = await login(restartBase, "carol");
    const daveRestart = await login(restartBase, "dave");

    const aliceFriendsRestart = await api(restartBase, "GET", "/api/friends", { cookie: aliceRestart });
    assert.equal(aliceFriendsRestart.status, 200);
    assert.deepEqual(
      aliceFriendsRestart.body.friends.map((f: any) => f.user.id).sort(),
      [userIds.bob, userIds.carol].sort(),
    );
    const bobFriendRestart = aliceFriendsRestart.body.friends.find((f: any) => f.user.id === userIds.bob);
    assert.equal(bobFriendRestart.remark, "SQLite Bob");
    assert.equal(bobFriendRestart.order, 2);
    assert.equal(bobFriendRestart.groupId, group.body.group.id);
    assert.deepEqual(
      aliceFriendsRestart.body.groups.map((g: any) => g.name),
      ["同事"],
    );

    const bobFriendsRestart = await api(restartBase, "GET", "/api/friends", { cookie: bobRestart });
    assert.deepEqual(
      bobFriendsRestart.body.friends.map((f: any) => f.user.id).sort(),
      [userIds.alice, userIds.dave].sort(),
    );
    assert.deepEqual(
      bobFriendsRestart.body.groups.map((g: any) => g.name),
      ["SQLite组2"],
    );
    const bobInvitesRestart = await api(restartBase, "GET", "/api/friend-invites", {
      cookie: bobRestart,
    });
    const usedInvite = bobInvitesRestart.body.invites.find((i: any) => i.id === newInvite.body.invite.id);
    assert.ok(usedInvite);
    assert.equal(usedInvite.usedCount, 1);
    assert.equal(usedInvite.status, "used");
    const revokedInviteRestart = bobInvitesRestart.body.invites.find(
      (i: any) => i.id === revokeInvite.body.invite.id,
    );
    assert.equal(revokedInviteRestart.status, "revoked");

    const carolPrivacyRestart = await api(restartBase, "GET", "/api/me/privacy", {
      cookie: carolRestart,
    });
    assert.deepEqual(carolPrivacyRestart.body.privacy, {
      searchableByHandle: true,
      requestPolicy: "everyone",
      showOnline: true,
    });
    const carolFriendsRestart = await api(restartBase, "GET", "/api/friends", {
      cookie: carolRestart,
    });
    assert.ok(carolFriendsRestart.body.friends.some((f: any) => f.user.id === userIds.alice));

    const daveFriendsRestart = await api(restartBase, "GET", "/api/friends", { cookie: daveRestart });
    assert.ok(daveFriendsRestart.body.friends.some((f: any) => f.user.id === userIds.bob));
    const aliceBlocksRestart = await api(restartBase, "GET", "/api/friends/blocks", {
      cookie: aliceRestart,
    });
    assert.deepEqual(
      aliceBlocksRestart.body.blocks.map((entry: any) => entry.id),
      [userIds.dave],
    );
    const bobBlocksRestart = await api(restartBase, "GET", "/api/friends/blocks", { cookie: bobRestart });
    assert.deepEqual(bobBlocksRestart.body.blocks, []);
  } finally {
    if (previousStorage === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previousStorage;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Gateway JSON 模式 Social 行为保持不变（不创建 SQLite 文件）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-json-social-e2e-"));
  const dataDir = path.join(dir, "gateway");
  const previousStorage = process.env.HL_GATEWAY_STORAGE;
  delete process.env.HL_GATEWAY_STORAGE;
  let gateway: RunningGateway | undefined;
  try {
    gateway = await startGateway({
      dataDir,
      port: 0,
      admin: { username: "admin", password: "admin-pass" },
    });
    assert.equal(gateway.storageMode, "json");
    assert.equal(gateway.database, undefined);
    const base = gateway.url.replace(/\/$/, "");
    const ready = await api(base, "GET", "/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.body.checks.storage, "ok");

    const adminRes = await api(base, "POST", "/api/auth/login", {
      body: { username: "admin", password: "admin-pass" },
    });
    assert.equal(adminRes.status, 200);
    const admin = cookieOf(adminRes.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: `${name}-pass`, role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const alice = await login(base, "alice");
    const bob = await login(base, "bob");
    const bobId = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user.id as string;
    const sent = await api(base, "POST", "/api/friends/requests", {
      cookie: alice,
      body: { handle: "bob" },
    });
    assert.equal(sent.status, 201);
    const accepted = await api(base, "POST", `/api/friends/requests/${sent.body.request.id}/accept`, {
      cookie: bob,
    });
    assert.equal(accepted.status, 200);
    const group = await api(base, "POST", "/api/friend-groups", {
      cookie: alice,
      body: { name: "JSON组" },
    });
    assert.equal(group.status, 201);
    const contact = await api(base, "PATCH", `/api/friends/${bobId}`, {
      cookie: alice,
      body: { remark: "JSON Bob", groupId: group.body.group.id, pinned: true, order: 3 },
    });
    assert.equal(contact.status, 200);
    const privacy = await api(base, "PATCH", "/api/me/privacy", {
      cookie: bob,
      body: { searchableByHandle: false },
    });
    assert.equal(privacy.status, 200);

    assert.equal(existsSync(path.join(dataDir, "gateway-social.json")), true);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);

    await gateway.close();
    gateway = undefined;
    gateway = await startGateway({ dataDir, port: 0 });
    assert.equal(gateway.storageMode, "json");
    assert.equal(gateway.database, undefined);
    const restartBase = gateway.url.replace(/\/$/, "");
    const aliceAgain = await login(restartBase, "alice");
    const bobAgain = await login(restartBase, "bob");
    const friends = await api(restartBase, "GET", "/api/friends", { cookie: aliceAgain });
    assert.equal(friends.status, 200);
    assert.equal(friends.body.friends.length, 1);
    assert.equal(friends.body.friends[0].user.id, bobId);
    assert.equal(friends.body.friends[0].remark, "JSON Bob");
    assert.equal(friends.body.friends[0].pinned, true);
    assert.equal(friends.body.friends[0].order, 3);
    assert.deepEqual(
      friends.body.groups.map((g: any) => g.name),
      ["JSON组"],
    );
    const bobPrivacy = await api(restartBase, "GET", "/api/me/privacy", { cookie: bobAgain });
    assert.equal(bobPrivacy.body.privacy.searchableByHandle, false);
    assert.equal(existsSync(path.join(dataDir, "gateway.sqlite")), false);
    assert.equal((await api(restartBase, "GET", "/api/ready")).status, 200);
  } finally {
    if (previousStorage === undefined) delete process.env.HL_GATEWAY_STORAGE;
    else process.env.HL_GATEWAY_STORAGE = previousStorage;
    await gateway?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
