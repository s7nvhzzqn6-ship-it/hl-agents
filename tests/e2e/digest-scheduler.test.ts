import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer, type RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { Provider, ProviderEvent } from "@hl/ai";

function digestProvider(script: ProviderEvent[][]): Provider {
  const fallback = new FakeProvider([]);
  return {
    id: "fake",
    async *complete(request) {
      const system = request.messages[0]?.role === "system" ? request.messages[0].content : "";
      if (system.startsWith("你是用户的个人主助理")) {
        const turn = script.shift();
        if (!turn) throw new Error("DigestProvider: no scripted turn left");
        for (const event of turn) yield event;
        return;
      }
      yield* fallback.complete(request);
    },
  };
}

function localDateKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function start(dir: string, provider: Provider): Promise<RunningWebServer> {
  return startWebServer({
    config: {
      apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"),
      maxSteps: 4, maxToolCalls: 4, configPath: null,
    },
    provider,
    allowBash: false,
    dataDir: path.join(dir, "data"), botsDir: path.join(dir, "bots"), skillsDir: path.join(dir, "skills"), port: 0,
  });
}

test("digest scheduler：到点且有内容时启动补发当日简报，并缓存主助理 narrative；同日不重复发送", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-digest-scheduler-"));
  let server: RunningWebServer | undefined;
  t.onTestFinished(async () => {
    await server?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const script: ProviderEvent[][] = [
    [{ type: "text", delta: "今天先处理换护照这件事，其他都在跟进中。" }, { type: "done", stopReason: "end" }],
  ];
  const provider = digestProvider(script);
  server = await start(dir, provider);
  let base = server.url.replace(/\/$/, "");
  const headers = { "content-type": "application/json" };
  // 设置到点时间已过、关闭安静时段，并打开 narrative
  const saved = await fetch(base + "/api/digest-settings", {
    method: "PATCH", headers,
    body: JSON.stringify({ digestTime: "00:00", quietStart: "00:00", quietEnd: "00:00", narrative: true }),
  });
  assert.equal(saved.status, 200);
  assert.equal(((await saved.json()) as { narrative: boolean }).narrative, true);
  const created = await fetch(base + "/api/matters", {
    method: "POST", headers,
    body: JSON.stringify({ title: "换护照", botId: "main" }),
  });
  assert.equal(created.status, 201);
  await server.close();

  // 重启：启动 tick 发现已过简报时间且有内容 → 生成 narrative、缓存并标记今日已发送
  server = await start(dir, provider);
  base = server.url.replace(/\/$/, "");
  let state = server.manager.digestState("owner");
  for (let i = 0; i < 60 && !state.lastSentDate; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    state = server.manager.digestState("owner");
  }
  assert.equal(state.lastSentDate, localDateKey(), "启动补发后应标记今天已发送");
  assert.equal(state.digestCache?.date, localDateKey());
  assert.equal(state.digestCache?.narrative, true);
  assert.match(state.digestCache?.summary ?? "", /今天先处理换护照这件事/);
  assert.match(state.digestCache?.summary ?? "", /换护照|其他都在跟进中/);

  // Today 页复用缓存的 narrative
  const today = (await (await fetch(base + "/api/today")).json()) as { digest: { summary?: string } };
  assert.match(today.digest.summary ?? "", /今天先处理换护照这件事/);
});
