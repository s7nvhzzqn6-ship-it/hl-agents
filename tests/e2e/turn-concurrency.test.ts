import { test } from "vitest";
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
  let server: RunningWebServer | undefined;
  try {
    server = await start(dir);
    const base = server.url.replace(/\/$/, "");
    const cookie = "";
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

    // 回合落到 turns 是异步最终化的；等目标回合进入终态再断言去重结果
    let view: { turns: Array<{ clientTurnId?: string; user?: { content?: string }; status?: string }> } = { turns: [] };
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const conversation = await fetch(base + "/api/bots/" + botId + "/conversation", { headers: { cookie } });
      view = await conversation.json() as typeof view;
      if (view.turns.some((turn) => turn.clientTurnId === "concurrent-1" && turn.status === "done")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const matching = view.turns.filter((t) => t.clientTurnId === "concurrent-1" && t.user?.content === "hello");
    assert.equal(matching.length, 1);
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
