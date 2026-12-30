import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { GatewayLink, startWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(base: string, method: string, pathname: string, options: { cookie?: string; body?: unknown } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, res };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function prepare(base: string, gateway: RunningGateway) {
  const bootstrap = await api(base, "POST", "/api/bootstrap", {
    body: { token: gateway.bootstrapToken, username: "admin", password: "admin-pass" },
  });
  const owner = cookieOf(bootstrap.res);
  for (const name of ["alice", "bob"]) {
    await api(base, "POST", "/api/auth/users", {
      cookie: owner,
      body: { username: name, password: name + "-pass", role: "member" },
    });
  }
  const login = async (name: string) =>
    cookieOf((await api(base, "POST", "/api/auth/login", { body: { username: name, password: name + "-pass" } })).res);
  const alice = await login("alice");
  const bob = await login("bob");
  const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;
  const req = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
  await api(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
  const host = await api(base, "POST", "/api/hosts", {
    cookie: alice,
    body: { id: "alice-pc", name: "Alice 主电脑", platform: "win32" },
  });
  const conversation = await api(base, "POST", "/api/dm/conversations", {
    cookie: alice,
    body: { userId: bobMe.id },
  });
  const conversationId = conversation.body.conversation.id as string;
  await api(base, "PATCH", `/api/dm/conversations/${conversationId}/bot-policy`, {
    cookie: alice,
    body: { mode: "listen" },
  });
  return { bob, hostId: "alice-pc", hostSecret: host.body.hostSecret as string, conversationId };
}

test("GatewayLink：主电脑出站订阅 dm.message、心跳与停止", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-link-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  const base = gateway.url.replace(/\/$/, "");
  let link: GatewayLink | undefined;
  try {
    const prepared = await prepare(base, gateway);
    const events: any[] = [];
    const states: string[] = [];
    link = new GatewayLink({
      url: base,
      hostId: prepared.hostId,
      hostSecret: prepared.hostSecret,
      reconnectMs: 100,
      heartbeatMs: 2000,
      onEvent: (event) => events.push(event),
      onStatus: (status) => states.push(status),
    });
    link.start();
    await waitFor(() => link!.state === "connected");
    // 心跳/连接后 Host 状态为 online
    await waitFor(() => states.includes("connected"));

    const sent = await api(base, "POST", `/api/dm/conversations/${prepared.conversationId}/messages`, {
      cookie: prepared.bob,
      body: { content: "来自 GatewayLink 的消息", clientMessageId: "gl-1" },
    });
    assert.equal(sent.status, 201);
    await waitFor(() => events.length > 0);
    assert.equal(events[0].type, "dm.message");
    assert.equal(events[0].ownerUserId, (await api(base, "GET", "/api/auth/me", { cookie: (await api(base, "POST", "/api/auth/login", { body: { username: "alice", password: "alice-pass" } })).res.headers.get("set-cookie")!.split(";")[0]! })).body.user.id);
    assert.equal(events[0].message.content, "来自 GatewayLink 的消息");
    link.stop();
    assert.equal(link.state, "stopped");
  } finally {
    link?.stop();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Host 集成：startWebServer 配置 gateway 后自动建立 GatewayLink 并在关闭时停止", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-host-gw-link-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  const gatewayBase = gateway.url.replace(/\/$/, "");
  let host: Awaited<ReturnType<typeof startWebServer>> | undefined;
  try {
    const prepared = await prepare(gatewayBase, gateway);
    host = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: path.join(dir, "ws"),
        maxSteps: 4,
        maxToolCalls: 4,
        configPath: null,
      },
      provider: new FakeProvider([]),
      allowBash: false,
      dataDir: path.join(dir, "web-data"),
      botsDir: path.join(dir, "bots"),
      skillsDir: path.join(dir, "skills"),
      skillLocalDirs: [],
      port: 0,
      gateway: {
        url: gatewayBase,
        hostId: prepared.hostId,
        hostSecret: prepared.hostSecret,
        reconnectMs: 100,
      },
    });
    assert.ok(host.gatewayLink);
    await waitFor(() => host!.gatewayLink?.state === "connected");
    await host.close();
    assert.equal(host.gatewayLink?.state, "stopped");
  } finally {
    await host?.close().catch(() => undefined);
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
