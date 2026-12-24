import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionStore, UserStore } from "@hl/domain-auth";
import { Auth } from "../../packages/host/src/auth.ts";
import { AccountAuthService } from "../../packages/host/src/account-auth.ts";
import { PushService } from "../../packages/host/src/push.ts";

test("push service: 生成 VAPID、校验并持久化订阅、按用户退订", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-push-"));
  try {
    const push = new PushService({ dataDir: dir });
    await push.init();
    const key = push.publicKey();
    assert.ok(key.length > 40, "应生成 VAPID 公钥");
    assert.equal(push.status("u1").subscriptionCount, 0);

    const endpoint = "https://push.example.test/device-1";
    const subscription = {
      endpoint,
      keys: {
        p256dh: "BOr6fS3l9Rk8m6V8n9Q7w5T2y1U4iO0pA3sD5fG7hJ9kL2mN4pQ6rS8tU0vW2xY4z",
        auth: "5fG7hJ9kL2mN4pQ6rS8tU0",
      },
    };
    await assert.rejects(
      () => push.subscribe("u1", { endpoint: "http://insecure.test/x", keys: subscription.keys }),
      /INVALID_PUSH_SUBSCRIPTION/,
    );
    let status = await push.subscribe("u1", subscription, "iPhone");
    assert.equal(status.subscriptionCount, 1);
    assert.equal(push.status("u2").subscriptionCount, 0);

    // 重新加载后订阅仍在
    const reloaded = new PushService({ dataDir: dir });
    await reloaded.init();
    assert.equal(reloaded.publicKey(), key);
    assert.equal(reloaded.status("u1").subscriptionCount, 1);

    // 其他用户不能退订该订阅
    status = await reloaded.unsubscribe("u2", endpoint);
    assert.equal(status.subscriptionCount, 0);
    assert.equal(reloaded.status("u1").subscriptionCount, 1);
    status = await reloaded.unsubscribe("u1", endpoint);
    assert.equal(status.subscriptionCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("account auth: HTTPS publicUrl 下 Session cookie 带 Secure，登出清除同样带 Secure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-secure-cookie-"));
  try {
    const token = new Auth({ dataDir: dir });
    await token.init();
    const users = new UserStore(dir);
    const sessions = new SessionStore(dir);
    const auth = new AccountAuthService({
      token,
      users,
      sessions,
      secure: () => true,
    });
    await auth.init();
    await auth.users.createUser("admin", "s3cret-pass", "owner");
    const result = await auth.login("admin", "s3cret-pass");
    assert.ok(!("reason" in result));
    assert.match(result.cookie, /; Secure/);
    assert.match(result.cookie, /HttpOnly/);
    assert.match(auth.logoutCookie(), /Max-Age=0; Secure/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
