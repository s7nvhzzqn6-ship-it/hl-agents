import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostEvent, Principal } from "@hl/contracts";
import { canAccessBot, canReceiveHostEvent, roleAtLeast } from "../../packages/host/src/visibility.ts";

test("canAccessBot: anonymous 全放行，未认证拒绝", () => {
  assert.equal(canAccessBot(undefined, null), false);
  assert.equal(canAccessBot("u1", { kind: "anonymous" }), true);
  assert.equal(canAccessBot("u1", { kind: "node" }), true);
});

test("canAccessBot: user 按 ownerUserId 与角色", () => {
  assert.equal(canAccessBot("u1", { kind: "user", userId: "u1", role: "member" }), true);
  assert.equal(canAccessBot("u2", { kind: "user", userId: "u1", role: "member" }), false);
  assert.equal(canAccessBot(undefined, { kind: "user", userId: "u1", role: "owner" }), true);
  assert.equal(canAccessBot(undefined, { kind: "user", userId: "u1", role: "viewer" }), false);
  assert.equal(canAccessBot("u2", { kind: "user", userId: "admin1", role: "admin" }), true);
});

test("canReceiveHostEvent: viewer/member 收不到管理类事件", () => {
  const userEvent: HostEvent = { type: "bot.changed", id: "b1", action: "updated" };
  const adminEvent: HostEvent = { type: "user.changed", action: "created" } as HostEvent;
  const viewer: Principal = { kind: "user", userId: "v1", role: "viewer" };
  const owner: Principal = { kind: "user", userId: "o1", role: "owner" };
  assert.equal(canReceiveHostEvent(viewer, userEvent), true);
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
