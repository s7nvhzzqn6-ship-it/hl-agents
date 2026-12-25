import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";
import { HostStore } from "../../packages/gateway/src/hosts.ts";

test("HostStore.cleanupUser: 删除 owner 时返回主电脑受影响的共享成员", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-cleanup-"));
  try {
    const accounts = new GatewayAccounts({ dataDir: dir });
    await accounts.init();
    const alice = await accounts.createUser("alice", "pw1234", "owner");
    const bob = await accounts.createUser("bob", "pw1234", "member");
    const hosts = new HostStore(dir, accounts);
    await hosts.load();
    const { host } = await hosts.registerHost(alice.id, { id: "alice-pc", name: "Alice PC", platform: "win32" });
    const invite = await hosts.invite(alice.id, host.id, { role: "member" });
    await hosts.acceptInvite(bob.id, invite.token);
    assert.equal(hosts.homeHostId(bob.id), host.id);

    const result = await hosts.cleanupUser(alice.id);
    assert.deepEqual(result.deletedHostIds, [host.id]);
    assert.deepEqual(result.affectedUserIds, [bob.id]);
    assert.equal(hosts.homeHostId(bob.id), undefined);
    assert.equal(hosts.listHosts(bob.id).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
