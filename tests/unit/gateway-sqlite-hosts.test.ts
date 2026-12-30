import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HttpError } from "@hl/contracts";
import { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";
import { HostStore } from "../../packages/gateway/src/hosts.ts";
import { SqliteDatabase } from "../../packages/gateway/src/storage/database.ts";
import {
  gatewayHostMigrations,
  importLegacyHostsJsonIfNeeded,
  MigrationRunner,
} from "../../packages/gateway/src/storage/index.ts";

async function rejectsCode(
  fn: () => Promise<unknown> | unknown,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(async () => fn(), (error: unknown) => {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-hosts-"));
  const db = new SqliteDatabase(":memory:");
  const accounts = new GatewayAccounts({ dataDir: dir, database: db });
  await accounts.init();
  const owner = await accounts.createUser("owner", "owner-pass", "owner");
  const alice = await accounts.createUser("alice", "alice-pass", "member");
  const bob = await accounts.createUser("bob", "bob-pass", "member");
  const hosts = new HostStore(dir, accounts, undefined, { database: db });
  await hosts.load();
  return { dir, db, accounts, owner, alice, bob, hosts };
}

async function teardown(ctx: { dir: string; db: SqliteDatabase }) {
  ctx.db.close();
  await rm(ctx.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("HostStore SQLite: 注册、视图、主电脑、心跳 Bot 摘要与更新", async () => {
  const ctx = await setup();
  try {
    const { hosts, db, owner, alice } = ctx;
    const reg = await hosts.registerHost(owner.id, {
      id: "owner-pc",
      name: " Owner PC ",
      platform: "win32",
      version: "1.2.3",
      endpoint: "https://pc.example",
    });
    assert.equal(reg.host.id, "owner-pc");
    assert.equal(reg.host.name, "Owner PC");
    assert.equal(reg.host.ownerUserId, owner.id);
    assert.equal(reg.host.status, "online");
    assert.equal(reg.host.desktopControlUserId, owner.id);
    assert.equal(reg.host.role, "owner");
    assert.equal(reg.host.isHome, true);
    assert.equal(reg.host.platform, "win32");
    assert.equal(reg.host.version, "1.2.3");
    assert.equal(reg.host.endpoint, "https://pc.example");
    assert.equal(reg.host.members?.length, 1);
    assert.equal(reg.host.members?.[0]?.name, "owner");
    assert.deepEqual(reg.host.bots, []);

    // secret hash persisted, plaintext never stored
    assert.deepEqual(hosts.verifyHostSecret("owner-pc", reg.hostSecret), {
      id: "owner-pc",
      ownerUserId: owner.id,
    });
    await rejectsCode(() => hosts.verifyHostSecret("owner-pc", "wrong"), 401, "INVALID_HOST_SECRET");
    const storedSecret = db.get<{ secret_hash: string }>(
      "SELECT secret_hash FROM hosts WHERE id = ?",
      "owner-pc",
    );
    assert.equal(storedSecret?.secret_hash, sha256(reg.hostSecret));

    // duplicate id / invalid id / invalid name
    await rejectsCode(
      () => hosts.registerHost(owner.id, { id: "owner-pc", name: "dup" }),
      409,
      "HOST_EXISTS",
    );
    await rejectsCode(() => hosts.registerHost(owner.id, { id: "x", name: "bad id" }), 422, "INVALID_HOST_ID");
    await rejectsCode(() => hosts.registerHost(owner.id, { id: "ok-id", name: "   " }), 422, "INVALID_HOST_NAME");

    // second host does not steal home; a newer non-home host sorts after home
    const second = await hosts.registerHost(owner.id, { id: "owner-laptop", name: "Laptop" });
    assert.equal(second.host.isHome, false);
    await new Promise((resolve) => setTimeout(resolve, 3));
    await hosts.registerHost(owner.id, { id: "owner-tablet", name: "Tablet" });
    assert.equal(hosts.homeHostId(owner.id), "owner-pc");
    assert.deepEqual(
      hosts.listHosts(owner.id).map((host) => host.id),
      ["owner-pc", "owner-tablet", "owner-laptop"],
    );
    assert.deepEqual(hosts.listHosts(alice.id), []);
    assert.equal(hosts.ownedHostCount(owner.id), 3);
    assert.equal(hosts.ownerOfHost("owner-pc"), owner.id);
    assert.equal(hosts.ownerOfHost("missing"), undefined);
    assert.equal(hosts.memberUserIds("owner-pc").length, 1);

    // adminList hides credentials
    const adminRow = hosts.adminList().find((host) => host.id === "owner-pc")!;
    assert.equal("secretHash" in adminRow, false);
    assert.equal(adminRow.members[0]?.name, "owner");
    assert.equal(adminRow.bots.length, 0);

    // change home requires membership
    const moved = await hosts.setHomeHost(owner.id, "owner-laptop");
    assert.equal(moved.isHome, true);
    assert.equal(hosts.homeHostId(owner.id), "owner-laptop");
    assert.equal(hosts.isHomeHost(owner.id, "owner-laptop"), true);
    assert.deepEqual(hosts.usersWithHomeHost("owner-laptop"), [owner.id]);
    assert.deepEqual(hosts.usersWithHomeHost("owner-pc"), []);
    assert.equal(hosts.listHosts(owner.id)[0]?.id, "owner-laptop");
    assert.equal(hosts.botsForUser(owner.id).find((host) => host.id === "owner-laptop")?.isHome, true);
    await rejectsCode(() => hosts.setHomeHost(alice.id, "owner-pc"), 403, "FORBIDDEN");
    await rejectsCode(() => hosts.setHomeHost(owner.id, "missing"), 404, "HOST_NOT_FOUND");

    // heartbeat sanitizes bots and endpoint
    await hosts.heartbeat(
      "owner-pc",
      reg.hostSecret,
      [
        { id: " main ", name: "HL", primary: true, group: " ops ", phase: "idle" },
        { id: "", name: "bad" },
        null,
      ],
      "https://new.example/",
      { transport: { versions: [1, 2], p2p: true }, channels: ["http", "sse"] },
    );
    let row = hosts.adminList().find((host) => host.id === "owner-pc")!;
    assert.deepEqual(row.bots, [
      { id: "main", name: "HL", primary: true, group: "ops", phase: "idle" },
    ]);
    assert.equal(row.endpoint, "https://new.example");
    assert.deepEqual(row.transport, { versions: [1, 2], p2p: true, channels: ["http", "sse"] });
    assert.equal(hosts.hostSelf("owner-pc")?.endpoint, "https://new.example");

    // omitted bots and invalid endpoint keep previous values
    await hosts.heartbeat("owner-pc", reg.hostSecret, undefined, "ftp://invalid");
    row = hosts.adminList().find((host) => host.id === "owner-pc")!;
    assert.equal(row.bots.length, 1);
    assert.equal(row.endpoint, "https://new.example");

    // empty endpoint clears it
    await hosts.heartbeat("owner-pc", reg.hostSecret, undefined, "");
    row = hosts.adminList().find((host) => host.id === "owner-pc")!;
    assert.equal(row.endpoint, undefined);
    await rejectsCode(() => hosts.heartbeat("owner-pc", "bad-secret"), 401, "INVALID_HOST_SECRET");

    // updateHost trims fields and enforces permissions
    const updated = await hosts.updateHost(owner.id, "owner-pc", {
      name: " 新名字 ",
      endpoint: " https://e.example ",
      version: " 2.0 ",
      status: "offline",
    });
    assert.equal(updated.name, "新名字");
    assert.equal(updated.endpoint, "https://e.example");
    assert.equal(updated.version, "2.0");
    assert.equal(updated.status, "offline");
    assert.equal(typeof updated.lastSeenAt, "number");
    await rejectsCode(
      () => hosts.updateHost(owner.id, "owner-pc", { name: "" }),
      422,
      "INVALID_HOST_NAME",
    );
    await rejectsCode(
      () => hosts.updateHost(alice.id, "owner-pc", { name: "hack" }),
      403,
      "FORBIDDEN",
    );
    await rejectsCode(() => hosts.getHostView(alice.id, "owner-pc"), 403, "FORBIDDEN");
    await rejectsCode(() => hosts.getHostView(owner.id, "missing"), 404, "HOST_NOT_FOUND");
  } finally {
    await teardown(ctx);
  }
});

test("HostStore SQLite: 邀请/成员/角色/桌面控制与移除规则", async () => {
  const ctx = await setup();
  try {
    const { hosts, db, owner, alice, bob } = ctx;
    await hosts.registerHost(owner.id, { id: "shared-pc", name: "Shared PC" });

    const inv = await hosts.invite(owner.id, "shared-pc", { role: "member" });
    assert.equal(inv.hostId, "shared-pc");
    assert.equal(inv.role, "member");
    assert.equal(inv.expiresAt > inv.createdAt, true);
    const inviteRow = db.get<{ token_hash: string; role: string }>(
      "SELECT token_hash, role FROM host_invites WHERE id = ?",
      inv.id,
    );
    assert.equal(inviteRow?.token_hash, sha256(inv.token));
    assert.notEqual(inviteRow?.token_hash, inv.token);

    let invites = await hosts.listInvites(owner.id, "shared-pc");
    assert.equal(invites.length, 1);
    assert.equal(invites[0]?.id, inv.id);
    assert.equal(invites[0]?.status, "pending");
    assert.equal(invites[0]?.createdByName, "owner");
    assert.equal("token" in (invites[0] as unknown as Record<string, unknown>), false);
    await rejectsCode(() => hosts.invite(alice.id, "shared-pc", { role: "member" }), 403, "FORBIDDEN");
    await rejectsCode(
      () => hosts.invite(owner.id, "shared-pc", { role: "owner" }),
      422,
      "INVALID_ROLE",
    );

    const accepted = await hosts.acceptInvite(alice.id, inv.token);
    assert.equal(accepted.role, "member");
    assert.equal(accepted.isHome, true);
    assert.equal(hosts.homeHostId(alice.id), "shared-pc");
    assert.equal(hosts.listHosts(alice.id)[0]?.id, "shared-pc");
    await rejectsCode(() => hosts.acceptInvite(alice.id, inv.token), 409, "INVITE_USED");
    await rejectsCode(() => hosts.acceptInvite(bob.id, "not-a-token"), 404, "INVITE_NOT_FOUND");
    await rejectsCode(() => hosts.listInvites(alice.id, "shared-pc"), 403, "FORBIDDEN");

    const promoted = await hosts.updateMemberRole(owner.id, "shared-pc", alice.id, "admin");
    assert.equal(promoted.members?.find((member) => member.userId === alice.id)?.role, "admin");
    await rejectsCode(
      () => hosts.updateMemberRole(owner.id, "shared-pc", alice.id, "owner"),
      422,
      "INVALID_ROLE",
    );
    await rejectsCode(
      () => hosts.updateMemberRole(owner.id, "shared-pc", owner.id, "viewer"),
      403,
      "OWNER_IMMUTABLE",
    );
    await rejectsCode(
      () => hosts.updateMemberRole(alice.id, "shared-pc", owner.id, "viewer"),
      403,
      "OWNER_IMMUTABLE",
    );

    const bobInvite = await hosts.invite(alice.id, "shared-pc", { role: "member" });
    const bobAccepted = await hosts.acceptInvite(bob.id, bobInvite.token);
    assert.equal(bobAccepted.role, "member");
    assert.equal(bobAccepted.isHome, true);
    await rejectsCode(() => hosts.invite(bob.id, "shared-pc", { role: "viewer" }), 403, "FORBIDDEN");

    // revoke pending / used / repeated
    const revokable = await hosts.invite(owner.id, "shared-pc", { role: "viewer" });
    const revoked = await hosts.revokeInvite(owner.id, revokable.id);
    assert.equal(revoked.status, "revoked");
    assert.equal(typeof revoked.revokedAt, "number");
    await rejectsCode(() => hosts.revokeInvite(owner.id, revokable.id), 409, "INVITE_REVOKED");
    await rejectsCode(() => hosts.revokeInvite(owner.id, inv.id), 409, "INVITE_USED");
    await rejectsCode(() => hosts.revokeInvite(owner.id, "missing"), 404, "INVITE_NOT_FOUND");

    // expired invite is visible as expired and cannot be accepted or revoked
    const expiring = await hosts.invite(owner.id, "shared-pc", { role: "viewer" });
    db.run(
      "UPDATE host_invites SET expires_at = ? WHERE id = ?",
      new Date(Date.now() - 1_000).toISOString(),
      expiring.id,
    );
    invites = await hosts.listInvites(owner.id, "shared-pc");
    assert.equal(invites.find((entry) => entry.id === expiring.id)?.status, "expired");
    await rejectsCode(() => hosts.acceptInvite(bob.id, expiring.token), 410, "INVITE_EXPIRED");
    await rejectsCode(() => hosts.revokeInvite(owner.id, expiring.id), 409, "INVITE_EXPIRED");

    // home host blocks removal until migrated to another host
    const second = await hosts.registerHost(owner.id, { id: "second-pc", name: "Second PC" });
    assert.equal(second.host.isHome, false);
    const inviteToSecond = await hosts.invite(owner.id, "second-pc", { role: "viewer" });
    await hosts.acceptInvite(alice.id, inviteToSecond.token);
    assert.equal(hosts.homeHostId(alice.id), "shared-pc");
    await rejectsCode(
      () => hosts.removeMember(owner.id, "shared-pc", alice.id),
      409,
      "HOME_HOST_REQUIRES_MIGRATION",
    );
    await hosts.setHomeHost(alice.id, "second-pc");
    assert.equal(hosts.homeHostId(alice.id), "second-pc");

    // desktop control: only owner can assign, target must be a member
    await hosts.updateMemberRole(owner.id, "shared-pc", bob.id, "admin");
    await rejectsCode(
      () => hosts.setDesktopControlUser(bob.id, "shared-pc", owner.id),
      403,
      "FORBIDDEN",
    );
    await rejectsCode(
      () => hosts.setDesktopControlUser(owner.id, "shared-pc", "missing-user"),
      404,
      "MEMBER_NOT_FOUND",
    );
    const assigned = await hosts.setDesktopControlUser(owner.id, "shared-pc", bob.id);
    assert.equal(assigned.desktopControlUserId, bob.id);
    await hosts.setDesktopControlUser(owner.id, "shared-pc", alice.id);
    assert.equal(hosts.getHostView(owner.id, "shared-pc").desktopControlUserId, alice.id);

    // removing member resets desktop control to owner; owner cannot be removed
    await hosts.removeMember(owner.id, "shared-pc", alice.id);
    assert.equal(hosts.getHostView(owner.id, "shared-pc").desktopControlUserId, owner.id);
    assert.equal(
      hosts.getHostView(owner.id, "shared-pc").members?.some((member) => member.userId === alice.id),
      false,
    );
    await rejectsCode(
      () => hosts.removeMember(bob.id, "shared-pc", owner.id),
      403,
      "OWNER_IMMUTABLE",
    );
    await rejectsCode(
      () => hosts.removeMember(owner.id, "shared-pc", alice.id),
      404,
      "MEMBER_NOT_FOUND",
    );
  } finally {
    await teardown(ctx);
  }
});

test("HostStore SQLite: 心跳过期、在线状态与凭证轮换/吊销", async () => {
  const ctx = await setup();
  try {
    const { hosts, owner, alice } = ctx;
    const first = await hosts.registerHost(owner.id, { id: "hb-pc", name: "HB PC" });
    const second = await hosts.registerHost(owner.id, { id: "hb-pc-2", name: "HB PC 2" });
    await hosts.heartbeat("hb-pc", first.hostSecret, [{ id: "main", name: "hl" }]);
    const freshNow = Date.now();
    assert.equal(hosts.isHeartbeatFresh("hb-pc", freshNow + 500, 1000), true);
    assert.equal(hosts.isHeartbeatFresh("hb-pc", freshNow + 1500, 1000), false);
    assert.equal(hosts.isHeartbeatFresh("missing", freshNow), false);

    const before = hosts.adminList().find((host) => host.id === "hb-pc")!;
    assert.equal(before.status, "online");
    assert.deepEqual(await hosts.expireStaleHosts(freshNow + 1500, 1000), ["hb-pc", "hb-pc-2"]);
    const after = hosts.adminList().find((host) => host.id === "hb-pc")!;
    assert.equal(after.status, "offline");
    assert.equal(after.lastSeenAt, before.lastSeenAt);
    assert.deepEqual(await hosts.expireStaleHosts(freshNow + 5000, 1000), []);

    // A heartbeat alone does not bring an offline host online.
    await hosts.heartbeat("hb-pc", first.hostSecret);
    assert.equal(hosts.adminList().find((host) => host.id === "hb-pc")?.status, "offline");

    await hosts.setPresence("hb-pc", true);
    assert.equal(hosts.adminList().find((host) => host.id === "hb-pc")?.status, "online");
    const seenBeforeOffline = hosts.adminList().find((host) => host.id === "hb-pc")?.lastSeenAt ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 2));
    await hosts.setPresence("hb-pc", false);
    const offline = hosts.adminList().find((host) => host.id === "hb-pc")!;
    assert.equal(offline.status, "offline");
    assert.equal((offline.lastSeenAt ?? 0) >= seenBeforeOffline, true);

    // Re-registering membership so a non-owner exists for rotation checks.
    const inv = await hosts.invite(owner.id, "hb-pc", { role: "member" });
    await hosts.acceptInvite(alice.id, inv.token);

    const revokedIds = await hosts.revokeHostSecretsForUser(owner.id);
    assert.deepEqual(revokedIds, ["hb-pc", "hb-pc-2"]);
    await rejectsCode(() => hosts.verifyHostSecret("hb-pc", first.hostSecret), 401, "INVALID_HOST_SECRET");
    await rejectsCode(() => hosts.verifyHostSecret("hb-pc-2", second.hostSecret), 401, "INVALID_HOST_SECRET");
    assert.equal(hosts.adminList().find((host) => host.id === "hb-pc")?.status, "offline");
    assert.deepEqual(await hosts.revokeHostSecretsForUser(alice.id), []);

    const rotated = await hosts.rotateHostSecret(owner.id, "hb-pc");
    assert.notEqual(rotated.hostSecret, first.hostSecret);
    assert.equal(rotated.host.status, "offline");
    assert.equal(rotated.host.role, "owner");
    assert.equal(hosts.verifyHostSecret("hb-pc", rotated.hostSecret).id, "hb-pc");
    await rejectsCode(() => hosts.verifyHostSecret("hb-pc", first.hostSecret), 401, "INVALID_HOST_SECRET");
    assert.equal(hosts.homeHostId(owner.id), "hb-pc");
    await rejectsCode(() => hosts.rotateHostSecret(alice.id, "hb-pc"), 403, "FORBIDDEN");
    await rejectsCode(() => hosts.rotateHostSecret(owner.id, "missing"), 404, "HOST_NOT_FOUND");
  } finally {
    await teardown(ctx);
  }
});

test("HostStore SQLite: removeHost 级联删除与 cleanupUser 清理", async () => {
  const ctx = await setup();
  try {
    const { hosts, db, owner, alice, bob } = ctx;
    await hosts.registerHost(owner.id, { id: "remove-pc", name: "Remove PC" });
    const inv = await hosts.invite(owner.id, "remove-pc", { role: "member" });
    await hosts.acceptInvite(alice.id, inv.token);
    await hosts.invite(owner.id, "remove-pc", { role: "viewer" });

    await rejectsCode(() => hosts.removeHost(alice.id, "remove-pc"), 403, "FORBIDDEN");
    assert.equal(await hosts.removeHost(owner.id, "remove-pc"), "remove-pc");
    assert.deepEqual(hosts.listHosts(owner.id), []);
    assert.deepEqual(hosts.adminList(), []);
    assert.equal(hosts.hostSelf("remove-pc"), null);
    assert.equal(hosts.homeHostId(alice.id), undefined);
    assert.equal(hosts.ownerOfHost("remove-pc"), undefined);
    for (const table of ["hosts", "host_members", "host_invites", "host_homes"]) {
      const row = db.get<{ count: number | bigint }>(
        `SELECT COUNT(*) AS count FROM ${table} WHERE ${table === "hosts" ? "id" : "host_id"} = ?`,
        "remove-pc",
      );
      assert.equal(Number(row?.count ?? 0), 0, `${table} should be empty`);
    }
    await rejectsCode(() => hosts.removeHost(owner.id, "remove-pc"), 404, "HOST_NOT_FOUND");

    // cleanupUser: delete owned hosts, leave shared hosts, reset desktop control and homes
    await hosts.registerHost(owner.id, { id: "owner-pc", name: "Owner PC" });
    await hosts.registerHost(alice.id, { id: "alice-pc", name: "Alice PC" });
    const toOwner = await hosts.invite(owner.id, "owner-pc", { role: "member" });
    await hosts.acceptInvite(alice.id, toOwner.token);
    const toAlice = await hosts.invite(alice.id, "alice-pc", { role: "member" });
    await hosts.acceptInvite(bob.id, toAlice.token);
    await hosts.setDesktopControlUser(owner.id, "owner-pc", alice.id);
    await hosts.invite(alice.id, "alice-pc", { role: "viewer" });
    assert.equal(hosts.homeHostId(bob.id), "alice-pc");
    assert.equal(hosts.homeHostId(alice.id), "alice-pc");

    const cleaned = await hosts.cleanupUser(alice.id);
    assert.deepEqual(cleaned.deletedHostIds, ["alice-pc"]);
    assert.deepEqual(cleaned.touchedHostIds, ["alice-pc", "owner-pc"]);
    assert.deepEqual(cleaned.affectedUserIds, [bob.id]);
    assert.equal(hosts.adminList().some((host) => host.id === "alice-pc"), false);
    assert.equal(hosts.homeHostId(bob.id), undefined);
    assert.equal(hosts.homeHostId(alice.id), undefined);
    assert.equal(hosts.getHostView(owner.id, "owner-pc").desktopControlUserId, owner.id);
    assert.equal(
      hosts.getHostView(owner.id, "owner-pc").members?.some((member) => member.userId === alice.id),
      false,
    );
    assert.deepEqual(hosts.listHosts(alice.id), []);
    assert.deepEqual(
      hosts.listHosts(owner.id).map((host) => host.id),
      ["owner-pc"],
    );
  } finally {
    await teardown(ctx);
  }
});

test("HostStore SQLite: 每账号最大主机数限制与 JSON 默认行为保持一致", async () => {
  const ctx = await setup();
  try {
    const { dir, db, accounts, owner } = ctx;
    const limited = new HostStore(dir, accounts, undefined, {
      database: db,
      maxHostsPerUser: 2,
    });
    await limited.load();
    await limited.registerHost(owner.id, { id: "limit-1", name: "Limit 1" });
    await limited.registerHost(owner.id, { id: "limit-2", name: "Limit 2" });
    assert.equal(limited.ownedHostCount(owner.id), 2);
    await rejectsCode(
      () => limited.registerHost(owner.id, { id: "limit-3", name: "Limit 3" }),
      409,
      "HOST_LIMIT_REACHED",
    );
    assert.equal(limited.ownedHostCount(owner.id), 2);

    const jsonLimited = new HostStore(dir, accounts, undefined, { maxHostsPerUser: 2 });
    await jsonLimited.load();
    await jsonLimited.registerHost(owner.id, { id: "json-1", name: "JSON 1" });
    await jsonLimited.registerHost(owner.id, { id: "json-2", name: "JSON 2" });
    await rejectsCode(
      () => jsonLimited.registerHost(owner.id, { id: "json-3", name: "JSON 3" }),
      409,
      "HOST_LIMIT_REACHED",
    );
    assert.equal(jsonLimited.ownedHostCount(owner.id), 2);

    // Without the optional limit SQLite matches the JSON default (unlimited).
    const unlimited = new HostStore(dir, accounts, undefined, { database: db });
    await unlimited.load();
    await unlimited.registerHost(owner.id, { id: "limit-3", name: "Limit 3" });
    assert.equal(unlimited.ownedHostCount(owner.id), 3);
  } finally {
    await teardown(ctx);
  }
});

test("HostStore SQLite: 关闭重开后主机、成员、邀请、主电脑与心跳持久化", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-hosts-reopen-"));
  const dbPath = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | undefined;
  try {
    db = new SqliteDatabase(dbPath);
    const accounts = new GatewayAccounts({ dataDir: dir, database: db });
    await accounts.init();
    const owner = await accounts.createUser("owner", "owner-pass", "owner");
    const alice = await accounts.createUser("alice", "alice-pass", "member");
    const hosts = new HostStore(dir, accounts, undefined, { database: db });
    await hosts.load();
    const reg = await hosts.registerHost(owner.id, {
      id: "persist-pc",
      name: "Persist PC",
      platform: "darwin",
      version: "1.0",
    });
    const acceptedInvite = await hosts.invite(owner.id, "persist-pc", { role: "member" });
    await hosts.acceptInvite(alice.id, acceptedInvite.token);
    await hosts.setDesktopControlUser(owner.id, "persist-pc", alice.id);
    await hosts.heartbeat("persist-pc", reg.hostSecret, [{ id: "main", name: "Persist Bot" }], "https://p.example");
    const pendingInvite = await hosts.invite(owner.id, "persist-pc", { role: "viewer" });
    const before = hosts.adminList()[0]!;
    await hosts.flush();
    assert.equal(new MigrationRunner(db, gatewayHostMigrations).pending().length, 0);
    db.close();
    db = undefined;

    db = new SqliteDatabase(dbPath);
    const reopenedAccounts = new GatewayAccounts({ dataDir: dir, database: db });
    await reopenedAccounts.init();
    const reopened = new HostStore(dir, reopenedAccounts, undefined, { database: db });
    await reopened.load();
    assert.equal(reopened.verifyHostSecret("persist-pc", reg.hostSecret).id, "persist-pc");
    assert.equal(reopened.homeHostId(owner.id), "persist-pc");
    assert.equal(reopened.homeHostId(alice.id), "persist-pc");
    assert.equal(reopened.isHomeHost(alice.id, "persist-pc"), true);
    const after = reopened.adminList()[0]!;
    assert.equal(after.id, before.id);
    assert.equal(after.name, "Persist PC");
    assert.equal(after.platform, "darwin");
    assert.equal(after.version, "1.0");
    assert.equal(after.desktopControlUserId, alice.id);
    assert.deepEqual(after.bots, [{ id: "main", name: "Persist Bot" }]);
    assert.equal(after.lastSeenAt, before.lastSeenAt);
    assert.deepEqual(
      reopened.listHosts(alice.id)[0]?.members?.map((member) => [member.name, member.role]),
      [
        ["owner", "owner"],
        ["alice", "member"],
      ],
    );
    const invites = await reopened.listInvites(owner.id, "persist-pc");
    assert.equal(invites.find((entry) => entry.id === pendingInvite.id)?.status, "pending");
    assert.equal(invites.find((entry) => entry.id === acceptedInvite.id)?.status, "used");
    assert.equal(reopened.hostSelf("persist-pc")?.memberUserIds.length, 2);
  } finally {
    db?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("HostStore SQLite: 导入旧版 gateway-hosts.json（保留状态/Bot/邀请/主电脑/凭证哈希）", async () => {
  const ctx = await setup();
  try {
    const { dir, db, accounts, owner, alice, bob, hosts } = ctx;
    const hostSecret = "legacy-host-secret";
    const createdAt = 1_700_000_000_000;
    const lastSeenAt = createdAt + 1_234;
    const lastHeartbeatAt = createdAt + 4_321;
    const expiresAt = Date.now() + 60 * 60 * 1000;
    await writeFile(
      path.join(dir, "gateway-hosts.json"),
      JSON.stringify({
        hosts: [
          {
            id: "legacy-pc",
            ownerUserId: owner.id,
            name: "Legacy PC",
            platform: "linux",
            version: "0.9",
            endpoint: "https://legacy.example",
            status: "offline",
            desktopControlUserId: owner.id,
            secretHash: sha256(hostSecret),
            bots: [{ id: "main", name: "Legacy Bot", primary: true }],
            createdAt,
            lastSeenAt,
            lastHeartbeatAt,
          },
        ],
        members: [
          { hostId: "legacy-pc", userId: owner.id, role: "owner", createdAt },
          { hostId: "legacy-pc", userId: alice.id, role: "member", createdAt },
        ],
        invites: [
          {
            id: "inv-legacy",
            tokenHash: sha256("legacy-invite-token"),
            hostId: "legacy-pc",
            role: "viewer",
            createdBy: owner.id,
            createdAt,
            expiresAt,
          },
        ],
        homes: { [owner.id]: "legacy-pc", [alice.id]: "legacy-pc" },
      }),
      "utf8",
    );

    const result = importLegacyHostsJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, { hosts: 1, members: 2, invites: 1, homes: 2, skipped: 0 });
    assert.equal(importLegacyHostsJsonIfNeeded({ dataDir: dir, db }), null);

    await hosts.load();
    const adminRow = hosts.adminList()[0]!;
    assert.equal(adminRow.id, "legacy-pc");
    assert.equal(adminRow.status, "offline");
    assert.equal(adminRow.version, "0.9");
    assert.equal(adminRow.endpoint, "https://legacy.example");
    assert.equal(adminRow.createdAt, createdAt);
    assert.equal(adminRow.lastSeenAt, lastSeenAt);
    assert.deepEqual(adminRow.bots, [{ id: "main", name: "Legacy Bot", primary: true }]);
    assert.equal(hosts.isHeartbeatFresh("legacy-pc", lastHeartbeatAt, 1), true);
    assert.equal(hosts.isHeartbeatFresh("legacy-pc", lastHeartbeatAt + 2, 1), false);
    assert.equal(hosts.verifyHostSecret("legacy-pc", hostSecret).id, "legacy-pc");
    assert.equal(hosts.homeHostId(owner.id), "legacy-pc");
    assert.equal(hosts.homeHostId(alice.id), "legacy-pc");
    const invites = await hosts.listInvites(owner.id, "legacy-pc");
    assert.equal(invites.length, 1);
    assert.equal(invites[0]?.id, "inv-legacy");
    assert.equal(invites[0]?.status, "pending");
    assert.equal(invites[0]?.createdByName, "owner");
    assert.equal(invites[0]?.createdAt, createdAt);
    assert.equal(invites[0]?.expiresAt, expiresAt);

    const joined = await hosts.acceptInvite(bob.id, "legacy-invite-token");
    assert.equal(joined.role, "viewer");
    assert.equal(joined.isHome, true);
    assert.equal(hosts.homeHostId(bob.id), "legacy-pc");
    assert.equal(accounts.user(owner.id)?.name, "owner");
  } finally {
    await teardown(ctx);
  }
});

test("HostStore SQLite: 旧 JSON 导入对缺失/损坏文件的处理", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-hosts-import-"));
  const db = new SqliteDatabase(":memory:");
  try {
    assert.equal(importLegacyHostsJsonIfNeeded({ dataDir: dir, db }), null);
    await writeFile(path.join(dir, "gateway-hosts.json"), "{not json", "utf8");
    assert.throws(
      () => importLegacyHostsJsonIfNeeded({ dataDir: dir, db }),
      /Failed to read legacy gateway-hosts.json/,
    );
    await writeFile(path.join(dir, "gateway-hosts.json"), "[]", "utf8");
    assert.throws(
      () => importLegacyHostsJsonIfNeeded({ dataDir: dir, db }),
      /must be a JSON object/,
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
