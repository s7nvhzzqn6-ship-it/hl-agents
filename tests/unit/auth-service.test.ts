import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Auth } from "../../packages/host/src/auth.ts";

test("AuthService: 当前 token 模式下 authenticate 返回 anonymous owner", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-authsvc-"));
  try {
    const auth = new Auth({ dataDir: dir });
    await auth.init();
    assert.equal(auth.authenticate(undefined), null);
    assert.equal(auth.authenticate("hl_web=wrong"), null);
    const principal = auth.authenticate(auth.cookieHeader().split(";")[0]);
    assert.deepEqual(principal, { kind: "anonymous", userId: "owner" });
    assert.equal(auth.authorize(principal, "user:manage"), true);
    assert.equal(auth.authorize(null, "user:manage"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AuthService: cookie/host/origin 判定保持原语义", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-authsvc-"));
  try {
    const auth = new Auth({ dataDir: dir, extraHosts: ["example.com"] });
    await auth.init();
    const cookie = auth.cookieHeader().split(";")[0];
    assert.equal(auth.isAuthorized(cookie), true);
    assert.equal(auth.hostAllowed("127.0.0.1:8787"), true);
    assert.equal(auth.hostAllowed("evil.com"), false);
    assert.equal(auth.originAllowed("https://example.com"), true);
    assert.equal(auth.originAllowed(undefined), true);
    const pairing = auth.issuePairing();
    assert.equal(auth.verifyBootstrap(pairing.token), true);
    assert.equal(auth.verifyBootstrap(pairing.token), true); // 60s 重放容忍
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
