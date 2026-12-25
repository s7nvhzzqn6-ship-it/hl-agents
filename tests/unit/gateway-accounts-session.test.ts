import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";

test("GatewayAccounts: 活跃会话滑动续期，最小间隔内不重复续期", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-accounts-"));
  try {
    const accounts = new GatewayAccounts({ dataDir: dir, sessionTtlMs: 60_000 });
    await accounts.init();
    await accounts.createUser("alice", "pw1234", "owner");
    const login = await accounts.login("alice", "pw1234");
    assert.match(login.cookie, /^hl_gw_session=/);
    const renewed = await accounts.renewSession(login.cookie, 0);
    assert.ok(renewed && renewed.includes("hl_gw_session="));
    assert.match(renewed, /Max-Age=60/);
    // 12 小时内再次访问不重复写盘 / 下发 Set-Cookie
    const throttled = await accounts.renewSession(login.cookie, 12 * 60 * 60 * 1000);
    assert.equal(throttled, null);
    // 无效会话不续期
    assert.equal(await accounts.renewSession("hl_gw_session=bogus", 0), null);
    assert.equal(await accounts.renewSession(undefined, 0), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
