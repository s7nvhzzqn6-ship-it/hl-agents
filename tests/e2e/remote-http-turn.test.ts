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
