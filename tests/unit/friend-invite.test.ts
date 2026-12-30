import { test } from "vitest";
import assert from "node:assert/strict";
import { buildFriendInvitePayload, extractFriendInviteToken } from "../../packages/client/src/core/friend-invite.ts";
import { isGlobalAdminUser } from "@hl/contracts";

test("好友二维码内容：生成与解析邀请 token", () => {
  const token = "a".repeat(48);
  const payload = buildFriendInvitePayload(token);
  assert.equal(payload, `hl-agents://friend-invite/${token}`);
  assert.equal(extractFriendInviteToken(payload), token);
  assert.equal(extractFriendInviteToken(`  ${payload}  `), token);
  assert.equal(extractFriendInviteToken(token), token);
  assert.equal(extractFriendInviteToken(`https://gateway.example/?friend_invite=${token}`), token);
  assert.equal(extractFriendInviteToken(`https://gateway.example/friend-invite/${token}`), token);
  assert.equal(extractFriendInviteToken("hl-agents://friend-invite/short"), null);
  assert.equal(extractFriendInviteToken("https://example.com/not-an-invite"), null);
  assert.equal(extractFriendInviteToken(""), null);
});

test("全局 admin 判定：仅用户名为 admin 且角色为 owner/admin", () => {
  assert.equal(isGlobalAdminUser({ name: "admin", role: "owner" }), true);
  assert.equal(isGlobalAdminUser({ name: "Admin", role: "admin" }), true);
  assert.equal(isGlobalAdminUser({ name: "alice", role: "admin" }), false);
  assert.equal(isGlobalAdminUser({ name: "admin", role: "member" }), false);
  assert.equal(isGlobalAdminUser(null), false);
});
