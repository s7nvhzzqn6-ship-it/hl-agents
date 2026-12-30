import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent } from "@hl/ai";
import { createScriptedProvider, textReplyEvents } from "../fixtures/scripted-provider.ts";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";

function digestProvider(script: ProviderEvent[][]) {
  return createScriptedProvider({
    id: "fake",
    handler: (_request, context) => {
      const system = context.system;
      if (system.startsWith("你是用户的个人主助理")) return null;
      if (system.includes("fact proposals")) return textReplyEvents('{"facts":[]}');
      if (system.includes("跨 Bot 委托")) return textReplyEvents("委托结论：已完成");
      return null;
    },
    turnHandler: (_request, context) => {
      if (context.system.startsWith("你是用户的个人主助理")) {
        const turn = script.shift();
        if (!turn) throw new Error("DigestProvider: no scripted turn left");
        return turn;
      }
      return null;
    },
  });
}

function localDateKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

test("digest scheduler：到点且有内容时启动补发当日简报，并缓存主助理 narrative；同日不重复发送", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-digest-scheduler-"));
  let host: TestHost | undefined;
  try {
    const script: ProviderEvent[][] = [
      [{ type: "text", delta: "今天先处理换护照这件事，其他都在跟进中。" }, { type: "done", stopReason: "end" }],
    ];
    const provider = digestProvider(script);
    host = await createTestHost({ workspace, provider });
    let base = host.baseUrl;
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
    await host.close();

    // 重启：启动 tick 发现已过简报时间且有内容 → 生成 narrative、缓存并标记今日已发送
    host = await createTestHost({ workspace, provider });
    base = host.baseUrl;
    let state = host.server.manager.digestState("owner");
    for (let i = 0; i < 60 && !state.lastSentDate; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      state = host.server.manager.digestState("owner");
    }
    assert.equal(state.lastSentDate, localDateKey(), "启动补发后应标记今天已发送");
    assert.equal(state.digestCache?.date, localDateKey());
    assert.equal(state.digestCache?.narrative, true);
    assert.match(state.digestCache?.summary ?? "", /今天先处理换护照这件事/);
    assert.match(state.digestCache?.summary ?? "", /换护照|其他都在跟进中/);

    // Today 页复用缓存的 narrative
    const today = (await (await fetch(base + "/api/today")).json()) as { digest: { summary?: string } };
    assert.match(today.digest.summary ?? "", /今天先处理换护照这件事/);
  } finally {
    await host?.dispose();
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
