import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostEvent, Principal } from "@hl/contracts";
import { canAccessBot, canReceiveHostEvent, roleAtLeast } from "../../packages/host/src/visibility.ts";

test("canAccessBot: anonymous 全放行，未认证拒绝", () => {
  assert.equal(canAccessBot(undefined, null), false);
  assert.equal(canAccessBot("u1", { kind: "anonymous" }), true);
  assert.equal(canAccessBot("u1", { kind: "node" }), true);
});

test("canAccessBot: user 严格按 ownerUserId 隔离", () => {
  assert.equal(canAccessBot("u1", { kind: "user", userId: "u1", role: "member" }), true);
  assert.equal(canAccessBot("u2", { kind: "user", userId: "u1", role: "member" }), false);
  // 旧 bot 无 ownerUserId：归 owner 角色（历史数据）
  assert.equal(canAccessBot(undefined, { kind: "user", userId: "u1", role: "owner" }), true);
  assert.equal(canAccessBot(undefined, { kind: "user", userId: "u1", role: "viewer" }), false);
  // owner/admin 也不能看到其他用户名下的 bot
  assert.equal(canAccessBot("u2", { kind: "user", userId: "admin1", role: "admin" }), false);
  assert.equal(canAccessBot("u2", { kind: "user", userId: "owner1", role: "owner" }), false);
});

test("canAccessBot: 全局 admin 可进入任意电脑查看所有 Bot", () => {
  const globalAdmin: Principal = { kind: "user", userId: "u1", role: "owner", globalAdmin: true };
  assert.equal(canAccessBot("u2", globalAdmin), true);
  assert.equal(canAccessBot(undefined, globalAdmin), true);
});

test("canReceiveHostEvent: viewer/member 收不到管理类事件", () => {
  const userEvent: HostEvent = { type: "bot.changed", id: "b1", action: "updated" };
  const adminEvent = { type: "user.changed", action: "created" } as unknown as HostEvent;
  const viewer: Principal = { kind: "user", userId: "v1", role: "viewer" };
  const owner: Principal = { kind: "user", userId: "o1", role: "owner" };
  // member/viewer 只收明确归属到自己可见 Bot 的事件
  assert.equal(canReceiveHostEvent(viewer, userEvent), false);
  assert.equal(canReceiveHostEvent(viewer, userEvent, new Set(["b1"])), true);
  assert.equal(canReceiveHostEvent(viewer, userEvent, new Set(["b2"])), false);
  assert.equal(canReceiveHostEvent(viewer, adminEvent), false);
  assert.equal(canReceiveHostEvent(owner, adminEvent), true);
  assert.equal(canReceiveHostEvent({ kind: "anonymous" }, adminEvent), true);
});

test("roleAtLeast: 角色等级", () => {
  assert.equal(roleAtLeast("owner", "admin"), true);
  assert.equal(roleAtLeast("admin", "admin"), true);
  assert.equal(roleAtLeast("member", "admin"), false);
  assert.equal(roleAtLeast(undefined, "viewer"), true);
});