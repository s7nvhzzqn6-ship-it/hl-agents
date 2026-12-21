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

test("SSE 隔离：viewer 访问 owner 的 bot 事件端点返回 403", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-sse-iso-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");
    const login = async (u: string, p: string) => {
      const r = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: u, password: p }),
      });
      return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0] ?? "" };
    };
    const owner = await login("root", "rootpass");
    assert.equal(owner.status, 200);
    // owner 创建 viewer 用户与一个 bot
    await fetch(base + "/api/auth/users", {
      method: "POST", headers: { cookie: owner.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "viewer1", password: "vp", role: "viewer" }),
    });
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie: owner.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "SecretBot" }),
    });
    assert.equal(cr.status, 201);
    const bot = await cr.json() as { id: string };
    const viewer = await login("viewer1", "vp");
    assert.equal(viewer.status, 200);
    // viewer 访问 owner 的 bot SSE → 403
    const sse = await fetch(base + "/api/bots/" + bot.id + "/events", {
      headers: { cookie: viewer.cookie, Accept: "text/event-stream" },
    });
    assert.equal(sse.status, 403);
    // owner 自己可访问（SSE 连接建立后立即关闭）
    const ctrl = new AbortController();
    const ownerSse = await fetch(base + "/api/bots/" + bot.id + "/events", {
      headers: { cookie: owner.cookie, Accept: "text/event-stream" }, signal: ctrl.signal,
    });
    assert.equal(ownerSse.status, 200);
    ctrl.abort();
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
