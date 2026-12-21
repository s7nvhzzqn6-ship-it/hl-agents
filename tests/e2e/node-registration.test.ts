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

test("节点注册闭环：签发凭证 → hello → poll → result", async () => {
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

    // 签发节点凭证
    const tok = await fetch(base + "/api/nodes/node-1/token", { method: "POST", headers: { cookie: ownerCookie } });
    assert.equal(tok.status, 200);
    const { token } = await tok.json() as { token: string };
    assert.ok(token);

    // 错误凭证 hello → 401
    let res = await fetch(base + "/api/nodes/hello", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-1", role: "bot-node", capabilities: { version: 1, capabilities: [] }, credential: "wrong" }),
    });
    assert.equal(res.status, 401);

    // 正确凭证 hello → 200
    res = await fetch(base + "/api/nodes/hello", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-1", role: "bot-node", capabilities: { version: 1, capabilities: [{ id: "computer", kind: "computer", names: ["computer_use"] }] }, credential: token }),
    });
    assert.equal(res.status, 200);

    // poll 任务（空队列）
    res = await fetch(base + "/api/nodes/node-1/poll", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: token, after: 0 }),
    });
    assert.equal(res.status, 200);
    const poll = await res.json() as { tasks: unknown[]; nextCursor: number };
    assert.equal(poll.tasks.length, 0);

    // result 回投
    res = await fetch(base + "/api/nodes/node-1/result", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential: token, result: { taskId: "t1", botId: "main", ok: true, events: [] } }),
    });
    assert.equal(res.status, 200);

    // 节点列表
    res = await fetch(base + "/api/nodes", { headers: { cookie: ownerCookie } });
    assert.equal(res.status, 200);
    const nodes = await res.json() as { nodes: Array<{ instanceId: string; online: boolean }> };
    assert.ok(nodes.nodes.some((n) => n.instanceId === "node-1"));
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
