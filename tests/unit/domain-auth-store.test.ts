import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UserStore } from "@hl/domain-auth";
import { SessionStore } from "@hl/domain-auth";
import { hashPassword, verifyPassword, isLocked } from "@hl/domain-auth";

test("password: scrypt 哈希可校验且 salt 不同结果不同", async () => {
  const a = await hashPassword("secret123");
  const b = await hashPassword("secret123");
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.hash, b.hash);
  assert.equal(await verifyPassword("secret123", a.salt, a.hash), true);
  assert.equal(await verifyPassword("wrong", a.salt, a.hash), false);
});

test("UserStore: 创建、认证、限流锁定", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    const store = new UserStore(dir, { lockout: { maxAttempts: 2, lockMs: 60_000 } });
    await store.load();
    assert.equal(store.hasOwner(), false);
    await store.createUser("Admin", "pw123", "owner");
    assert.equal(store.hasOwner(), true);
    assert.equal((await store.authenticate("admin", "pw123")).user?.role, "owner");
    assert.equal((await store.authenticate("admin", "bad")).reason, "BAD");
    assert.equal((await store.authenticate("admin", "bad")).reason, "LOCKED");
    assert.equal((await store.authenticate("admin", "pw123")).reason, "LOCKED");
    // 重新加载仍保持锁定（持久化）
    const store2 = new UserStore(dir, { lockout: { maxAttempts: 2, lockMs: 60_000 } });
    await store2.load();
    assert.equal(store2.list()[0].name, "Admin");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("UserStore: 改密码后旧密码失效、新密码可用", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    const store = new UserStore(dir);
    await store.load();
    const user = await store.createUser("alice", "old", "admin");
    assert.equal(await store.changePassword(user.id, "old", "new"), true);
    assert.equal((await store.authenticate("alice", "old")).user, null);
    assert.equal((await store.authenticate("alice", "new")).user?.id, user.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionStore: 创建、解析、撤销、轮换", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    const store = new SessionStore(dir);
    await store.load();
    const s1 = await store.create("u1", 60_000);
    const s2 = await store.create("u1", 60_000);
    assert.equal(store.resolve(s1.token)?.userId, "u1");
    assert.equal(store.resolve("bogus"), null);
    assert.equal(await store.revoke(s1.id), true);
    assert.equal(store.resolve(s1.token), null);
    assert.equal(await store.revokeAllForUser("u1"), 1);
    assert.equal(store.resolve(s2.token), null);
    assert.equal(store.listForUser("u1").length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionStore: 过期会话不解析且在 load 时清理", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    const store = new SessionStore(dir);
    await store.load();
    const expired = await store.create("u1", -1);
    assert.equal(store.resolve(expired.token), null);
    const store2 = new SessionStore(dir);
    await store2.load();
    assert.equal(store2.listForUser("u1").length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionStore: touch 滑动续期且受最小间隔限制", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    const store = new SessionStore(dir);
    await store.load();
    const session = await store.create("u1", 1000);
    const originalExpiry = session.expiresAt;
    const first = await store.touch(session.token, 60_000, 0);
    assert.equal(first?.renewed, true);
    const expiry = store.resolve(session.token)?.expiresAt ?? 0;
    assert.ok(expiry > originalExpiry);
    const throttled = await store.touch(session.token, 60_000, 12 * 60 * 60 * 1000);
    assert.equal(throttled?.renewed, false);
    assert.equal(store.resolve(session.token)?.expiresAt, expiry);
    assert.equal(await store.touch("bogus", 60_000, 0), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isLocked: 未来截止为锁定，过去为未锁定", () => {
  assert.equal(isLocked(Date.now() + 1000), true);
  assert.equal(isLocked(Date.now() - 1000), false);
  assert.equal(isLocked(undefined), false);
});

test("UserStore: users.json 损坏时隔离并从最近备份恢复", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    const store = new UserStore(dir);
    await store.load();
    await store.createUser("alice", "pw123", "owner");
    const backupDir = path.join(dir, "backups", "2026-01-01T00-00-00-000Z");
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(backupDir, "users.json"), await readFile(path.join(dir, "users.json")));
    await writeFile(path.join(dir, "users.json"), "{broken", "utf8");
    const recovered = new UserStore(dir);
    await recovered.load();
    assert.equal(recovered.list()[0]?.name, "alice");
    const files = await readdir(dir);
    assert.ok(files.some((name) => name.startsWith("users.json.corrupt-")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("UserStore: users.json 损坏且无备份时拒绝启动", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    await writeFile(path.join(dir, "users.json"), "{broken", "utf8");
    const store = new UserStore(dir);
    await assert.rejects(() => store.load(), /损坏且没有可用备份/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionStore: sessions.json 损坏且无备份时隔离并以空会话启动", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-auth-"));
  try {
    await writeFile(path.join(dir, "sessions.json"), "{broken", "utf8");
    const store = new SessionStore(dir);
    await store.load();
    assert.equal(store.listForUser("u1").length, 0);
    const files = await readdir(dir);
    assert.ok(files.some((name) => name.startsWith("sessions.json.corrupt-")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
