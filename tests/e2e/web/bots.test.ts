import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { FactStore } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";
import { ScriptedProvider } from "../../fixtures/scripted-provider.ts";
import {
  BOT,
  conversation,
  waitForTurns,
  PrefixProvider,
} from "../../fixtures/web-harness.ts";

test("web: stable prefix survives turns and tool steps", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-prefix-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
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
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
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
    assert.equal(dynamicIndexes[0], last.length - 1, "动态上下文只追加在请求末尾");
    assert.ok(dynamicMessage.content.includes("user.job"));
    // 上一回合发送过的历史消息在新回合保持原样，才能复用前缀缓存
    assert.deepEqual(
      provider.requests[1]!.messages.slice(0, 3),
      provider.requests[2]!.messages.slice(0, 3),
    );
    assert.equal(last.at(-2)?.content, "再说一次");
    assert.equal(last.some((message) => message.content.startsWith("以下是系统注入的上下文") && message.content.includes("再说一次")), false);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 重置上下文后会话记录仍保留全部 Turn", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-reset-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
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
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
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

    // 会话记录来自 log.jsonl：重置上下文不会删掉历史，压缩前的内容也能搜到
    const historyResponse = await fetch(server.url + BOT + "/history?limit=50", { headers });
    assert.equal(historyResponse.status, 200);
    const history = (await historyResponse.json()) as {
      entries: Array<{
        turnId: string;
        startedAt: number;
        user: { content: string };
        turn?: { assistant?: { content: string } };
      }>;
      hasMore: boolean;
    };
    assert.equal(history.entries.length, 2);
    assert.ok(history.entries.some((entry) => entry.user.content === "第一轮"));
    assert.ok(history.entries.some((entry) => entry.user.content === "第二轮"));
    assert.ok(history.entries[0]!.startedAt >= history.entries[1]!.startedAt);

    const page = (await (
      await fetch(server.url + BOT + "/history?limit=1", { headers })
    ).json()) as { entries: Array<{ turnId: string }>; hasMore: boolean; nextBefore?: number };
    assert.equal(page.entries.length, 1);
    assert.equal(page.hasMore, true);
    assert.ok(page.nextBefore !== undefined);
    const older = (await (
      await fetch(server.url + BOT + "/history?limit=1&before=" + page.nextBefore, { headers })
    ).json()) as { entries: Array<{ turnId: string }> };
    assert.equal(older.entries.length, 1);
    assert.notEqual(older.entries[0]?.turnId, page.entries[0]?.turnId);

    const searchResponse = await fetch(
      server.url + "/api/search?q=" + encodeURIComponent("第二轮"),
      { headers },
    );
    assert.equal(searchResponse.status, 200);
    const search = (await searchResponse.json()) as {
      hits: Array<{ kind: string; id: string }>;
    };
    assert.ok(
      search.hits.some(
        (hit) =>
          hit.kind === "conversation" &&
          hit.id ===
            history.entries.find((entry) => entry.user.content === "第二轮")?.turnId,
      ),
      "会话记录应出现在搜索结果里",
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("bots: 中文名不再塌缩为 bot，显式 id 优先且重复直接拒绝", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-bot-id-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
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
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 编辑上一轮后从该轮重跑，并保留完整审计记录", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-replay-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    // 重跑会触发后台诊断/复盘（系统提示词也匹配 isScriptedTurnPrompt），
    // 这些非对话调用不能消耗主对话的脚本回复，否则重跑轮次会拿不到 "改后回答"。
    const provider = new ScriptedProvider({
      id: "fake",
      turns: [
        [{ type: "text", delta: "原始回答" }, { type: "done", stopReason: "end" }],
        [{ type: "text", delta: "第二轮回答" }, { type: "done", stopReason: "end" }],
        [{ type: "text", delta: "改后回答" }, { type: "done", stopReason: "end" }],
      ],
      handler: (request) => {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.startsWith("You are hl")) return null;
        return [
          { type: "text", delta: "{}" },
          { type: "done", stopReason: "end" },
        ];
      },
    });
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "原问题", clientTurnId: "ct-replay-1" }),
    });
    await waitForTurns(server, headers, 1);
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "第二轮", clientTurnId: "ct-replay-2" }),
    });
    const before = await waitForTurns(server, headers, 2);
    assert.equal(before.turns.length, 2);

    const response = await fetch(
      server.url + BOT + "/turns/" + encodeURIComponent(before.turns[0]!.id) + "/replay",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "改后的问题", clientTurnId: "ct-replay-edited" }),
      },
    );
    assert.equal(response.status, 202);
    const replayed = (await response.json()) as { turnId: string };
    assert.notEqual(replayed.turnId, before.turns[0]!.id);

    let after = await conversation(server, headers);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (
        after.turns.length === 1 &&
        after.turns[0]?.user.content === "改后的问题" &&
        after.turns[0]?.assistant?.content === "改后回答"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      after = await conversation(server, headers);
    }
    assert.equal(after.turns.length, 1, "回放后只保留目标轮及其之前的内容");
    assert.equal(after.turns[0]?.user.content, "改后的问题");
    assert.equal(after.turns[0]?.assistant?.content, "改后回答");

    const historyResponse = await fetch(server.url + BOT + "/history?limit=10", { headers });
    const history = (await historyResponse.json()) as { entries: unknown[] };
    assert.equal(history.entries.length, 3, "log.jsonl 仍保留两轮旧记录和一轮新记录");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: conversation.json 只保留最近窗口，旧轮次留在 history", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-retention-"));
  const dataDir = path.join(workspace, "web");
  const previousRetention = process.env.HL_TURN_RETENTION;
  process.env.HL_TURN_RETENTION = "20";
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class WindowProvider implements Provider {
      readonly id = "window";
      private calls = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (
          system.includes("fact proposals") ||
          system.includes("long-term summary") ||
          system.includes("structured session state")
        ) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.calls += 1;
        yield { type: "text", delta: "answer-" + this.calls };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new WindowProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const waitForNextTurn = async (before: string | undefined) => {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const snap = await conversation(server!, headers);
        const last = snap.turns.at(-1);
        if (last && last.id !== before && last.status !== "running") return snap;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("turn did not finish");
    };

    let latest = await conversation(server, headers);
    for (let index = 1; index <= 25; index += 1) {
      const before = latest.turns.at(-1)?.id;
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "turn-" + index, clientTurnId: "ct-window-" + index }),
      });
      assert.equal(response.status, 202);
      latest = await waitForNextTurn(before);
    }
    const expectedLastId = latest.turns.at(-1)?.id;

    const recordPath = path.join(dataDir, "bots", "main", "conversation.json");
    const readRecord = async (): Promise<{
      turns: Array<{ id: string; status: string }>;
      messages: Array<{ role: string; content: string }>;
    }> => JSON.parse(await readFile(recordPath, "utf8"));
    let record = await readRecord();
    // 流式期间落盘的最后一轮仍是 running，trim 会额外保留它（20 + 1）；
    // 必须等终态落盘再断言长度，否则读到的是中间快照。
    const lastTurnSettled = (): boolean => {
      const last = record.turns.at(-1);
      if (!last || last.id !== expectedLastId) return false;
      return last.status !== "running";
    };
    for (let attempt = 0; attempt < 100 && !lastTurnSettled(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      record = await readRecord();
    }
    assert.equal(record.turns.at(-1)?.id, expectedLastId, "最后一轮应已落盘");
    assert.notEqual(record.turns.at(-1)?.status, "running", "最后一轮应已结束落盘");
    assert.equal(record.turns.length, 20);

    const logPath = path.join(dataDir, "bots", "main", "log.jsonl");
    const readStartedTurns = async (): Promise<number> => {
      const log = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string });
      return log.filter((entry) => entry.type === "turn.start").length;
    };
    let started = await readStartedTurns();
    for (let attempt = 0; attempt < 50 && started !== 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      started = await readStartedTurns();
    }
    assert.equal(started, 25);

    let history = (await (
      await fetch(server.url + BOT + "/history?limit=50", { headers })
    ).json()) as { entries: unknown[] };
    for (let attempt = 0; attempt < 50 && history.entries.length !== 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      history = (await (
        await fetch(server.url + BOT + "/history?limit=50", { headers })
      ).json()) as { entries: unknown[] };
    }
    assert.equal(history.entries.length, 25);

    const windowed = (await (
      await fetch(server.url + BOT + "/conversation?limit=50", { headers })
    ).json()) as { turns: unknown[]; hasMore: boolean };
    assert.equal(windowed.turns.length, 20);
    assert.equal(windowed.hasMore, false);

    await host!.close();
    server = null;
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const restored = await conversation(server, headers);
    assert.equal(restored.turns.length, 20);
    const historyAfterRestart = (await (
      await fetch(server.url + BOT + "/history?limit=50", { headers })
    ).json()) as { entries: unknown[] };
    assert.equal(historyAfterRestart.entries.length, 25);

    // replay 仍在窗口内的最新一轮：切点应从消息尾部算，保留上一轮上下文
    const newest = restored.turns.at(-1)!;
    const replay = await fetch(
      server.url + BOT + "/turns/" + encodeURIComponent(newest.id) + "/replay",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "replay-new", clientTurnId: "ct-window-replay" }),
      },
    );
    assert.equal(replay.status, 202);
    await waitForNextTurn(newest.id);
    let afterReplay = await readRecord();
    const keptContext = (snapshot: typeof afterReplay): boolean =>
      snapshot.messages.some(
        (message) => message.role === "user" && message.content.includes("turn-24"),
      );
    for (let attempt = 0; attempt < 50 && !keptContext(afterReplay); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      afterReplay = await readRecord();
    }
    assert.ok(keptContext(afterReplay), "replay 应保留目标轮之前的最近上下文");
  } finally {
    if (previousRetention === undefined) delete process.env.HL_TURN_RETENTION;
    else process.env.HL_TURN_RETENTION = previousRetention;
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
