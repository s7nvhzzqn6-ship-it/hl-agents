import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function start(dir: string) {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
}

test("节点凭证闭环：签发 → 实例列表 → 撤销；旧长轮询协议已移除", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-e2e-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    const ownerCookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.equal(login.status, 200);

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
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
