import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionStore, UserStore } from "@hl/domain-auth";
import { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";
import { SqliteDatabase } from "../../packages/gateway/src/storage/database.ts";
import {
  importLegacyAuthJsonIfNeeded,
  SqliteAuthUserStore,
} from "../../packages/gateway/src/storage/sqlite-auth.ts";

test("GatewayAccounts: SQLite 用户/会话生命周期与重开持久化", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-accounts-"));
  const dbPath = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | undefined;
  try {
    db = new SqliteDatabase(dbPath);
    const accounts = new GatewayAccounts({
      dataDir: dir,
      database: db,
      admin: { username: "admin", password: "admin-pass" },
      sessionTtlMs: 60_000,
      renewMinIntervalMs: 0,
    });
    await accounts.init();
    assert.equal(accounts.users.hasOwner(), true);
    assert.equal(accounts.bootstrapTokenValue, null);

    // 管理员登录 + cookie 认证 + 滑动续期
    const adminLogin = await accounts.login("admin", "admin-pass");
    assert.match(adminLogin.cookie, /^hl_gw_session=/);
    assert.deepEqual(accounts.authenticate(adminLogin.cookie), {
      kind: "user",
      userId: adminLogin.user.id,
      role: "owner",
    });
    const renewed = await accounts.renewSession(adminLogin.cookie, 0);
    assert.ok(renewed && renewed.includes("hl_gw_session="));
    assert.match(renewed, /Max-Age=60/);

    // 创建普通用户、登录、列出会话
    const alice = await accounts.createUser("alice", "alice-pass", "member");
    await assert.rejects(() => accounts.createUser("ALICE", "another-pass", "member"), /用户名已存在/);
    const aliceLogin = await accounts.login("alice", "alice-pass");
    assert.equal(aliceLogin.user.id, alice.id);
    assert.equal(accounts.authenticate(aliceLogin.cookie)?.userId, alice.id);
    const aliceSessions = accounts.sessions.listForUser(alice.id);
    assert.equal(aliceSessions.length, 1);
    assert.equal(accounts.currentSessionId(aliceLogin.cookie), aliceSessions[0]?.id);

    // 重置密码后旧会话立即失效，旧密码不可登录，新密码可登录
    await accounts.resetPassword(alice.id, "new-pass");
    assert.equal(accounts.authenticate(aliceLogin.cookie), null);
    await assert.rejects(() => accounts.login("alice", "alice-pass"), /用户名或密码错误/);
    const aliceLoginNew = await accounts.login("alice", "new-pass");
    assert.equal(accounts.authenticate(aliceLoginNew.cookie)?.userId, alice.id);

    // 角色变更与删除
    const promoted = await accounts.setRole(alice.id, "admin");
    assert.equal(promoted.role, "admin");
    assert.equal(accounts.user(alice.id)?.role, "admin");
    const bob = await accounts.createUser("bob", "bob-pass", "viewer");
    await accounts.deleteUser(bob.id);
    assert.equal(accounts.user(bob.id), undefined);

    // sqlite flush 为 no-op；关闭数据库后重开仍保留用户与会话
    await accounts.flush();
    const adminCookieBeforeReopen = adminLogin.cookie;
    db.close();
    db = new SqliteDatabase(dbPath);
    const reopened = new GatewayAccounts({
      dataDir: dir,
      database: db,
      admin: { username: "admin", password: "admin-pass" },
    });
    await reopened.init();
    assert.equal(reopened.users.hasOwner(), true);
    assert.equal(reopened.authenticate(adminCookieBeforeReopen)?.role, "owner");
    const reLogin = await reopened.login("admin", "admin-pass");
    assert.equal(reLogin.user.role, "owner");
    const aliceAgain = await reopened.login("alice", "new-pass");
    assert.equal(aliceAgain.user.role, "admin");
    assert.equal(reopened.user(alice.id)?.name, "alice");
  } finally {
    db?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("GatewayAccounts: SQLite 模式下 bootstrap 首个 owner", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-bootstrap-"));
  const db = new SqliteDatabase(":memory:");
  try {
    const accounts = new GatewayAccounts({ dataDir: dir, database: db });
    await accounts.init();
    const token = accounts.bootstrapTokenValue;
    assert.ok(token);
    const owner = await accounts.bootstrapOwner(token, "root", "pw1234");
    assert.equal(owner.role, "owner");
    assert.equal(accounts.bootstrapTokenValue, null);
    assert.equal(accounts.users.hasOwner(), true);
    const login = await accounts.login("root", "pw1234");
    assert.equal(login.user.id, owner.id);
    await assert.rejects(
      () => accounts.bootstrapOwner(token ?? "stale", "other", "pw1234"),
      /bootstrap/,
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteAuthUserStore: 失败次数与锁定跨重开保留", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-lockout-"));
  const dbPath = path.join(dir, "gateway.sqlite");
  let db: SqliteDatabase | undefined;
  try {
    db = new SqliteDatabase(dbPath);
    const store = new SqliteAuthUserStore(db, { lockout: { maxAttempts: 2, lockMs: 60_000 } });
    await store.load();
    const user = await store.createUser("Admin", "pw123", "owner");
    assert.equal(store.get(user.id)?.name, "Admin");
    assert.equal((await store.authenticate("admin", "bad")).reason, "BAD");
    assert.equal((await store.authenticate("admin", "bad")).reason, "LOCKED");
    assert.equal((await store.authenticate("admin", "pw123")).reason, "LOCKED");
    db.close();
    db = new SqliteDatabase(dbPath);
    const reopened = new SqliteAuthUserStore(db, { lockout: { maxAttempts: 2, lockMs: 60_000 } });
    await reopened.load();
    assert.equal((await reopened.authenticate("admin", "pw123")).reason, "LOCKED");
  } finally {
    db?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("legacy JSON auth import: 保留密码盐值与 session token", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-sqlite-import-auth-"));
  const db = new SqliteDatabase(":memory:");
  try {
    const users = new UserStore(dir);
    await users.load();
    const owner = await users.createUser("legacy", "legacy-pass", "owner");
    const sessions = new SessionStore(dir);
    await sessions.load();
    const session = await sessions.create(owner.id, 60_000);

    const result = importLegacyAuthJsonIfNeeded({ dataDir: dir, db });
    assert.deepEqual(result, { users: 1, sessions: 1, skipped: 0 });

    const accounts = new GatewayAccounts({ dataDir: dir, database: db });
    await accounts.init();
    assert.equal(accounts.users.hasOwner(), true);
    const login = await accounts.login("legacy", "legacy-pass");
    assert.equal(login.user.id, owner.id);
    assert.equal(accounts.authenticate(`hl_gw_session=${session.token}`)?.userId, owner.id);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
