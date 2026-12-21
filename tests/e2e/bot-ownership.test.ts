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

test("多用户隔离：每个用户只看自己的 bot，且不能访问别人的 bot", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-bot-iso-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");
    const login = async (name: string, pass: string): Promise<string> => {
      const r = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: name, password: pass }),
      });
      assert.equal(r.status, 200, name + " login failed");
      return r.headers.get("set-cookie")?.split(";")[0] ?? "";
    };
    const listBots = async (cookie: string): Promise<Array<{ id: string; name: string }>> => {
      const r = await fetch(base + "/api/bots", { headers: { cookie } });
      assert.equal(r.status, 200);
      return await r.json() as Array<{ id: string; name: string }>;
    };
    const createBot = async (cookie: string, name: string): Promise<string> => {
      const r = await fetch(base + "/api/bots", {
        method: "POST", headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      assert.equal(r.status, 201);
      return (await r.json() as { id: string }).id;
    };

    const ownerCookie = await login("root", "rootpass");
    const ownerBotId = await createBot(ownerCookie, "OwnerBot");
    assert.ok((await listBots(ownerCookie)).some((b) => b.id === ownerBotId));

    // owner 创建 member 用户
    const created = await fetch(base + "/api/auth/users", {
      method: "POST", headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "member1", password: "pass1", role: "member" }),
    });
    assert.equal(created.status, 201);
    const memberCookie = await login("member1", "pass1");

    // member 首次登录自动获得自己的主 bot（看不到 owner 的 bot）
    const memberBots = await listBots(memberCookie);
    assert.equal(memberBots.length, 1);
    assert.ok(memberBots[0].id.startsWith("main-"));
    assert.equal((memberBots[0] as { primary?: boolean }).primary, true);
    // member 访问 owner 的 bot 专属路由 → 403
    const denied = await fetch(base + "/api/bots/" + ownerBotId + "/settings", { headers: { cookie: memberCookie } });
    assert.equal(denied.status, 403);

    // member 建自己的 bot
    const memberBotId = await createBot(memberCookie, "MemberBot");
    const after = await listBots(memberCookie);
    assert.equal(after.length, 2);
    assert.ok(after.some((b) => b.id === memberBotId));
    assert.ok(after.some((b) => b.id.startsWith("main-")));
    assert.ok(!after.some((b) => b.id === ownerBotId));
    // member 可访问自己的 bot；owner 不能看到/访问 member 的 bot，只能看到自己的
    const allowed = await fetch(base + "/api/bots/" + memberBotId + "/settings", { headers: { cookie: memberCookie } });
    assert.notEqual(allowed.status, 403);
    const ownerBots = await listBots(ownerCookie);
    assert.ok(ownerBots.some((b) => b.id === ownerBotId));
    assert.ok(!ownerBots.some((b) => b.id === memberBotId));
    const ownerDenied = await fetch(base + "/api/bots/" + memberBotId + "/settings", { headers: { cookie: ownerCookie } });
    assert.equal(ownerDenied.status, 403);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});