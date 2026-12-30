import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GatewayAccounts } from "../../packages/gateway/src/accounts.ts";
import { HostStore } from "../../packages/gateway/src/hosts.ts";

test("HostStore: 心跳刷新存活时间，超时后转为离线且不被单次心跳误判在线", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-host-hb-"));
  try {
    const accounts = new GatewayAccounts({ dataDir: dir });
    await accounts.init();
    const user = await accounts.createUser("alice", "pw1234", "owner");
    const hosts = new HostStore(dir, accounts);
    await hosts.load();
    const { host, hostSecret } = await hosts.registerHost(user.id, {
      id: "alice-pc",
      name: "Alice 的电脑",
      platform: "darwin",
    });

    const t0 = Date.now();
    await hosts.heartbeat(host.id, hostSecret, [{ id: "main", name: "hl" }]);
    assert.equal(hosts.isHeartbeatFresh(host.id, t0 + 500, 1000), true);
    assert.equal(hosts.isHeartbeatFresh(host.id, t0 + 1500, 1000), false);

    // 心跳上报的传输能力摘要：暴露到主机列表用于管理台展示 P2P / Transport v2 支持情况
    await hosts.heartbeat(host.id, hostSecret, undefined, undefined, {
      transport: { versions: [1, 2], p2p: true },
      channels: ["http", "sse", "ws", "agent"],
    });
    assert.deepEqual(hosts.adminList()[0]!.transport, {
      versions: [1, 2],
      p2p: true,
      channels: ["http", "sse", "ws", "agent"],
    });
    assert.deepEqual(hosts.listHosts(user.id)[0]!.transport, {
      versions: [1, 2],
      p2p: true,
      channels: ["http", "sse", "ws", "agent"],
    });
    // 非法能力摘要被忽略，保留上一次有效值
    await hosts.heartbeat(host.id, hostSecret, undefined, undefined, { transport: { versions: "bad", p2p: false } });
    assert.equal(hosts.adminList()[0]!.transport?.p2p, true);

    // 心跳超时：online 记录转为 offline，并保留最后在线时间
    const before = hosts.adminList()[0]!;
    assert.equal(before.status, "online");
    assert.deepEqual(await hosts.expireStaleHosts(t0 + 1500, 1000), [host.id]);
    const after = hosts.adminList()[0]!;
    assert.equal(after.status, "offline");
    assert.equal(after.lastSeenAt, before.lastSeenAt);
    assert.deepEqual(await hosts.expireStaleHosts(t0 + 5000, 1000), []);

    // 单独心跳不应把离线 Host 复活；只有真实隧道连接才置为 online
    await hosts.heartbeat(host.id, hostSecret);
    assert.equal(hosts.adminList()[0]!.status, "offline");
    await hosts.setPresence(host.id, true);
    assert.equal(hosts.adminList()[0]!.status, "online");
    await hosts.setPresence(host.id, false);
    assert.equal(hosts.adminList()[0]!.status, "offline");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
