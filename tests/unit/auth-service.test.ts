import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountAuthService } from "../../packages/host/src/account-auth.ts";

test("本地设备模式：无需本地账号，自动为本机 owner；host/origin 白名单生效", async () => {
  const auth = new AccountAuthService({ allowedHosts: ["example.com"] });
  await auth.init();
  assert.equal(auth.gatewayMode, false);
  assert.deepEqual(auth.authenticate(undefined), { kind: "anonymous", userId: "local-owner", role: "owner" });
  assert.equal(auth.isAuthorized(undefined), true);
  assert.equal(auth.authorize(auth.authenticate(undefined), "user:manage"), true);
  assert.equal(auth.authorize(null, "user:manage"), false);
  assert.equal(auth.hostAllowed("127.0.0.1:8787"), true);
  assert.equal(auth.hostAllowed("evil.com"), false);
  assert.equal(auth.originAllowed("https://example.com"), true);
  assert.equal(auth.originAllowed("https://evil.com"), false);
  assert.equal(auth.originAllowed(undefined), true);
});
