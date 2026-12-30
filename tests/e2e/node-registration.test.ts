import { test } from "vitest";
import assert from "node:assert/strict";
import { createTestHost } from "../fixtures/test-host.ts";

test("节点凭证闭环：签发 → 实例列表 → 撤销；旧长轮询协议已移除", async () => {
  const host = await createTestHost();
  const base = host.baseUrl;
  const ownerCookie = host.cookie;

  const tok = await fetch(base + "/api/nodes/node-1/token", { method: "POST", headers: { cookie: ownerCookie } });
  assert.equal(tok.status, 200);
  const { token } = await tok.json() as { token: string };
  assert.ok(token);

  // 旧协议端点不再存在：结果回投不能向任意 Bot 注入事件。
  for (const endpoint of ["/api/nodes/hello", "/api/nodes/node-1/poll", "/api/nodes/node-1/result"]) {
    const res = await fetch(base + endpoint, {
      method: "POST", headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ instanceId: "node-1", credential: token, result: { taskId: "t1", botId: "main", events: [] } }),
    });
    assert.equal(res.status, 404, endpoint + " should be removed");
  }

  let res = await fetch(base + "/api/nodes", { headers: { cookie: ownerCookie } });
  assert.equal(res.status, 200);
  const nodes = await res.json() as { instances: Array<{ instanceId: string; online: boolean }> };
  assert.ok(nodes.instances.some((n) => n.instanceId === "node-1" && !n.online));

  const revoked = await fetch(base + "/api/nodes/node-1/token", { method: "DELETE", headers: { cookie: ownerCookie } });
  assert.equal(revoked.status, 200);
  res = await fetch(base + "/api/nodes", { headers: { cookie: ownerCookie } });
  const after = await res.json() as { instances: Array<{ instanceId: string }> };
  assert.ok(!after.instances.some((n) => n.instanceId === "node-1"));
});
