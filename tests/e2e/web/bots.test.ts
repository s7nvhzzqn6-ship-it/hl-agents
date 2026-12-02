import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { FactStore, startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { ServerEvent } from "@hl/protocol";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import {
  BOT,
  config,
  start,
  authCookie,
  conversation,
  waitForTurns,
  waitForFile,
  collectUntilTurnEnd,
  SlowProvider,
  PhaseProvider,
  CompactProvider,
  CheckpointProvider,
  RebuildProvider,
  RememberProvider,
  HistoryProvider,
  PrefixProvider,
} from "../../fixtures/web-harness.ts";

test("web: stable prefix survives turns and tool steps", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-prefix-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "notes.txt"), "hello", "utf8");
    const facts = new FactStore(path.join(dataDir, "bots-registry"));
    await facts.record("main", {
      key: "user.job",
      body: "做产品",
      source: "user_explicit",
      evidenceIds: ["test"],
      volatility: "persistent",
    });
    const provider = new PrefixProvider([
      [
        {
          type: "tool_call",
          call: { id: "call-1", name: "read", arguments: '{"path":"notes.txt"}' },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "read ok" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: "second ok" },
        { type: "done", stopReason: "end" },
      ],
    ]);
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    for (const [index, input] of ["读一下 notes", "再说一次"].entries()) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-prefix-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }

    assert.equal(provider.requests.length, 3);
    const systems = provider.requests.map((request) => request.system);
    const tools = provider.requests.map((request) => request.tools);
    assert.equal(new Set(systems).size, 1, "system prompt must stay byte-identical");
    assert.equal(new Set(tools).size, 1, "tool schemas must stay byte-identical");
    for (const request of provider.requests) {
      assert.doesNotMatch(request.system, /系统注入的上下文/);
    }

    const withToolResult = provider.requests[1]!.messages;
    const assistantIndex = withToolResult.findIndex(
      (message) => message.role === "assistant" && message.content.includes("read"),
    );
    assert.notEqual(assistantIndex, -1);
    assert.equal(withToolResult[assistantIndex + 1]?.role, "tool");

    const last = provider.requests[2]!.messages;
    const dynamicIndexes = last
      .map((message, index) => (message.content.includes("以下是系统注入的上下文") ? index : -1))
      .filter((index) => index >= 0);
    assert.equal(dynamicIndexes.length, 1);
    const dynamicMessage = last[dynamicIndexes[0]!]!;
    assert.equal(dynamicMessage.role, "user");
    assert.ok(dynamicMessage.content.includes("user.job"));
    assert.ok(dynamicMessage.content.includes("再说一次"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: new conversation archives the previous thread", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-reset-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        { type: "text", delta: "first" },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: "second" },
        { type: "done", stopReason: "end" },
      ],
    ]);
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    for (const [index, input] of ["第一轮", "第二轮"].entries()) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-reset-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }

    const reset = await fetch(server.url + BOT + "/conversation/reset", {
      method: "POST",
      headers,
      body: JSON.stringify({ archive: true }),
    });
    assert.equal(reset.status, 200);
    const after = await conversation(server, headers);
    assert.equal(after.turns.length, 0);
    const archived = await readdir(path.join(dataDir, "bots", "main", "conversations"));
    assert.ok(archived.some((file) => file.endsWith(".json")));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("bots: 中文名不再塌缩为 bot，显式 id 优先且重复直接拒绝", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-bot-id-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const post = (body: Record<string, unknown>) =>
      fetch(server!.url + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });

    const zh = await post({ name: "测试" });
    assert.equal(zh.status, 201);
    const zhBody = (await zh.json()) as { id: string; name: string };
    assert.match(zhBody.id, /^bot-[0-9a-f]{8}$/);
    assert.equal(zhBody.name, "测试");

    const otherZh = await post({ name: "运维" });
    assert.equal(otherZh.status, 201);
    const otherBody = (await otherZh.json()) as { id: string };
    assert.notEqual(otherBody.id, zhBody.id);
    assert.match(otherBody.id, /^bot-[0-9a-f]{8}$/);

    const explicit = await post({ name: "开发", id: "kaifa" });
    assert.equal(explicit.status, 201);
    assert.equal(((await explicit.json()) as { id: string }).id, "kaifa");

    const duplicate = await post({ name: "另一个", id: "kaifa" });
    assert.equal(duplicate.status, 409);

    const invalid = await post({ name: "另一个", id: "中文id" });
    assert.equal(invalid.status, 422);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
