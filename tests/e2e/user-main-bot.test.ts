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

test("新用户首次登录自动获得专属主 bot，且只看到自己的", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-mainbot-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");
    const login = async (n: string, p: string): Promise<string> => {
      const r = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: n, password: p }),
      });
      assert.equal(r.status, 200);
      return r.headers.get("set-cookie")?.split(";")[0] ?? "";
    };
    const list = async (c: string): Promise<Array<{ id: string; name: string }>> => {
      const r = await fetch(base + "/api/bots", { headers: { cookie: c } });
      assert.equal(r.status, 200);
      return await r.json() as Array<{ id: string; name: string }>;
    };
    const ownerCookie = await login("root", "rootpass");
    const ownerBots = await list(ownerCookie);
    const ownerIds = new Set(ownerBots.map((b) => b.id));

    // 新建 member 用户
    const cr = await fetch(base + "/api/auth/users", {
      method: "POST", headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "alice", password: "pass", role: "member" }),
    });
    assert.equal(cr.status, 201);
    const aliceCookie = await login("alice", "pass");

    // 首次列表自动创建主 bot
    const aliceBots = await list(aliceCookie);
    assert.equal(aliceBots.length, 1);
    assert.ok(aliceBots[0].id.startsWith("main-"));
    assert.equal((aliceBots[0] as { primary?: boolean }).primary, true);
    assert.ok(!ownerIds.has(aliceBots[0].id));
    // 再次列表不重复创建
    const again = await list(aliceCookie);
    assert.equal(again.length, 1);
    assert.equal(again[0].id, aliceBots[0].id);
    // owner 可见全部（含 alice 的主 bot）——这是 owner 角色的设计
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});