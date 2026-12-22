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
    provider: new FakeProvider([[{ type: "text", delta: "ok" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
}

test("同一 Bot 并发提交相同 clientTurnId 只执行一次", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-turn-concurrency-"));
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
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const bots = await fetch(base + "/api/bots", { headers: { cookie } });
    const list = await bots.json() as Array<{ id: string }>;
    const botId = list[0].id;
    const body = JSON.stringify({ input: "hello", clientTurnId: "concurrent-1" });
    const send = () => fetch(base + "/api/bots/" + botId + "/turns", {
      method: "POST", headers: { "content-type": "application/json", cookie }, body,
    });
    const [a, b] = await Promise.all([send(), send()]);
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    const aBody = await a.json() as { turnId: string; reused?: boolean };
    const bBody = await b.json() as { turnId: string; reused?: boolean };
    assert.equal(aBody.turnId, bBody.turnId);
    assert.ok(aBody.reused || bBody.reused, "one request must reuse the existing turn");

    const conversation = await fetch(base + "/api/bots/" + botId + "/conversation", { headers: { cookie } });
    const view = await conversation.json() as { turns: Array<{ clientTurnId?: string; user?: { content?: string } }> };
    const matching = view.turns.filter((t) => t.clientTurnId === "concurrent-1" && t.user?.content === "hello");
    assert.equal(matching.length, 1);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
