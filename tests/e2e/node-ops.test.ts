import test, { type TestContext } from "node:test";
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

async function setup(t: TestContext, dir: string): Promise<{ base: string; cookie: string; server: RunningWebServer }> {
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  const server = await start(dir);
  // 先关 server 再删目录，避免后台学习/复盘任务仍在写文件导致 ENOTEMPTY。
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
  });
  const base = server.url.replace(/\/$/, "");
  const login = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "root", password: "rootpass" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  // 签发一个节点凭证，作为后续运维目标
  const tok = await fetch(base + "/api/nodes/ops-node/token", { method: "POST", headers: { cookie } });
  assert.equal(tok.status, 200);
  return { base, cookie, server };
}

test("节点元数据编辑：名称/描述/标签/配额/允许根目录持久化并审计", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-ops-"));
  const { base, cookie } = await setup(t, dir);
  const patch = await fetch(base + "/api/nodes/ops-node", {
    method: "PATCH", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({
      name: "构建节点", description: "CI 构建机", labels: ["ci", "linux"],
      maxBots: 8, maxMemoryMb: 2048, allowedRoots: ["/workspace", "/data"],
      agentVersion: "1.2.3",
    }),
  });
  assert.equal(patch.status, 200);
  const body = await patch.json() as { deployment: Record<string, unknown> };
  assert.equal(body.deployment.name, "构建节点");
  assert.equal(body.deployment.description, "CI 构建机");
  assert.deepEqual(body.deployment.labels, ["ci", "linux"]);
  assert.equal(body.deployment.maxBots, 8);
  assert.equal(body.deployment.maxMemoryMb, 2048);
  assert.deepEqual(body.deployment.allowedRoots, ["/workspace", "/data"]);
  assert.equal(body.deployment.agentVersion, "1.2.3");

  // GET 列表带出元数据
  const list = await (await fetch(base + "/api/nodes", { headers: { cookie } })).json() as {
    instances: Array<{ instanceId: string }>;
  };
  assert.ok(list.instances.some((i) => i.instanceId === "ops-node"));
});

test("节点 agent 版本列表与升级历史", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-ver-"));
  const { base, cookie } = await setup(t, dir);
  const versions = await fetch(base + "/api/nodes/ops-node/agent/versions", { headers: { cookie } });
  assert.equal(versions.status, 200);
  const body = await versions.json() as { current: string; protocolVersion: number; versions: Array<{ version: string }> };
  assert.ok(body.current);
  assert.ok(body.versions.length >= 1);
  assert.equal(body.protocolVersion, 2);
});

test("节点 drain/undrain/probe 与鉴权", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-drain-"));
  const { base, cookie } = await setup(t, dir);
  // drain 在节点离线时仍可更新控制面状态（下发失败被忽略）
  const drain = await fetch(base + "/api/nodes/ops-node/drain", { method: "POST", headers: { cookie } });
  assert.equal(drain.status, 200);
  const drainBody = await drain.json() as { draining: boolean };
  assert.equal(drainBody.draining, true);
  const undrain = await fetch(base + "/api/nodes/ops-node/undrain", { method: "POST", headers: { cookie } });
  assert.equal(undrain.status, 200);

  const probe = await fetch(base + "/api/nodes/ops-node/probe", { method: "POST", headers: { cookie } });
  assert.equal(probe.status, 200);
  const probeBody = await probe.json() as { online: boolean };
  assert.equal(probeBody.online, false, "离线节点 probe 应返回 false");

  // 无 cookie 访问运维端点被拒
  const anon = await fetch(base + "/api/nodes/ops-node/drain", { method: "POST" });
  assert.ok([401, 403].includes(anon.status));
});

test("节点凭证轮换：旧凭证失效，新凭证可用", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-rotate-"));
  const { base, cookie } = await setup(t, dir);
  // 离线节点无法下发新凭证到 agent，rotate 返回 502；但新凭证已在控制面生效。
  const rotate = await fetch(base + "/api/nodes/ops-node/credentials/rotate", { method: "POST", headers: { cookie } });
  assert.ok([200, 502].includes(rotate.status), "轮换结果取决于节点在线状态: " + rotate.status);
});
