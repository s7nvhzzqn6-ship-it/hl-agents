import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { NodeDeployer } from "../../packages/host/src/node-deployer.ts";

async function start(dir: string, endpoint: string) {
  const fakeDeployer = {
    deploy: async (t: { botId: string; instanceId: string; port: number }) => ({
      ok: true, botId: t.botId, instanceId: t.instanceId,
      remoteHome: "/x", remoteHost: "127.0.0.1",
      endpoint, started: true,
    }),
  } as unknown as NodeDeployer;
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    nodeDeployer: fakeDeployer,
  });
}

/** 新版 HTTP worker：远端 turn 后对话必须落盘，刷新仍可见 */
test("远端 HTTP worker：turn 输出写入会话记录", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-turn-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  let worker: http.Server | undefined;
  try {
    // 模拟远端 worker：/health 在线，/invoke 返回命令输出
    worker = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, instanceId: "node-http", template: { id: "full", name: "全功能", capabilities: ["tools"] } }));
        return;
      }
      if (url.pathname === "/invoke" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const input = JSON.parse(raw || "{}") as { input?: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, text: "remote echo: " + (input.input ?? ""), events: [{ type: "text", delta: "remote echo: " + (input.input ?? "") }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => worker!.listen(0, "127.0.0.1", resolve));
    const addr = worker.address() as { port: number };
    const endpoint = "http://127.0.0.1:" + addr.port;

    server = await start(dir, endpoint);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteHttpBot" }),
    });
    const bot = await cr.json() as { id: string };
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-http", port: addr.port }),
    });
    assert.equal(dep.status, 200);

    const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "hello", clientTurnId: "ct-http-1" }),
    });
    assert.equal(turn.status, 202);
    const turnData = await turn.json() as { remote?: boolean; turnId: string };
    assert.equal(turnData.remote, true);

    const conv = await fetch(base + "/api/bots/" + bot.id + "/conversation?limit=20", { headers: { cookie } });
    assert.equal(conv.status, 200);
    const snapshot = await conv.json() as { turns: Array<{ id: string; status: string; user: { content: string }; assistant?: { content: string } }> };
    const saved = snapshot.turns.find((t) => t.id === turnData.turnId);
    assert.ok(saved, "远端 turn 应写入会话记录");
    assert.equal(saved!.user.content, "hello");
    assert.ok(saved!.assistant?.content.includes("remote echo: hello"));
    assert.equal(saved!.status, "done");
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    if (worker) await new Promise<void>((resolve) => worker!.close(() => resolve()));
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** 设置页/聊天区改模型后，远端实例记录的模型同步更新，/invoke 按新模型调用 */
test("远端 Bot 改模型：即时同步到实例并用于 /invoke", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-model-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  let worker: http.Server | undefined;
  const seenModels: string[] = [];
  try {
    worker = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, instanceId: "node-http" }));
        return;
      }
      if (url.pathname === "/invoke" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const input = JSON.parse(raw || "{}") as { provider?: { model?: string } };
        seenModels.push(input.provider?.model ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, text: "ok", events: [{ type: "text", delta: "ok" }] }));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => worker!.listen(0, "127.0.0.1", resolve));
    const addr = worker.address() as { port: number };
    server = await start(dir, "http://127.0.0.1:" + addr.port);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const headers = { cookie, "content-type": "application/json" };

    // 模型池加第二个模型
    const settings = await (await fetch(base + "/api/settings", { headers: { cookie } })).json() as { models: Array<Record<string, unknown>> };
    const patchSettings = await fetch(base + "/api/settings", {
      method: "PATCH", headers,
      body: JSON.stringify({ models: [...settings.models, { name: "fake-2", provider: "deepseek", model: "fake-2", baseUrl: "http://fake2" }] }),
    });
    assert.equal(patchSettings.status, 200);

    // 建 bot 并部署到远端实例
    const bot = await (await fetch(base + "/api/bots", {
      method: "POST", headers, body: JSON.stringify({ name: "RemoteModelBot" }),
    })).json() as { id: string };
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers,
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-http", port: addr.port, modelName: "fake" }),
    });
    assert.equal(dep.status, 200);

    // 改模型
    const patched = await fetch(base + "/api/bots/" + bot.id + "/settings", {
      method: "PATCH", headers, body: JSON.stringify({ model: "fake-2" }),
    });
    assert.equal(patched.status, 200);

    // 发消息：worker 应收到新模型 fake-2
    const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers, body: JSON.stringify({ input: "hello", clientTurnId: "ct-model-1" }),
    });
    assert.equal(turn.status, 202);
    assert.deepEqual(seenModels, ["fake-2"]);

    // 实例记录里的模型也已写回
    const nodes = await (await fetch(base + "/api/nodes", { headers: { cookie } })).json() as {
      instances: Array<{ instanceId: string; modelName?: string }>;
    };
    assert.equal(nodes.instances.find((i) => i.instanceId === "node-http")?.modelName, "fake-2");
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    if (worker) await new Promise<void>((resolve) => worker!.close(() => resolve()));
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** 远端超时：消息落盘为失败 turn 并显示超时信息，不吞消息、不返回 502 */
test("远端超时：对话里保留消息并显示超时，返回 202 failed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-remote-timeout-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  const prevTimeout = process.env.HL_REMOTE_INVOKE_TIMEOUT_MS;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  process.env.HL_REMOTE_INVOKE_TIMEOUT_MS = "150";
  let server: RunningWebServer | undefined;
  let worker: http.Server | undefined;
  try {
    worker = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, instanceId: "node-http" }));
        return;
      }
      if (url.pathname === "/invoke" && req.method === "POST") {
        // 故意不响应，触发控制面超时
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => worker!.listen(0, "127.0.0.1", resolve));
    const addr = worker.address() as { port: number };
    server = await start(dir, "http://127.0.0.1:" + addr.port);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const headers = { cookie, "content-type": "application/json" };
    const bot = await (await fetch(base + "/api/bots", {
      method: "POST", headers, body: JSON.stringify({ name: "TimeoutBot" }),
    })).json() as { id: string };
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers,
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-http", port: addr.port }),
    });
    assert.equal(dep.status, 200);

    const turn = await fetch(base + "/api/bots/" + bot.id + "/turns", {
      method: "POST", headers,
      body: JSON.stringify({ input: "这条消息不能丢", clientTurnId: "ct-timeout-1" }),
    });
    assert.equal(turn.status, 202, "超时仍返回 202，由对话展示失败");
    const data = await turn.json() as { failed?: boolean; turnId: string };
    assert.equal(data.failed, true);

    const conv = await (await fetch(base + "/api/bots/" + bot.id + "/conversation?limit=20", { headers: { cookie } })).json() as {
      turns: Array<{ id: string; status: string; user: { content: string }; assistant?: { content: string } }>;
    };
    const saved = conv.turns.find((t) => t.id === data.turnId);
    assert.ok(saved, "超时的 turn 必须落盘");
    assert.equal(saved!.user.content, "这条消息不能丢", "用户消息不能丢");
    assert.equal(saved!.status, "failed");
    assert.ok(saved!.assistant?.content.includes("超时"), "助手消息应显示超时信息");
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    if (prevTimeout === undefined) delete process.env.HL_REMOTE_INVOKE_TIMEOUT_MS; else process.env.HL_REMOTE_INVOKE_TIMEOUT_MS = prevTimeout;
    if (worker) await new Promise<void>((resolve) => worker!.close(() => resolve()));
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
