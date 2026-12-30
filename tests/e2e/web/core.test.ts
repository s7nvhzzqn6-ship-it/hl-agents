import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { RunningWebServer } from "@hl/host";
import type { ConversationSnapshot } from "@hl/contracts";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";
import {
  BOT,
  conversation,
  waitForTurns,
  waitForFile,
  collectUntilTurnEnd,
  SlowProvider,
  PhaseProvider,
  CompactProvider,
} from "../../fixtures/web-harness.ts";

// 每个用例都自建临时工作区、数据目录和 0 号随机端口，互不共享状态；
// 串行执行时这个文件约占整套测试的一半时间，因此在这里做文件内并发。
describe.concurrent("web e2e", () => {
  test("web: auth, continuous conversation, streaming and persistence", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-ws-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        { type: "text", delta: "hello from fake" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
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
    assert.equal((await fetch(server.url + "/api/health")).status, 200);
    assert.equal((await fetch(server.url + "/api/bots")).status, 200);

    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const initial = await conversation(server, headers);
    assert.equal(initial.conversation.botId, "main");

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-1" }),
    });
    assert.equal(turn.status, 202);
    const turnResult = (await turn.json()) as { turnId: string };
    assert.ok(turnResult.turnId);

    const events = await collectUntilTurnEnd(
      server.url + BOT + "/events?after=0",
      cookie,
    );
    assert.ok(events.some((event) => event.type === "run" && event.event.type === "text"));
    const end = events.find((event) => event.type === "turn.end");
    assert.ok(end && end.type === "turn.end" && end.status === "done");
    assert.deepEqual(end.usage, { inputTokens: 10, outputTokens: 5 });

    const snapshot = await conversation(server, headers);
    assert.equal(snapshot.turns[0]?.status, "done");
    assert.equal(snapshot.turns[0]?.assistant?.content, "hello from fake");
    assert.equal(snapshot.turns[0]?.assistant?.deliveryStatus, "delivered");
    assert.equal(snapshot.turns[0]?.usage?.inputTokens, 10);
    assert.equal(snapshot.activeTurn, null);

    // 全局用量：前台回合的 token 会落到账本，并可经 API 聚合。
    const usageResponse = await fetch(server.url + "/api/usage?days=7", { headers });
    assert.equal(usageResponse.status, 200);
    const usage = (await usageResponse.json()) as {
      totals: { inputTokens: number; outputTokens: number; calls: number; cost: number | null };
      daily: unknown[];
      byBot: Array<{ key: string }>;
      unpricedModels: string[];
    };
    assert.ok(usage.totals.inputTokens >= 10);
    assert.ok(usage.totals.outputTokens >= 5);
    assert.equal(usage.daily.length, 7);
    assert.ok(usage.byBot.some((entry) => entry.key === "main"));
    assert.equal(usage.totals.cost, null);
    assert.ok(usage.unpricedModels.length > 0);

    const log = (await readFile(path.join(dataDir, "bots", "main", "log.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; turn?: { status: string }; user?: { content: string } });
    assert.equal(log[0]?.type, "turn.start");
    assert.equal(log[0]?.user?.content, "hi");
    assert.equal(log.some((entry) => entry.type === "turn.end" && entry.turn?.status === "done"), true);

    const again = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-1" }),
    });
    assert.equal(again.status, 202);
    const againBody = (await again.json()) as { turnId: string; reused?: boolean };
    assert.equal(againBody.turnId, turnResult.turnId);
    assert.equal(againBody.reused, true);

    await host!.close();
    server = null;

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const restored = await conversation(server, headers);
    assert.equal(restored.turns[0]?.status, "done");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: push subscription endpoints bind to current account", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-push-"));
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

    let res = await fetch(server.url + "/api/push/status", { headers });
    assert.equal(res.status, 200);
    const initial = (await res.json()) as { publicKey: string; subscriptionCount: number };
    assert.ok(initial.publicKey.length > 40);
    assert.equal(initial.subscriptionCount, 0);

    const endpoint = "https://push.example.test/iphone-1";
    res = await fetch(server.url + "/api/push/subscribe", {
      method: "POST",
      headers,
      body: JSON.stringify({
        subscription: {
          endpoint,
          keys: {
            p256dh: "BOr6fS3l9Rk8m6V8n9Q7w5T2y1U4iO0pA3sD5fG7hJ9kL2mN4pQ6rS8tU0vW2xY4z",
            auth: "5fG7hJ9kL2mN4pQ6rS8tU0",
          },
        },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { subscriptionCount: number }).subscriptionCount, 1);

    res = await fetch(server.url + "/api/push/subscribe", {
      method: "POST",
      headers,
      body: JSON.stringify({ endpoint: "bad" }),
    });
    assert.equal(res.status, 422);
    res = await fetch(server.url + "/api/push/subscribe", {
      method: "POST",
      headers,
      body: JSON.stringify({ subscription: { endpoint: "http://insecure.test/x", keys: {} } }),
    });
    assert.equal(res.status, 422);

    res = await fetch(server.url + "/api/push/unsubscribe", {
      method: "POST",
      headers,
      body: JSON.stringify({ endpoint }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { subscriptionCount: number }).subscriptionCount, 0);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: turn.end and snapshot carry per-turn cost from model pricing", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-cost-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        { type: "text", delta: "priced" },
        { type: "usage", usage: { inputTokens: 1_000_000, outputTokens: 500_000 } },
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
    const configured = await fetch(server.url + "/api/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        models: [
          {
            name: "fake",
            provider: "deepseek",
            model: "fake",
            baseUrl: "http://fake",
            pricing: { inputPerMillion: 2, outputPerMillion: 8 },
          },
        ],
        model: "fake",
      }),
    });
    assert.equal(configured.status, 200);

    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-cost" }),
    });
    const events = await collectUntilTurnEnd(server.url + BOT + "/events?after=0", cookie);
    const end = events.find((event) => event.type === "turn.end");
    assert.ok(end && end.type === "turn.end");
    assert.equal(end.cost, 6);

    const snapshot = await conversation(server, headers);
    assert.equal(snapshot.turns[0]?.cost, 6);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: update_plan progress is stored on the turn", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-plan-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_plan",
            name: "update_plan",
            arguments: JSON.stringify({
              steps: [
                { text: "读取文件", status: "done" },
                { text: "写报告", status: "in_progress" },
              ],
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "计划已更新" }, { type: "done", stopReason: "end" }],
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
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "列个计划", clientTurnId: "ct-plan" }),
    });
    await collectUntilTurnEnd(server.url + BOT + "/events?after=0", cookie);
    const response = await fetch(server.url + BOT + "/conversation", { headers });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as ConversationSnapshot;
    const turn = snapshot.turns[0];
    assert.equal(turn?.tools[0]?.name, "update_plan");
    assert.equal(turn?.tools[0]?.state, "done");
    assert.match(turn?.tools[0]?.preview ?? "", /1\/2 完成/);
    assert.match(turn?.tools[0]?.summary ?? "", /进行中：写报告/);
    assert.deepEqual(turn?.plan, {
      steps: [
        { text: "读取文件", status: "done" },
        { text: "写报告", status: "done" },
      ],
    });
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: tool result is stored and exposed", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tool-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "note.txt"), "hello tool\n");
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_read",
            name: "read",
            arguments: JSON.stringify({ path: "note.txt" }),
          },
        },
        { type: "usage", usage: { inputTokens: 4, outputTokens: 1 } },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "read it" },
        { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } },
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
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "read note", clientTurnId: "ct-tool" }),
    });
    await collectUntilTurnEnd(server.url + BOT + "/events?after=0", cookie);
    const snapshot = await conversation(server, headers);
    assert.equal(snapshot.turns[0]?.tools[0]?.state, "done");
    assert.match(snapshot.turns[0]?.tools[0]?.preview ?? "", /hello tool/);

    const output = await fetch(server.url + BOT + "/tools/call_read", { headers });
    assert.equal(output.status, 200);
    assert.match(await output.text(), /hello tool/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: workspace file download is scoped to the workspace", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-download-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await mkdir(path.join(workspace, "artifacts"), { recursive: true });
    const payload = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    await writeFile(path.join(workspace, "artifacts", "demo.pcap"), payload);
    await writeFile(path.join(workspace, "secret.txt"), "outside\n");
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { Cookie: cookie };

    const ok = await fetch(
      server.url + BOT + "/workspace/file?path=" + encodeURIComponent("artifacts/demo.pcap"),
      { headers },
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "application/vnd.tcpdump.pcap");
    assert.match(ok.headers.get("content-disposition") ?? "", /attachment/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), payload);

    const escape = await fetch(
      server.url + BOT + "/workspace/file?path=" + encodeURIComponent("../secret.txt"),
      { headers },
    );
    assert.equal(escape.status, 403);

    const absolute = await fetch(
      server.url + BOT + "/workspace/file?path=" + encodeURIComponent("/etc/passwd"),
      { headers },
    );
    assert.equal(absolute.status, 422);

    const missing = await fetch(
      server.url + BOT + "/workspace/file?path=" + encodeURIComponent("artifacts/none.pcap"),
      { headers },
    );
    assert.equal(missing.status, 404);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: failed turn keeps user message and failure summary", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-failed-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_partial",
            name: "write",
            arguments: JSON.stringify({ path: "a.txt", content: "partial\n" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "已写入 a.txt，但步数用尽。" },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: "继续完成" },
        { type: "done", stopReason: "end" },
      ],
    ]);
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxSteps: 1 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "make a.txt", clientTurnId: "ct-failed" }),
    });
    const first = await waitForTurns(server, headers, 1);
    assert.equal(first.turns[0]?.status, "failed");
    assert.match(first.turns[0]?.assistant?.content ?? "", /已写入 a.txt/);

    const conversationFile = path.join(dataDir, "bots", "main", "conversation.json");
    const rawRecord = await waitForFile(
      conversationFile,
      "failed turn saved",
      (text) => {
        try {
          const value = JSON.parse(text) as {
            turns?: Array<{ errorCode?: string }>;
            messages?: Array<{ role?: string; content?: string }>;
          };
          // 失败处理会先标记 errorCode，再异步核对工作区后写入失败摘要；
          // 必须等摘要也落盘，避免读到中间态。
          return (
            value.turns?.[0]?.errorCode === "MAX_STEPS" &&
            Boolean(
              value.messages?.some(
                (message) =>
                  message.role === "assistant" && message.content?.includes("[上一轮未完成]"),
              ),
            )
          );
        } catch {
          return false;
        }
      },
    );
    const record = JSON.parse(rawRecord) as {
      messages: Array<{ role: string; content: string }>;
      turns: Array<{ errorCode?: string }>;
    };
    assert.equal(record.turns[0]?.errorCode, "MAX_STEPS");
    const failedNote = record.messages.find(
      (message) => message.role === "assistant" && message.content.includes("[上一轮未完成]"),
    );
    assert.ok(failedNote, "失败轮次应保留一条摘要给下一轮");
    assert.match(failedNote.content, /MAX_STEPS/);
    assert.match(failedNote.content, /write×1/);
    assert.equal(record.messages.some((message) => message.content === "make a.txt"), true);

    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "continue", clientTurnId: "ct-after-failed" }),
    });
    const second = await waitForTurns(server, headers, 2);
    assert.equal(second.turns[1]?.status, "done");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: workspace_file_link tool returns a page download url", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-link-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await mkdir(path.join(workspace, "artifacts"), { recursive: true });
    await writeFile(path.join(workspace, "artifacts", "demo.hex"), "deadbeef\n");
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_link",
            name: "workspace_file_link",
            arguments: JSON.stringify({ path: "artifacts/demo.hex" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [{ type: "text", delta: "链接已生成" }, { type: "done", stopReason: "end" }],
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
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "give me the link", clientTurnId: "ct-link" }),
    });
    const snapshot = await waitForTurns(server, headers, 1);
    const preview = snapshot.turns[0]?.tools[0]?.preview ?? "";
    assert.equal(snapshot.turns[0]?.tools[0]?.state, "done");
    assert.match(preview, /\/api\/bots\/main\/workspace\/file\?path=artifacts%2Fdemo\.hex/);

    const url = preview.match(/\/api\/bots\/main\/workspace\/file\?path=[^\s)]+/)?.[0];
    assert.ok(url);
    const download = await fetch(server.url + url, { headers: { Cookie: cookie } });
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "deadbeef\n");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot summary exposes working phase and last completed turn", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-phase-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new PhaseProvider(),
      allowBash: true,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const summary = async (): Promise<{
      id: string;
      phase: string;
      lastTurn?: { id: string; status: string; endedAt: number };
    }> => {
      const response = await fetch(server!.url + "/api/bots", { headers });
      assert.equal(response.status, 200);
      const list = (await response.json()) as Array<{
        id: string;
        phase: string;
        lastTurn?: { id: string; status: string; endedAt: number };
      }>;
      return list.find((entry) => entry.id === "main")!;
    };

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "跑个工具", clientTurnId: "ct-phase" }),
    });
    assert.equal(turn.status, 202);

    let sawWorking = false;
    for (let attempt = 0; attempt < 80 && !sawWorking; attempt += 1) {
      sawWorking = (await summary()).phase === "working";
      if (!sawWorking) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(sawWorking, true, "summary should expose a running tool as working");

    const done = await waitForTurns(server, headers, 1);
    const finished = await summary();
    assert.equal(finished.phase, "idle");
    assert.equal(finished.lastTurn?.id, done.turns[0]?.id ?? "");
    assert.equal(finished.lastTurn?.status, "done");
    assert.ok(finished.lastTurn.endedAt > 0);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 旧本地认证入口已移除（bootstrap/auth 均不可用）", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-auth-"));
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
    const boot = await fetch(server.url + "/auth?token=legacy", { redirect: "manual" });
    assert.equal(boot.status, 404);
    const login = await fetch(server.url + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "x" }),
    });
    assert.equal(login.status, 404);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: active turn is visible while streaming", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-active-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new SlowProvider(400),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "long task", clientTurnId: "ct-active" }),
    });

    let activeContent = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const snap = await conversation(server, headers);
      activeContent = snap.activeTurn?.assistant?.content ?? "";
      if (activeContent.includes("partial")) break;
    }
    assert.match(activeContent, /partial answer/);
    await collectUntilTurnEnd(server.url + BOT + "/events?after=0", cookie);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: interrupted turn is recovered and requires a new clientTurnId", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-resume-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [{ type: "text", delta: "before crash" }, { type: "done", stopReason: "end" }],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    await host!.close();
    server = null;

    const file = path.join(dataDir, "bots", "main", "conversation.json");
    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
    const now = Date.now();
    record.status = "running";
    record.updatedAt = new Date(now).toISOString();
    record.turns = [
      {
        id: "turn-dead",
        botId: "main",
        clientTurnId: "ct-dead",
        status: "running",
        startedAt: now,
        user: { id: "u1", role: "user", content: "was running", createdAt: now },
        assistant: {
          id: "a1",
          role: "assistant",
          content: "partial text",
          thinking: "",
          deliveryStatus: "streaming",
          createdAt: now,
        },
        tools: [
          {
            callId: "call-reboot",
            name: "bash",
            state: "running",
            summary: "nr exec 213 reboot",
          },
        ],
      },
    ];
    record.clientTurns = { "ct-dead": { turnId: "turn-dead", status: "running" } };
    await writeFile(file, JSON.stringify(record, null, 2));

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [{ type: "text", delta: "fresh run" }, { type: "done", stopReason: "end" }],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const recovered = await conversation(server, headers);
    assert.equal(recovered.turns[0]?.status, "interrupted");
    assert.equal(recovered.turns[0]?.retryable, true);
    assert.equal(recovered.turns[0]?.assistant?.content, "partial text");
    assert.equal(recovered.activeTurn, null);
    // 进程重启时未落盘的本轮消息必须补回上下文，否则用户说「继续」时模型不知道上一步做了什么
    const recoveredRecord = JSON.parse(await readFile(file, "utf8")) as {
      messages: Array<{ role: string; content: string }>;
    };
    const body = recoveredRecord.messages.filter((message) => message.role !== "system");
    assert.equal(body[0]?.role, "user");
    assert.equal(body[0]?.content, "was running");
    assert.equal(body[1]?.role, "assistant");
    assert.match(body[1]?.content ?? "", /partial text/);
    assert.match(body[1]?.content ?? "", /\[上一轮未完成\] 运行被中断/);
    assert.match(body[1]?.content ?? "", /nr exec 213 reboot/);
    assert.match(body[1]?.content ?? "", /不要从头重做/);

    const stale = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "retry", clientTurnId: "ct-dead" }),
    });
    assert.equal(stale.status, 409);
    const staleBody = (await stale.json()) as { error: { code: string; retryable?: boolean } };
    assert.equal(staleBody.error.code, "TURN_INTERRUPTED");
    assert.equal(staleBody.error.retryable, true);

    const fresh = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "retry", clientTurnId: "ct-fresh" }),
    });
    assert.equal(fresh.status, 202);
    const done = await waitForTurns(server, headers, 2);
    assert.equal(done.turns[1]?.assistant?.content, "fresh run");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: unknown bot SSE returns JSON 404 before headers", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-sse404-"));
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
    const response = await fetch(server.url + "/api/bots/nope/events", {
      headers: { Cookie: cookie, Accept: "text/event-stream" },
    });
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "BOT_NOT_FOUND");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: close aborts the running turn and persists it", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-close-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new SlowProvider(5000),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "slow", clientTurnId: "ct-close" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await host!.close();
    server = null;

    const record = JSON.parse(
      await readFile(
        path.join(dataDir, "bots", "main", "conversation.json"),
        "utf8",
      ),
    ) as { status: string; turns: Array<{ status: string }> };
    assert.equal(record.turns[0]?.status, "aborted");
    assert.equal(record.status, "interrupted");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: model and workspace settings update and survive restart", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-settings-"));
  const altWorkspace = path.join(workspace, "alt");
  await mkdir(altWorkspace, { recursive: true });
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(altWorkspace, "only-in-alt.txt"), "alt content\n");
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          {
            type: "tool_call",
            call: {
              id: "call_alt",
              name: "read",
              arguments: JSON.stringify({ path: "only-in-alt.txt" }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text", delta: "read alt ok" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const initial = (await (await fetch(server.url + "/api/settings", { headers })).json()) as {
      models: Array<{ name: string; provider: string; model: string; baseUrl: string; hasApiKey: boolean }>;
      model: string;
      provider: string;
      context: string;
    };
    assert.deepEqual(
      initial.models.map((entry) => entry.name),
      ["fake"],
    );
    assert.equal(initial.models[0]?.model, "fake");
    assert.equal(initial.models[0]?.provider, "deepseek");
    assert.equal(initial.model, "fake");
    assert.equal(initial.provider, "deepseek");
    assert.equal(initial.context, "auto-summary");

    // 全局设置：维护模型池与默认模型（兼容旧的字符串数组格式）
    const updated = await fetch(server.url + "/api/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ models: ["fake", "fake-next"] }),
    });
    assert.equal(updated.status, 200);
    const updatedBody = (await updated.json()) as {
      models: Array<{ name: string; model: string }>;
      model: string;
    };
    assert.deepEqual(
      updatedBody.models.map((entry) => entry.name),
      ["fake", "fake-next"],
    );
    assert.equal(updatedBody.model, "fake");

    // Bot 专属设置：名字、目录、从池中选模型
    const botSettings = await fetch(server.url + BOT + "/settings", { headers });
    assert.equal(botSettings.status, 200);
    const botView = (await botSettings.json()) as {
      name: string;
      workspace: string;
      model: string;
      models: string[];
      reasoningEffort: string;
      groups: string[];
    };
    assert.equal(botView.name, "hl");
    assert.deepEqual(botView.groups, []);
    assert.equal(botView.workspace, workspace);
    assert.equal(botView.model, "fake");
    assert.deepEqual(botView.models, ["fake", "fake-next"]);
    assert.equal(botView.reasoningEffort, "auto");

    const botPatched = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        name: "小助手",
        group: "工作",
        workspace: altWorkspace,
        model: "fake-next",
        reasoningEffort: "high",
      }),
    });
    assert.equal(botPatched.status, 200);
    const botPatchedBody = (await botPatched.json()) as {
      name: string;
      workspace: string;
      model: string;
      reasoningEffort: string;
      group?: string;
      groups: string[];
    };
    assert.equal(botPatchedBody.name, "小助手");
    assert.equal(botPatchedBody.workspace, altWorkspace);
    assert.equal(botPatchedBody.model, "fake-next");
    assert.equal(botPatchedBody.reasoningEffort, "high");
    assert.equal(botPatchedBody.group, "工作");
    assert.deepEqual(botPatchedBody.groups, ["工作"]);

    // 上下文预算：每 Bot 可调，并反映在快照用量里
    const contextPatched = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ contextChars: 320_000 }),
    });
    assert.equal(contextPatched.status, 200);
    const contextBody = (await contextPatched.json()) as { contextChars: number };
    assert.equal(contextBody.contextChars, 320_000);
    const contextResponse = await fetch(server.url + BOT + "/conversation", { headers });
    const contextSnap = (await contextResponse.json()) as {
      contextUsage: {
        used: number;
        limit: number;
        breakdown: { system: number; tools: number; messages: number };
      };
    };
    assert.equal(contextSnap.contextUsage.limit, 320_000);
    assert.ok(contextSnap.contextUsage.used >= contextSnap.contextUsage.breakdown.system);
    const badContext = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ contextChars: 1_000 }),
    });
    assert.equal(badContext.status, 422);

    // 设置里改头像：PATCH 后列表与设置视图同步，null 恢复默认
    const avatarPatched = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ avatar: { shape: "circle", color: "#FF309B" } }),
    });
    assert.equal(avatarPatched.status, 200);
    const avatarPatchedBody = (await avatarPatched.json()) as {
      avatar?: { shape: string; color: string };
    };
    assert.deepEqual(avatarPatchedBody.avatar, { shape: "circle", color: "#FF309B" });
    const botWithAvatar = (await (
      await fetch(server.url + "/api/bots", { headers })
    ).json()) as Array<{ id: string; avatar?: { shape: string; color: string } }>;
    assert.deepEqual(
      botWithAvatar.find((entry) => entry.id === "main")?.avatar,
      { shape: "circle", color: "#FF309B" },
    );

    const avatarReset = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ avatar: null }),
    });
    assert.equal(avatarReset.status, 200);
    const avatarResetBody = (await avatarReset.json()) as {
      avatar?: { shape: string; color: string };
    };
    assert.equal(avatarResetBody.avatar, undefined);

    const badAvatar = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ avatar: { shape: "nope", color: "#111827" } }),
    });
    assert.equal(badAvatar.status, 422);

    const listedWithGroup = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      group?: string;
    }>;
    assert.equal(listedWithGroup.find((entry) => entry.id === "main")?.group, "工作");

    const badEffort = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ reasoningEffort: "ultra" }),
    });
    assert.equal(badEffort.status, 422);

    // 不在模型池里的模型会被拒绝
    const badModel = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ model: "not-in-pool" }),
    });
    assert.equal(badModel.status, 422);

    const botDetail = (await (
      await fetch(server.url + "/api/bots/main", { headers })
    ).json()) as { name: string; workspace: string; model: string };
    assert.equal(botDetail.name, "小助手");
    assert.equal(botDetail.workspace, altWorkspace);
    assert.equal(botDetail.model, "fake-next");

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "read only-in-alt.txt", clientTurnId: "ct-workspace" }),
    });
    assert.equal(turn.status, 202);
    const snap = await waitForTurns(server, headers, 1);
    assert.equal(snap.turns[0]?.assistant?.content, "read alt ok");
    const meta = (await (await fetch(server.url + "/api/meta", { headers })).json()) as {
      model: string;
    };
    // 全局默认模型不变，Bot 用自己选的 fake-next 跑 Turn
    assert.equal(meta.model, "fake");

    const invalid = await fetch(server.url + "/api/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ model: " " }),
    });
    assert.equal(invalid.status, 422);

    const invalidWorkspace = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ workspace: path.join(workspace, "missing") }),
    });
    assert.equal(invalidWorkspace.status, 422);

    await host!.close();
    server = null;
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const restored = (await (await fetch(server.url + "/api/settings", { headers })).json()) as {
      models: Array<{ name: string }>;
      model: string;
    };
    assert.deepEqual(
      restored.models.map((entry) => entry.name),
      ["fake", "fake-next"],
    );
    assert.equal(restored.model, "fake");
    const restoredBot = (await (
      await fetch(server.url + BOT + "/settings", { headers })
    ).json()) as {
      name: string;
      workspace: string;
      model: string;
      reasoningEffort: string;
      group?: string;
      groups: string[];
    };
    assert.equal(restoredBot.name, "小助手");
    assert.equal(restoredBot.workspace, altWorkspace);
    assert.equal(restoredBot.model, "fake-next");
    assert.equal(restoredBot.reasoningEffort, "high");
    assert.equal(restoredBot.group, "工作");
    assert.deepEqual(restoredBot.groups, ["工作"]);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: long conversation keeps originals in the append-only event log", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-compact-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const turn = (): ProviderEvent[] => [
      { type: "text", delta: "A".repeat(600) },
      { type: "usage", usage: { inputTokens: 100, outputTokens: 100 } },
      { type: "done", stopReason: "end" },
    ];
    const provider = new CompactProvider([turn(), turn(), turn(), turn(), turn()]);
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 1000 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    for (let index = 1; index <= 5; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "turn " + index, clientTurnId: "ct-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index);
    }

    const record = JSON.parse(
      await readFile(
        path.join(dataDir, "bots", "main", "conversation.json"),
        "utf8",
      ),
    ) as {
      summary?: string;
      messages: Array<{ role: string; content: string }>;
    };
    // 新方案不再自动用覆盖式摘要丢弃旧消息：压缩只修改投影，事件日志保留全部原始消息。
    assert.equal(record.summary, undefined);
    assert.equal(record.messages[0]?.role, "system");
    assert.equal(
      record.messages.some((message) => message.content === "turn 1"),
      true,
    );
    const eventsLog = await readFile(
      path.join(dataDir, "context", "main", "events.jsonl"),
      "utf8",
    );
    const events = eventsLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; role?: string; content?: string });
    assert.ok(
      events.some((event) => event.type === "message" && event.role === "user" && event.content === "turn 1"),
      "原始用户消息应保留在事件日志中",
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: /compact 接口按需压缩上下文", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-manual-compact-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const turn = (): ProviderEvent[] => [
      { type: "text", delta: "A".repeat(3000) },
      { type: "done", stopReason: "end" },
    ];
    const provider = new CompactProvider(Array.from({ length: 40 }, () => turn()));
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 100_000 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const recordPath = path.join(dataDir, "bots", "main", "conversation.json");
    const size = async (): Promise<number> => {
      const record = JSON.parse(await readFile(recordPath, "utf8")) as {
        messages: Array<{ content?: string }>;
      };
      return record.messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0);
    };

    // 累积到明显超过压缩保留阈值（10% × 100k）；若自动压缩先触发，循环会继续补足
    for (let index = 1; index <= 40; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "turn " + index, clientTurnId: "ct-manual-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index);
      if ((await size()) > 40_000) break;
    }
    assert.ok((await size()) > 35_000, "上下文应累积到可压缩的长度");

    const response = await fetch(server.url + BOT + "/conversation/compact", {
      method: "POST",
      headers,
    });
    assert.equal(response.status, 200);
    const result = (await response.json()) as {
      ok: boolean;
      before?: number;
      after?: number;
      summaryChars?: number;
    };
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok((result.after ?? 0) < (result.before ?? 0), "压缩后字符数应减少");
    assert.ok((result.summaryChars ?? 0) > 0);

    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
      summary?: string;
      messages: Array<{ role: string; content: string }>;
    };
    // 新方案：手动压缩同样只追加 fold 投影，不调用独立摘要模型覆盖原文
    assert.equal(record.summary, undefined);
    assert.ok(
      record.messages.some(
        (message) =>
          message.role === "assistant" && message.content.includes("上下文已手动压缩"),
      ),
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: /compact 作为对话发出并由 Bot 回复压缩结果", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-compact-turn-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const turn = (): ProviderEvent[] => [
      { type: "text", delta: "A".repeat(3000) },
      { type: "done", stopReason: "end" },
    ];
    const provider = new CompactProvider(Array.from({ length: 40 }, () => turn()));
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 100_000 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const recordPath = path.join(dataDir, "bots", "main", "conversation.json");
    const size = async (): Promise<number> => {
      const record = JSON.parse(await readFile(recordPath, "utf8")) as {
        messages: Array<{ content?: string }>;
      };
      return record.messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0);
    };

    let normalTurns = 0;
    for (let index = 1; index <= 40; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "turn " + index, clientTurnId: "ct-compact-turn-" + index }),
      });
      assert.equal(response.status, 202);
      normalTurns = index;
      await waitForTurns(server, headers, index);
      if ((await size()) > 40_000) break;
    }
    assert.ok((await size()) > 35_000, "上下文应累积到可压缩的长度");

    const response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "/compact", clientTurnId: "ct-compact-turn-command" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, normalTurns + 1);

    const snap = await conversation(server, headers);
    const turns = snap.turns as Array<{
      user: { content: string };
      assistant: { content: string };
    }>;
    const last = turns[turns.length - 1];
    assert.equal(last?.user.content, "/compact", "命令应作为用户消息进入对话");
    assert.match(last?.assistant.content ?? "", /上下文已压缩/, "Bot 应在对话里回复压缩结果");

    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
      summary?: string;
      messages: Array<{ role: string; content: string }>;
    };
    // 新方案：手动压缩同样只追加 fold 投影，不调用独立摘要模型覆盖原文
    assert.equal(record.summary, undefined);
    // 回合完成后 conversation.json 的落盘可能晚于内存快照（并发下 100ms 不够），轮询文件等待压缩记录落盘
    await waitForFile(recordPath, "compacted conversation record", (text) => {
      try {
        const parsed = JSON.parse(text) as {
          messages?: Array<{ role?: string; content?: string }>;
        };
        return Boolean(
          parsed.messages?.some(
            (message) =>
              message.role === "assistant" &&
              String(message.content ?? "").includes("上下文已手动压缩"),
          ),
        );
      } catch {
        return false;
      }
    });
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 上下文不足时 /compact 给出提示", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-compact-short-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const provider = new CompactProvider([
      [{ type: "text", delta: "hi" }, { type: "done", stopReason: "end" }],
    ]);
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      overrides: { maxContextChars: 1_000_000 },
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hello", clientTurnId: "ct-short-1" }),
    });
    assert.equal(turn.status, 202);
    await waitForTurns(server, headers, 1);

    const response = await fetch(server.url + BOT + "/conversation/compact", {
      method: "POST",
      headers,
    });
    assert.equal(response.status, 200);
    const result = (await response.json()) as { ok: boolean; message?: string };
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /无需压缩/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: create a second bot and keep conversations isolated", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-multibot-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          { type: "text", delta: "from-researcher" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const initial = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      name: string;
      avatar?: unknown;
    }>;
    assert.deepEqual(
      initial.map((bot) => bot.id),
      ["main"],
    );
    // 旧 Bot 没有头像配置时保持 undefined，前端按 id 哈希生成
    assert.equal(initial[0]?.avatar, undefined);

    const invalid = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: " " }),
    });
    assert.equal(invalid.status, 422);

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Researcher",
        purpose: "Deep research",
        group: "研究",
        avatar: { shape: "hex", color: "#1084FE" },
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as {
      id: string;
      name: string;
      group?: string;
      avatar?: { shape: string; color: string };
    };
    assert.equal(createdBody.id, "researcher");
    assert.equal(createdBody.name, "Researcher");
    assert.equal(createdBody.group, "研究");
    assert.deepEqual(createdBody.avatar, { shape: "hex", color: "#1084FE" });

    const listed = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      group?: string;
      avatar?: { shape: string; color: string };
    }>;
    assert.deepEqual(
      listed.map((bot) => bot.id),
      ["main", "researcher"],
    );
    assert.deepEqual(
      listed.find((bot) => bot.id === "researcher")?.avatar,
      { shape: "hex", color: "#1084FE" },
    );
    assert.equal(listed.find((bot) => bot.id === "researcher")?.group, "研究");

    const invalidGroup = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Bad Group", group: "x".repeat(41) }),
    });
    assert.equal(invalidGroup.status, 422);

    const duplicated = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Researcher", avatar: { shape: "nope", color: "red" } }),
    });
    assert.equal(duplicated.status, 201);
    const duplicatedBody = (await duplicated.json()) as {
      id: string;
      avatar?: { shape: string; color: string };
    };
    assert.equal(duplicatedBody.id, "researcher-2");
    // 非法头像样式被忽略，回退到前端哈希身份
    assert.equal(duplicatedBody.avatar, undefined);

    // 与 researcher 对话；main 的对话保持为空
    const turn = await fetch(server.url + "/api/bots/researcher/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hello researcher", clientTurnId: "ct-r1" }),
    });
    assert.equal(turn.status, 202);

    for (let attempt = 0; attempt < 50; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/researcher/conversation", { headers })
      ).json()) as {
        turns: Array<{ status: string; assistant?: { content: string } }>;
      };
      if (snap.turns.length > 0 && snap.turns[0]?.status === "done") {
        assert.equal(snap.turns[0]?.assistant?.content, "from-researcher");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const mainSnap = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as { turns: unknown[] };
    assert.equal(mainSnap.turns.length, 0);

    // 重启后注册表里的 Bot 仍在
    await host!.close();
    server = null;
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const restored = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      avatar?: { shape: string; color: string };
    }>;
    assert.deepEqual(
      restored.map((bot) => bot.id).sort(),
      ["main", "researcher", "researcher-2"],
    );
    // 头像写在 Bot 设置里，重启后仍然生效
    assert.deepEqual(
      restored.find((bot) => bot.id === "researcher")?.avatar,
      { shape: "hex", color: "#1084FE" },
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: turn failures and normal replies stay out of inbox", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-inbox-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          { type: "text", delta: "inbox reply body" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const send = async (clientTurnId: string): Promise<number> => {
      const response = await fetch(server!.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "hello", clientTurnId }),
      });
      return response.status;
    };

    // 第一个 turn 正常完成：只留在历史里，不进收件箱
    assert.equal(await send("ct-inbox-ok"), 202);
    await waitForTurns(server, headers, 1);

    // 第二个 turn：provider 无输出 → 失败。原因只在 web.turn.error 日志里，不刷收件箱
    assert.equal(await send("ct-inbox-fail"), 202);
    await waitForTurns(server, headers, 2);

    // 给异步落盘留时间，确认两种 turn 都没有制造收件箱条目
    await new Promise((resolve) => setTimeout(resolve, 300));
    const settled = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
      entries: Array<{ type: string; title: string }>;
      unreadTotal: number;
    };
    assert.equal(settled.unreadTotal, 0);
    assert.deepEqual(settled.entries, []);

    // 标记已读能力仍需覆盖：构造一条通知，确认读后未读清零
    await writeFile(
      path.join(dataDir, "inbox.json"),
      JSON.stringify(
        [
          {
            id: "notice-mark-read",
            botId: "main",
            type: "notice",
            title: "待读通知",
            createdAt: Date.now(),
            read: false,
          },
        ],
        null,
        2,
      ),
    );
    const before = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
      unreadTotal: number;
    };
    assert.equal(before.unreadTotal, 1);

    const marked = (await (
      await fetch(server.url + "/api/inbox/read", {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "main" }),
      })
    ).json()) as { unreadTotal: number };
    assert.equal(marked.unreadTotal, 0);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: inbox prunes legacy duplicate replies on startup", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-inbox-prune-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await mkdir(dataDir, { recursive: true });
    const inboxFile = path.join(dataDir, "inbox.json");
    const legacyEntries = [
      {
        id: "inbox-turn-legacy",
        botId: "main",
        type: "reply",
        title: "main：旧的重复回复",
        turnId: "turn-legacy",
        createdAt: 1,
        read: false,
      },
      {
        id: "inbox-backfill-keep",
        botId: "main",
        type: "reply",
        title: "未读 · 未能写回对话，已放进收件箱 · 兜底结果",
        turnId: "turn-keep",
        createdAt: 2,
        read: true,
      },
      {
        id: "inbox-turn-failure",
        botId: "main",
        type: "failure",
        title: "main 未能完成回复（failed）",
        turnId: "turn-failure",
        createdAt: 3,
        read: true,
      },
    ];
    await writeFile(inboxFile, JSON.stringify(legacyEntries, null, 2));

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

    const view = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
      entries: Array<{ id: string }>;
      unreadTotal: number;
    };
    assert.deepEqual(
      view.entries.map((entry) => entry.id),
      ["inbox-backfill-keep", "inbox-turn-failure"],
    );
    assert.equal(view.unreadTotal, 0);

    // 旧条目不仅不再展示，也从 inbox.json 里删掉了
    const persisted = JSON.parse(await readFile(inboxFile, "utf8")) as Array<{ id: string }>;
    assert.deepEqual(
      persisted.map((entry) => entry.id),
      ["inbox-backfill-keep", "inbox-turn-failure"],
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @mention routes the message to the target bot", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          { type: "text", delta: "helper ack" },
          { type: "done", stopReason: "end" },
        ],
        [
          { type: "text", delta: "main ack" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);

    // @Helper → 影子 Turn 留在 main（界面可见），实际由 Helper 执行
    const routed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "@Helper 帮我查一下",
        clientTurnId: "ct-mention-1",
      }),
    });
    assert.equal(routed.status, 202);
    const routedBody = (await routed.json()) as { deliveredTo?: string; turnId: string };
    assert.equal(routedBody.deliveredTo, "helper");

    for (let attempt = 0; attempt < 50; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/helper/conversation", { headers })
      ).json()) as { turns: Array<{ status: string; assistant?: { content: string } }> };
      if (snap.turns.length > 0 && snap.turns[0]?.status === "done") {
        assert.equal(snap.turns[0]?.assistant?.content, "helper ack");
        // 目标侧记录来源 Bot，供「谁 @ 我」双向展示
        assert.equal(
          (snap.turns[0] as { forwardedBy?: string }).forwardedBy,
          "main",
        );
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // Helper 完成后回复回填到 main 的影子 Turn
    let shadow: {
      turns: Array<{
        status: string;
        forwardedTo?: string;
        assistant?: { content: string };
      }>;
    } | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/main/conversation", { headers })
      ).json()) as {
        turns: Array<{
          status: string;
          forwardedTo?: string;
          assistant?: { content: string };
        }>;
      };
      const first = snap.turns[0];
      if (first && first.status === "done" && first.forwardedTo === "helper") {
        shadow = snap;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(shadow, "shadow turn should carry the target bot's full reply");
    assert.equal(shadow!.turns[0]?.assistant?.content, "helper ack");

    // 委托结果已回填到主对话，历史里可见，收件箱不再重复记录
    const delegatedInbox = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
      entries: Array<{ read: boolean; botId: string }>;
      unreadTotal: number;
    };
    assert.equal(delegatedInbox.unreadTotal, 0);
    assert.equal(delegatedInbox.entries.length, 0);

    // 不匹配的 @ 提及 → 留在当前 Bot 正常执行
    const unrouted = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "@nobody 这个不转发",
        clientTurnId: "ct-mention-2",
      }),
    });
    assert.equal(unrouted.status, 202);
    const unroutedBody = (await unrouted.json()) as { deliveredTo?: string };
    assert.equal(unroutedBody.deliveredTo, undefined);
    await waitForTurns(server, headers, 2);
    const mainSnap2 = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{ forwardedTo?: string; assistant?: { content: string } }>;
    };
    assert.equal(mainSnap2.turns[1]?.assistant?.content, "main ack");
    assert.equal(mainSnap2.turns[1]?.forwardedTo, undefined);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: soul persona, git memory and main-bot admin tools", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tobs-"));
  const dataDir = path.join(workspace, "web");
  const memoryPath = path.join(dataDir, "bots-registry", "main", "memory", "MEMORY.md");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          {
            type: "tool_call",
            call: {
              id: "call_mem",
              name: "write",
              arguments: JSON.stringify({
                path: memoryPath,
                content: "# 核心记忆\n\n- 用户喜欢简洁回复\n",
              }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text", delta: "记住了" },
          { type: "done", stopReason: "end" },
        ],
        [
          {
            type: "tool_call",
            call: {
              id: "call_create",
              name: "bot_create",
              arguments: JSON.stringify({ name: "Writer", purpose: "writing bot" }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text", delta: "created writer" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    // 默认人格模板已生成
    const initial = (await (
      await fetch(server.url + BOT + "/settings", { headers })
    ).json()) as { soul: string };
    assert.ok(initial.soul.includes("# hl"), "default soul should be generated");

    // 编辑 SOUL
    const patched = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ soul: "# hl\n新人格：简洁直接" }),
    });
    assert.equal(patched.status, 200);
    const patchedBody = (await patched.json()) as { soul: string };
    assert.equal(patchedBody.soul, "# hl\n新人格：简洁直接");

    // Turn 中写 MEMORY.md → Turn 结束自动 git commit
    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住我喜欢简洁", clientTurnId: "ct-memory" }),
    });
    assert.equal(turn.status, 202);
    await waitForTurns(server, headers, 1);

    let commits: Array<{ hash: string; subject: string }> = [];
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const memory = (await (
        await fetch(server.url + BOT + "/memory", { headers })
      ).json()) as { commits: Array<{ hash: string; subject: string }> };
      if (memory.commits.length >= 2) {
        commits = memory.commits;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(commits.length >= 2, "memory repo should have initial + turn commits");
    assert.ok(commits[0]?.subject.startsWith("turn:"), "latest commit is the turn commit");

    const shown = (await (
      await fetch(server.url + BOT + "/memory/commits/" + commits[0]!.hash, { headers })
    ).json()) as { diff: string };
    assert.ok(shown.diff.includes("MEMORY.md"), "diff shows the memory file");

    // 主 Bot 通过 bot_create 工具创建新 Bot
    const adminTurn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "帮我创建一个写作 bot", clientTurnId: "ct-admin" }),
    });
    assert.equal(adminTurn.status, 202);
    await waitForTurns(server, headers, 2);

    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      name: string;
    }>;
    assert.ok(
      bots.some((bot) => bot.name === "Writer"),
      "bot_create tool should create a bot",
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: external soul, memory and knowledge changes reload without restart", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-reload-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  const soulPath = path.join(botsDir, "main", "SOUL.md");
  const memoryPath = path.join(botsDir, "main", "memory", "MEMORY.md");
  const knowledgePath = path.join(
    botsDir,
    "main",
    "knowledge",
    "pitfalls",
    "external-reload.md",
  );
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class CaptureProvider implements Provider {
      readonly id = "capture";
      readonly systems: string[] = [];
      readonly turnSystems: string[] = [];
      readonly turnPrompts: string[] = [];

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        this.systems.push(system);
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.turnSystems.push(system);
        this.turnPrompts.push(request.messages.map((message) => message.content).join("\n"));
        yield { type: "text", delta: "上下文已更新" };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new CaptureProvider();
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: provider,
      cleanupWorkspace: true,
    });
    server = host!.server;
    const running = server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    async function waitForSoul(marker: string): Promise<void> {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const response = await fetch(running.url + BOT + "/settings", { headers });
        if (response.ok) {
          const view = (await response.json()) as { soul: string };
          if (view.soul.includes(marker)) return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.fail("soul reload timeout");
    }

    // 直接写文件，绕过 PATCH /settings，模拟用户用编辑器修改长期上下文。
    await writeFile(soulPath, "# hl\n外部人格：自动重载测试\n");
    await writeFile(memoryPath, "# 核心记忆\n\n- 外部记忆：自动重载测试\n");
    await mkdir(path.dirname(knowledgePath), { recursive: true });
    await writeFile(
      knowledgePath,
      [
        "---",
        "id: pitfalls/external-reload",
        "title: 外部知识自动重载",
        "type: pitfall",
        "tags: [reload]",
        "status: active",
        "confidence: high",
        "updatedAt: 2026-01-01T00:00:00.000Z",
        "---",
        "",
        "## 结论",
        "",
        "直接改文件也要生效。",
      ].join("\n"),
    );

    // Windows / macOS 用递归 watch 立即刷新；其它平台按设计在下一轮开始前兜底读取。
    const recursiveWatch = process.platform === "win32" || process.platform === "darwin";
    if (recursiveWatch) {
      await waitForSoul("外部人格：自动重载测试");
      // SOUL 先更新，同一批 MEMORY/知识库刷新随后完成；并行跑测试时留足窗口。
      await new Promise((resolve) => setTimeout(resolve, 1_200));
    }

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "读一下最新上下文", clientTurnId: "ct-external-reload" }),
    });
    assert.equal(turn.status, 202);
    await waitForTurns(server, headers, 1);
    if (!recursiveWatch) {
      // 兜底刷新发生在回合开始前；回合结束后设置页应能看到新人格。
      await waitForSoul("外部人格：自动重载测试");
    }

    const system = provider.turnSystems[0] ?? "";
    const prompt = provider.turnPrompts[0] ?? "";
    assert.match(system, /外部人格：自动重载测试/);
    // 记忆和知识库摘要放在本轮动态上下文里，不改 system 前缀
    assert.doesNotMatch(system, /外部记忆：自动重载测试/);
    assert.doesNotMatch(system, /外部知识自动重载/);
    assert.match(prompt, /外部记忆：自动重载测试/);
    assert.match(prompt, /外部知识自动重载/);

    // 只改知识库正文、不改标题/类型：摘要不变，system prompt 必须保持稳定，避免打掉前缀缓存。
    await writeFile(
      knowledgePath,
      [
        "---",
        "id: pitfalls/external-reload",
        "title: 外部知识自动重载",
        "type: pitfall",
        "tags: [reload]",
        "status: active",
        "confidence: high",
        "updatedAt: 2026-01-01T00:00:00.000Z",
        "---",
        "",
        "## 结论",
        "",
        "正文改了，但摘要不应该变。",
      ].join("\n"),
    );
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const secondTurn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "再读一次", clientTurnId: "ct-external-reload-2" }),
    });
    assert.equal(secondTurn.status, 202);
    await waitForTurns(server, headers, 2);
    assert.equal(provider.turnSystems.length, 2);
    assert.equal(provider.turnSystems[1], system);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: per-bot turn limits are configurable", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-limits-"));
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

    const initial = (await (await fetch(server.url + BOT + "/settings", { headers })).json()) as {
      maxSteps: number;
      maxToolCalls: number;
    };
    assert.ok(initial.maxSteps > 0, "default steps inherit global config");

    const patched = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxSteps: 5, maxToolCalls: 7 }),
    });
    assert.equal(patched.status, 200);
    const view = (await patched.json()) as { maxSteps: number; maxToolCalls: number };
    assert.equal(view.maxSteps, 5);
    assert.equal(view.maxToolCalls, 7);

    // 持久化
    const reloaded = (await (await fetch(server.url + BOT + "/settings", { headers })).json()) as {
      maxSteps: number;
      maxToolCalls: number;
    };
    assert.equal(reloaded.maxSteps, 5);
    assert.equal(reloaded.maxToolCalls, 7);

    // 越界拒绝
    const maxed = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxSteps: 999, maxToolCalls: 999 }),
    });
    assert.equal(maxed.status, 200, "步数与工具调用上限都应支持设置到 999");
    const maxedView = (await maxed.json()) as { maxSteps: number; maxToolCalls: number };
    assert.equal(maxedView.maxSteps, 999);
    assert.equal(maxedView.maxToolCalls, 999);

    // 越界拒绝
    for (const body of [{ maxSteps: 0 }, { maxSteps: 1000 }, { maxToolCalls: -1 }, { maxToolCalls: 1000 }]) {
      const bad = await fetch(server.url + BOT + "/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(bad.status, 422, JSON.stringify(body));
    }
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot_delegate returns immediately and delivers the result later", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-botdelegate-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "demo.txt"), "demo\n");
    let helperId = "";
    class AsyncDelegationProvider implements Provider {
      readonly id = "async-delegation";
      private mainCalls = 0;
      private helperCalls = 0;
      private release: (() => void) | null = null;
      private readonly helperGate = new Promise<void>((resolve) => {
        this.release = resolve;
      });

      releaseHelper(): void {
        this.release?.();
      }

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "目录里只有 demo 文件" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        const joined = request.messages.map((message) => String(message.content ?? "")).join("\n");
        if (joined.includes("[事项更新]")) {
          yield {
            type: "text",
            delta:
              "Helper 说目录里只有 demo 文件：[demo.txt](/api/bots/" +
              helperId +
              "/workspace/file?path=demo.txt)",
          };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# Helper")) {
          await this.helperGate;
          this.helperCalls += 1;
          if (this.helperCalls === 1) {
            yield {
              type: "tool_call",
              call: {
                id: "call_helper_read",
                name: "read",
                arguments: JSON.stringify({ path: "demo.txt" }),
              },
            };
            yield { type: "done", stopReason: "tool_use" };
            return;
          }
          yield {
            type: "text",
            delta:
              "目录里只有 demo 文件：[demo.txt](/api/bots/" +
              helperId +
              "/workspace/file?path=demo.txt)",
          };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.mainCalls += 1;
        if (this.mainCalls === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_delegate",
              name: "bot_delegate",
              arguments: JSON.stringify({ to: "Helper", task: "看一下当前目录" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        if (this.mainCalls === 2) {
          yield { type: "text", delta: "已交给 Helper，完成后会通知你。" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (this.mainCalls === 3) {
          yield { type: "text", delta: "这是另一件事的回答" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        const remembered = request.messages.some(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes("Helper 说目录里只有 demo 文件"),
        );
        yield {
          type: "text",
          delta: remembered ? "Helper 说目录里只有 demo 文件" : "我没有收到委派结果",
        };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new AsyncDelegationProvider();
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

    // 所有 Bot 都是可对话的 main 类型，默认主 Bot 也能用 bot_delegate 轻量委派。
    const delegatorPath = "/api/bots/main";

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);
    const helper = (await created.json()) as { id: string };
    helperId = helper.id;

    const first = await fetch(server.url + delegatorPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "让 Helper 帮我看下目录", clientTurnId: "ct-delegate" }),
    });
    assert.equal(first.status, 202);
    let snapshot = await waitForTurns(server, headers, 1, delegatorPath);
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /已交给 Helper/);
    assert.ok(!(snapshot.turns[0]?.assistant?.content ?? "").includes("demo"));

    // Helper 还在后台运行，主对话可以继续处理别的事
    let helperSnap = (await (
      await fetch(server.url + "/api/bots/" + helper.id + "/conversation", { headers })
    ).json()) as { activeTurn?: unknown; turns: Array<{ forwardedBy?: string; assistant?: { content: string } }> };
    for (let attempt = 0; attempt < 50 && !helperSnap.activeTurn; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      helperSnap = (await (
        await fetch(server.url + "/api/bots/" + helper.id + "/conversation", { headers })
      ).json()) as { activeTurn?: unknown; turns: Array<{ forwardedBy?: string; assistant?: { content: string } }> };
    }
    assert.ok(helperSnap.activeTurn, "helper should still be running");

    const second = await fetch(server.url + delegatorPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "顺便问个问题", clientTurnId: "ct-delegate-2" }),
    });
    assert.equal(second.status, 202);
    snapshot = await waitForTurns(server, headers, 2, delegatorPath);
    assert.equal(snapshot.turns[1]?.assistant?.content, "这是另一件事的回答");

    // 放行 Helper：结果写入事项，再由来源主助理生成汇总 Turn（不再插入专长原文 Turn）
    provider.releaseHelper();
    let recorded: {
      status: string;
      matterId?: string;
      matterKind?: string;
      assistant?: { content: string };
    } | null = null;
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const snap = (await (
        await fetch(server.url + delegatorPath + "/conversation", { headers })
      ).json()) as {
        turns: Array<{
          status: string;
          matterId?: string;
          matterKind?: string;
          assistant?: { content: string };
        }>;
      };
      recorded =
        snap.turns.find((entry) => entry.matterKind === "synthesis" && entry.status === "done") ?? null;
      if (recorded) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(recorded, "source should receive the synthesized delegation result");
    assert.match(recorded.assistant?.content ?? "", /demo/);
    assert.ok(recorded.matterId, "汇总 Turn 应绑定事项");
    const matterDetail = (await (
      await fetch(server.url + "/api/matters/" + recorded.matterId, { headers })
    ).json()) as {
      events: Array<{ type: string; data?: { done?: boolean } }>;
    };
    const delegationEvent = matterDetail.events.find((event) => event.type === "delegation_result");
    assert.equal(delegationEvent?.data?.done, true);

    helperSnap = (await (
      await fetch(server.url + "/api/bots/" + helper.id + "/conversation", { headers })
    ).json()) as { activeTurn?: unknown; turns: Array<{ forwardedBy?: string; assistant?: { content: string } }> };
    assert.equal(helperSnap.turns[0]?.forwardedBy, "main");
    assert.match(helperSnap.turns[0]?.assistant?.content ?? "", /目录里只有 demo 文件/);

    // 委派结果也进入主 Bot 的上下文，后续提问能引用
    const third = await fetch(server.url + delegatorPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "刚才 Helper 说了什么", clientTurnId: "ct-delegate-3" }),
    });
    assert.equal(third.status, 202);
    // turns: 首次提问、第二问、事项汇总 Turn、本次追问
    const finalSnap = await waitForTurns(server, headers, 4, delegatorPath);
    assert.match(finalSnap.turns.at(-1)?.assistant?.content ?? "", /demo/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @mention delegation does not block the source conversation", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-async-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class NonBlockingMentionProvider implements Provider {
      readonly id = "non-blocking-mention";
      private release: (() => void) | null = null;
      private readonly gate = new Promise<void>((resolve) => {
        this.release = resolve;
      });
      private startedResolve: (() => void) | null = null;
      readonly started = new Promise<void>((resolve) => {
        this.startedResolve = resolve;
      });

      releaseHelper(): void {
        this.release?.();
      }

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "委托结论：测试已完成" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# 测试")) {
          this.startedResolve?.();
          await this.gate;
          yield { type: "text", delta: "测试任务完成" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        const prompt = request.messages.map((message) => message.content).join("\n");
        yield {
          type: "text",
          delta: prompt.includes("主对话继续") ? "主对话没有被挡住" : "main ack",
        };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new NonBlockingMentionProvider();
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

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "测试" }),
    });
    assert.equal(created.status, 201);
    const target = (await created.json()) as { id: string };

    const routed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@测试 跑一下测试", clientTurnId: "ct-mention-async-1" }),
    });
    assert.equal(routed.status, 202);
    assert.equal(
      ((await routed.json()) as { deliveredTo?: string }).deliveredTo,
      target.id,
    );
    await provider.started;

    // 影子 Turn 仍在处理中，但来源会话本身必须保持空闲，可以继续发消息。
    const during = await conversation(server, headers);
    assert.equal(during.activeTurn, null);
    const card = during.turns.find(
      (turn) => (turn as { forwardedTo?: string }).forwardedTo === target.id,
    ) as { status: string } | undefined;
    assert.ok(card, "delegation card should stay visible while the target is running");
    assert.equal(card.status, "running");

    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "主对话继续", clientTurnId: "ct-mention-async-2" }),
    });
    assert.equal(second.status, 202);
    const after = await waitForTurns(server, headers, 2);
    assert.equal(after.turns[1]?.assistant?.content, "主对话没有被挡住");

    provider.releaseHelper();
    let shadow: { status: string; assistant?: { content: string } } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snap = await conversation(server, headers);
      const found = snap.turns.find(
        (turn) => (turn as { forwardedTo?: string }).forwardedTo === target.id,
      ) as { status: string; assistant?: { content: string } } | undefined;
      if (found && found.status === "done") {
        shadow = found;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(shadow, "delegation card should finish after the target completes");
    assert.equal(shadow!.status, "done");
    assert.match(shadow!.assistant?.content ?? "", /测试任务完成/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @mention to a busy target queues behind its current turn", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-queue-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class QueueMentionProvider implements Provider {
      readonly id = "queue-mention";
      private targetCalls = 0;
      private releaseFirstResolve: (() => void) | null = null;
      private firstStartedResolve: (() => void) | null = null;
      private readonly gate = new Promise<void>((resolve) => {
        this.releaseFirstResolve = resolve;
      });
      readonly firstStarted = new Promise<void>((resolve) => {
        this.firstStartedResolve = resolve;
      });

      releaseFirst(): void {
        this.releaseFirstResolve?.();
      }

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# 测试")) {
          this.targetCalls += 1;
          if (this.targetCalls === 1) {
            this.firstStartedResolve?.();
            await this.gate;
            yield { type: "text", delta: "第一件任务完成" };
            yield { type: "done", stopReason: "end" };
            return;
          }
          yield { type: "text", delta: "队列补充任务完成" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "main ack" };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new QueueMentionProvider();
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

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "测试" }),
    });
    assert.equal(created.status, 201);
    const target = (await created.json()) as { id: string };
    const targetPath = "/api/bots/" + target.id;

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@测试 先做第一件", clientTurnId: "ct-mention-queue-1" }),
    });
    assert.equal(first.status, 202);
    assert.equal(
      ((await first.json()) as { deliveredTo?: string }).deliveredTo,
      target.id,
    );
    await provider.firstStarted;

    // 目标 Bot 正在执行第一件任务：再 @ 它补充信息不应报 TURN_BUSY，而是排进目标队列。
    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@测试 补充第二件", clientTurnId: "ct-mention-queue-2" }),
    });
    assert.equal(second.status, 202);
    assert.equal(
      ((await second.json()) as { deliveredTo?: string }).deliveredTo,
      target.id,
    );

    let queuedSnap = await conversation(server, headers, targetPath);
    assert.equal(queuedSnap.activeTurns?.length, 2, "两个提及任务都应进入目标任务列表");
    assert.ok(
      queuedSnap.activeTurns?.some(
        (turn) =>
          turn.queued === true &&
          turn.forwardedTask === "补充第二件" &&
          turn.user.content.includes("补充第二件"),
      ),
      "第二条提及应显示为目标 Bot 的排队任务，并保留结构化任务字段",
    );

    provider.releaseFirst();
    const targetDone = await waitForTurns(server, headers, 2, targetPath);
    assert.match(targetDone.turns[0]?.assistant?.content ?? "", /第一件任务完成/);
    assert.match(targetDone.turns[1]?.assistant?.content ?? "", /队列补充任务完成/);
    const targetTurns = targetDone.turns as Array<{
      forwardedBy?: string;
      forwardedTask?: string;
    }>;
    assert.equal(targetTurns[0]?.forwardedBy, "main");
    assert.equal(targetTurns[0]?.forwardedTask, "先做第一件");
    assert.equal(targetTurns[1]?.forwardedBy, "main", "排队后的委派轮仍保留来源");
    assert.equal(
      targetTurns[1]?.forwardedTask,
      "补充第二件",
      "排队恢复后的委派轮仍保留真实任务字段",
    );

    let shadowDone = false;
    for (let attempt = 0; attempt < 100 && !shadowDone; attempt += 1) {
      const snap = (await conversation(server, headers)) as unknown as {
        turns: Array<{
          forwardedTo?: string;
          status: string;
          assistant?: { content: string };
        }>;
      };
      const cards = snap.turns.filter((turn) => turn.forwardedTo === target.id);
      if (
        cards.length === 2 &&
        cards.every((turn) => turn.status === "done") &&
        cards.some((turn) => (turn.assistant?.content ?? "").includes("第一件任务完成")) &&
        cards.some((turn) => (turn.assistant?.content ?? "").includes("队列补充任务完成"))
      ) {
        shadowDone = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(shadowDone, "两条委派结果都应回填到来源对话的影子 Turn");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @mention delegation returns summary with downloadable files", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-files-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "mpls-sample.txt"), "MPLS\n");
    let targetBotId = "";
    let targetStep = 0;

    class FileDelegationProvider implements Provider {
      readonly id = "file-delegation";

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "已生成 MPLS 报文，共 1 个文件。" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# 测试")) {
          targetStep += 1;
          if (targetStep === 1) {
            yield {
              type: "tool_call",
              call: {
                id: "call_file_link",
                name: "workspace_file_link",
                arguments: JSON.stringify({ path: "mpls-sample.txt" }),
              },
            };
            yield { type: "done", stopReason: "tool_use" };
            return;
          }
          yield {
            type: "text",
            delta:
              "报文已生成：[mpls-sample.txt（5 B）](/api/bots/" +
              targetBotId +
              "/workspace/file?path=mpls-sample.txt)",
          };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "main ack" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FileDelegationProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "测试" }),
    });
    assert.equal(created.status, 201);
    const target = (await created.json()) as { id: string };
    targetBotId = target.id;

    const routed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@测试 生成 mpls 报文", clientTurnId: "ct-mention-files-1" }),
    });
    assert.equal(routed.status, 202);
    assert.equal(
      ((await routed.json()) as { deliveredTo?: string }).deliveredTo,
      target.id,
    );

    type DelegationCard = {
      status: string;
      assistant?: { content: string };
      files?: Array<{ name: string; path: string; size?: number; url: string }>;
    };
    let shadow: DelegationCard | null = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const snap = await conversation(server, headers);
      const found = snap.turns.find(
        (turn) => (turn as { forwardedTo?: string }).forwardedTo === target.id,
      ) as DelegationCard | undefined;
      if (found && found.status === "done") {
        shadow = found;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(shadow, "delegation card should finish");
    assert.match(shadow!.assistant?.content ?? "", /报文已生成/);
    assert.match(shadow!.assistant?.content ?? "", /\/workspace\/file\?path=mpls-sample\.txt/);
    assert.equal(shadow!.files?.length, 1);
    assert.equal(shadow!.files?.[0]?.path, "mpls-sample.txt");
    assert.equal(shadow!.files?.[0]?.size, 5);
    assert.match(shadow!.files?.[0]?.url ?? "", new RegExp("/api/bots/" + target.id + "/workspace/file"));

    // 来源对话里的下载链接必须能直接取到文件，不需要切到目标 Bot。
    const download = await fetch(server.url + shadow!.files![0]!.url, { headers });
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "MPLS\n");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

/** 仅含 word/document.xml 的最小 docx，用于验证正文提取接口 */
function makeDocx(bodyText: string): Buffer {
  const name = Buffer.from("word/document.xml");
  const xml = Buffer.from(
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${bodyText}</w:t></w:r></w:p></w:body></w:document>`,
  );
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(xml.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(xml.length, 20);
  central.writeUInt32LE(xml.length, 24);
  central.writeUInt16LE(name.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + name.length, 12);
  return Buffer.concat([local, name, xml, central, name, eocd]);
}

test("web: direct write exposes artifact files and inline preview content", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-artifact-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  const content = "报文正文\n第二行\n";
  const pcap = Buffer.alloc(24 + 16 + 4);
  pcap.writeUInt32LE(0xa1b2c3d4, 0);
  pcap.writeUInt16LE(2, 4);
  pcap.writeUInt16LE(4, 6);
  pcap.writeUInt32LE(65_535, 16);
  pcap.writeUInt32LE(1, 20);
  pcap.writeUInt32LE(1, 24);
  pcap.writeUInt32LE(2, 32);
  pcap.writeUInt32LE(4, 36);
  pcap.set([0x45, 0x00, 0x00, 0x1c], 40);
  try {
    await writeFile(path.join(workspace, "sample.pcap"), pcap);
    await writeFile(path.join(workspace, "page.html"), "<script>window.__artifact=1</script>");
    class ArtifactProvider implements Provider {
      readonly id = "artifact";
      private step = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.step += 1;
        if (this.step === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_write_artifact",
              name: "write",
              arguments: JSON.stringify({ path: "report.txt", content }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        if (this.step === 2) {
          yield {
            type: "tool_call",
            call: {
              id: "call_link_artifact",
              name: "workspace_file_link",
              arguments: JSON.stringify({ path: "report.txt" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "报文已生成 report.txt" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new ArtifactProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const sent = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "生成报文", clientTurnId: "ct-artifact-1" }),
    });
    assert.equal(sent.status, 202);

    let files: Array<{ name: string; path: string; size?: number; url: string }> | null = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const snap = await conversation(server, headers);
      const turn = snap.turns[0] as
        | { status: string; files?: Array<{ name: string; path: string; size?: number; url: string }> }
        | undefined;
      if (turn?.status === "done") {
        files = turn.files ?? [];
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(files, "artifact turn should finish");
    assert.equal(files!.length, 1);
    assert.equal(files![0]!.path, "report.txt");
    assert.equal(files![0]!.size, Buffer.byteLength(content, "utf8"));
    assert.match(files![0]!.url, new RegExp(BOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/workspace/file"));

    const preview = await fetch(server.url + BOT + "/workspace/content?path=report.txt", { headers });
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get("content-disposition") ?? "", /^inline/);
    assert.match(preview.headers.get("content-type") ?? "", /text\/plain/);
    assert.equal(await preview.text(), content);

    const download = await fetch(server.url + files![0]!.url, { headers });
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition") ?? "", /^attachment/);

    // 二进制 pcap 也走同一个内联接口，且保持原始字节不被文本编码破坏。
    const pcapPreview = await fetch(server.url + BOT + "/workspace/content?path=sample.pcap", { headers });
    assert.equal(pcapPreview.status, 200);
    assert.match(pcapPreview.headers.get("content-disposition") ?? "", /^inline/);
    assert.match(pcapPreview.headers.get("content-type") ?? "", /application\/vnd\.tcpdump\.pcap/);
    assert.deepEqual(Buffer.from(await pcapPreview.arrayBuffer()), pcap);

    // 内联 HTML 必须带沙箱 CSP，避免产物脚本拿到宿主页面上下文。
    const htmlPreview = await fetch(server.url + BOT + "/workspace/content?path=page.html", { headers });
    assert.equal(htmlPreview.status, 200);
    assert.match(htmlPreview.headers.get("content-security-policy") ?? "", /sandbox/);

    // 二进制 docx 走正文提取接口，供预览面板以纯文本展示。
    await writeFile(path.join(workspace, "contract.docx"), makeDocx("合同正文"));
    const extracted = await fetch(server.url + BOT + "/workspace/extract?path=contract.docx", { headers });
    assert.equal(extracted.status, 200);
    assert.match(await extracted.text(), /合同正文/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: reading a file does not turn it into an artifact", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-read-artifact-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(workspace, "notes.txt"), "已有内容\n");
    class ReadOnlyProvider implements Provider {
      readonly id = "read-only";
      private step = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.step += 1;
        if (this.step === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_read_notes",
              name: "read",
              arguments: JSON.stringify({ path: "notes.txt" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "已经看过 notes.txt" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new ReadOnlyProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const sent = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "看下 notes.txt", clientTurnId: "ct-read-artifact-1" }),
    });
    assert.equal(sent.status, 202);

    let files: unknown[] | null = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const snap = await conversation(server, headers);
      const turn = snap.turns[0] as { status: string; files?: unknown[] } | undefined;
      if (turn?.status === "done") {
        files = turn.files ?? [];
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(files, "read turn should finish");
    assert.deepEqual(files, [], "read must not be recorded as an artifact");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: only explicitly requested or delivered files become artifacts", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-explicit-artifact-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class ScriptProvider implements Provider {
      readonly id = "script";
      private step = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        // 后台复盘/记忆等维护调用不消耗脚本步骤
        if (!system.startsWith("You are hl")) {
          yield { type: "text", delta: "{}" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.step += 1;
        if (this.step === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_write_helper",
              name: "write",
              arguments: JSON.stringify({ path: "scripts/helper.py", content: "print('hi')\n" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        if (this.step === 2) {
          yield { type: "text", delta: "资料已经整理好了" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (this.step === 3) {
          yield {
            type: "tool_call",
            call: {
              id: "call_write_result",
              name: "write",
              arguments: JSON.stringify({ path: "result.md", content: "# 结果\n" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "结果已保存到 result.md" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new ScriptProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };

    // 第一轮：用户没点名文件，Bot 写的辅助脚本不应成为产物
    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "帮我整理一下资料", clientTurnId: "ct-explicit-1" }),
    });
    assert.equal(first.status, 202);
    await waitForTurns(server, headers, 1);

    // 第二轮：用户点名 result.md，应成为产物
    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "把结果保存到 result.md", clientTurnId: "ct-explicit-2" }),
    });
    assert.equal(second.status, 202);
    await waitForTurns(server, headers, 2);

    const snap = await conversation(server, headers);
    const turns = snap.turns as Array<{ files?: Array<{ path: string }> }>;
    assert.deepEqual(
      turns[0]?.files ?? [],
      [],
      "intermediate script must not be an artifact",
    );
    assert.deepEqual(
      (turns[1]?.files ?? []).map((file) => file.path),
      ["result.md"],
      "file named by the user must be an artifact",
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: removing an artifact clears history but keeps the workspace file", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-artifact-remove-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class RemoveArtifactProvider implements Provider {
      readonly id = "remove-artifact";
      private step = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.step += 1;
        if (this.step === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_remove_write",
              name: "write",
              arguments: JSON.stringify({ path: "note.txt", content: "hello" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        if (this.step === 2) {
          yield {
            type: "tool_call",
            call: {
              id: "call_remove_link",
              name: "workspace_file_link",
              arguments: JSON.stringify({ path: "note.txt" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "已生成 note.txt" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new RemoveArtifactProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const sent = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "生成文件", clientTurnId: "ct-artifact-remove" }),
    });
    assert.equal(sent.status, 202);

    let found = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const snap = await conversation(server, headers);
      const turns = snap.turns as unknown as Array<{ files?: Array<{ path: string }> }>;
      if (turns.some((entry) => entry.files?.some((file) => file.path === "note.txt"))) {
        found = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(found, "artifact should appear before removal");

    const removed = await fetch(
      server.url + BOT + "/workspace/artifact?path=note.txt&owner=main",
      { method: "DELETE", headers },
    );
    assert.equal(removed.status, 200);
    assert.ok(((await removed.json()) as { removed: number }).removed > 0);

    const snap = await conversation(server, headers);
    const turns = snap.turns as unknown as Array<{ files?: Array<{ path: string }> }>;
    assert.ok(turns.every((entry) => !entry.files?.some((file) => file.path === "note.txt")));
    const history = (await (
      await fetch(server.url + BOT + "/history?limit=50", { headers })
    ).json()) as { entries: Array<{ turn?: { files?: Array<{ path: string }> } }> };
    assert.ok(
      history.entries.every((entry) => !entry.turn?.files?.some((file) => file.path === "note.txt")),
      "artifact must not come back from history",
    );
    assert.equal(await readFile(path.join(workspace, "note.txt"), "utf8"), "hello");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: workspace content can be saved and video supports byte ranges", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-save-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([[{ type: "text", delta: "ok" }, { type: "done", stopReason: "end" }]]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const headers = { "Content-Type": "application/json", Cookie: host!.cookie };
    const saveUrl = (target: string): string => server!.url + BOT + "/workspace/content?path=" + encodeURIComponent(target);

    const saved = await fetch(saveUrl("edited.txt"), {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "修改后的正文\n第二行" }),
    });
    assert.equal(saved.status, 200);
    const body = (await saved.json()) as { path: string; bytes: number };
    assert.equal(body.path, "edited.txt");
    assert.equal(await readFile(path.join(workspace, "edited.txt"), "utf8"), "修改后的正文\n第二行");

    const preview = await fetch(saveUrl("edited.txt"), { headers });
    assert.equal(preview.status, 200);
    assert.equal(await preview.text(), "修改后的正文\n第二行");

    const badBody = await fetch(saveUrl("edited.txt"), {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: 7 }),
    });
    assert.equal(badBody.status, 422);

    // 桌面端“用本程序打开”：本机文件被导入到 opened/，文件名做安全化处理。
    const imported = await fetch(server.url + BOT + "/workspace/import", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "../report.txt",
        content: Buffer.from("导入内容").toString("base64"),
      }),
    });
    assert.equal(imported.status, 200);
    const importedBody = (await imported.json()) as { path: string; name: string; bytes: number };
    assert.match(importedBody.path, /^opened\/\d+-[0-9a-f]{8}-report\.txt$/);
    assert.equal(importedBody.name, "report.txt");
    assert.equal(
      await readFile(path.join(workspace, importedBody.path), "utf8"),
      "导入内容",
    );

    for (const target of ["../outside.txt", ".git/config", ".env", ".hl/config.yaml"]) {
      const denied = await fetch(saveUrl(target), {
        method: "PUT",
        headers,
        body: JSON.stringify({ content: "x" }),
      });
      assert.equal(denied.status, 403, `${target} should be denied`);
    }

    if (process.platform !== "win32") {
      await symlink(path.join(workspace, "edited.txt"), path.join(workspace, "link.txt"));
      const denied = await fetch(saveUrl("link.txt"), {
        method: "PUT",
        headers,
        body: JSON.stringify({ content: "x" }),
      });
      assert.equal(denied.status, 403);
    }

    const video = Buffer.alloc(200, 7);
    await writeFile(path.join(workspace, "clip.mp4"), video);
    const ranged = await fetch(saveUrl("clip.mp4"), {
      headers: { ...headers, Range: "bytes=10-19" },
    });
    assert.equal(ranged.status, 206);
    assert.match(ranged.headers.get("content-type") ?? "", /^video\/mp4/);
    assert.equal(ranged.headers.get("content-range"), "bytes 10-19/200");
    assert.equal(ranged.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), video.subarray(10, 20));

    const whole = await fetch(saveUrl("clip.mp4"), { headers });
    assert.equal(whole.status, 200);
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), video);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: renamed display name stays addressable by @mention", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-rename-mention-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          { type: "text", delta: "helper ack" },
          { type: "done", stopReason: "end" },
        ],
        [
          { type: "text", delta: "main ack" },
          { type: "done", stopReason: "end" },
        ],
        [
          { type: "text", delta: "helper ack 2" },
          { type: "done", stopReason: "end" },
        ],
        [
          { type: "text", delta: "main ack 2" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);
    const helper = (await created.json()) as { id: string };

    const renamed = await fetch(server.url + "/api/bots/" + helper.id + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "开发" }),
    });
    assert.equal(renamed.status, 200);

    const registryFile = path.join(dataDir, "bots-registry", helper.id, "bot.json");
    const registry = JSON.parse(await readFile(registryFile, "utf8")) as { name: string };
    assert.equal(registry.name, "开发");

    const routed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@开发 帮我查一下", clientTurnId: "ct-rename-mention-1" }),
    });
    assert.equal(routed.status, 202);
    const routedBody = (await routed.json()) as { deliveredTo?: string };
    assert.equal(routedBody.deliveredTo, helper.id);
    await waitForTurns(server, headers, 1);

    // 存量数据：registry 里还是旧名时，也要能用运行时显示名命中
    const stale = JSON.parse(await readFile(registryFile, "utf8")) as Record<string, unknown>;
    stale.name = "Helper";
    await writeFile(registryFile, JSON.stringify(stale, null, 2) + "\n");
    const routedAgain = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@开发 再看一眼", clientTurnId: "ct-rename-mention-2" }),
    });
    assert.equal(routedAgain.status, 202);
    const againBody = (await routedAgain.json()) as { deliveredTo?: string };
    assert.equal(againBody.deliveredTo, helper.id);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot_delegate resolves the renamed display name", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-rename-delegate-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class DelegateByNameProvider implements Provider {
      readonly id = "delegate-by-name";
      private mainCalls = 0;

      async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request?.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("跨 Bot 委托")) {
          yield { type: "text", delta: "委托结论：已完成" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        const prompt = request?.messages.map((message) => message.content).join("\n") ?? "";
        if (prompt.includes("确认改名后仍可委派")) {
          yield { type: "text", delta: "renamed target ack" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (request?.tools?.some((tool) => tool.name === "bot_delegate")) {
          this.mainCalls += 1;
          if (this.mainCalls === 1) {
            yield {
              type: "tool_call",
              call: {
                id: "call_rename_delegate",
                name: "bot_delegate",
                arguments: JSON.stringify({ to: "开发", task: "确认改名后仍可委派" }),
              },
            };
            yield { type: "done", stopReason: "tool_use" };
            return;
          }
          yield { type: "text", delta: "已委派给开发" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        yield { type: "text", delta: "renamed target ack" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new DelegateByNameProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const delegatorCreated = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Delegator" }),
    });
    assert.equal(delegatorCreated.status, 201);
    const delegator = (await delegatorCreated.json()) as { id: string };
    const delegatorPath = "/api/bots/" + delegator.id;

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);
    const helper = (await created.json()) as { id: string };

    const renamed = await fetch(server.url + "/api/bots/" + helper.id + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "开发" }),
    });
    assert.equal(renamed.status, 200);

    const first = await fetch(server.url + delegatorPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "让开发确认一下", clientTurnId: "ct-rename-delegate" }),
    });
    assert.equal(first.status, 202);
    await waitForTurns(server, headers, 1, delegatorPath);

    let helperSnap: {
      turns: Array<{ forwardedBy?: string; assistant?: { content: string } }>;
    } | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      helperSnap = (await (
        await fetch(server.url + "/api/bots/" + helper.id + "/conversation", { headers })
      ).json()) as { turns: Array<{ forwardedBy?: string; assistant?: { content: string } }> };
      if (helperSnap.turns.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(helperSnap, "renamed bot should receive the delegated task");
    assert.equal(helperSnap!.turns[0]?.forwardedBy, delegator.id);
    assert.equal(helperSnap!.turns[0]?.assistant?.content, "renamed target ack");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: steering injects a user message into the running turn", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-steer-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class SteerProvider implements Provider {
      readonly id = "steer";
      private calls = 0;
      private startedResolve: (() => void) | null = null;
      private gateResolve: (() => void) | null = null;
      readonly started = new Promise<void>((resolve) => {
        this.startedResolve = resolve;
      });
      private readonly gate = new Promise<void>((resolve) => {
        this.gateResolve = resolve;
      });

      release(): void {
        this.gateResolve?.();
      }

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.calls += 1;
        if (this.calls === 1) {
          this.startedResolve?.();
          await this.gate;
          yield { type: "text", delta: "先做了一半" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        const sawSteer = request.messages.some(
          (message) =>
            typeof message.content === "string" && message.content.includes("顺便看一下"),
        );
        yield {
          type: "text",
          delta: sawSteer ? "收到插话：我先处理你补充的要求。" : "没有收到插话",
        };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new SteerProvider();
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

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "开始一个长任务", clientTurnId: "ct-steer-1" }),
    });
    assert.equal(first.status, 202);
    await provider.started;

    const steer = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "顺便看一下 X", clientTurnId: "ct-steer-2" }),
    });
    assert.equal(steer.status, 202);
    assert.equal(((await steer.json()) as { steered?: boolean }).steered, true);

    let snap = await conversation(server, headers);
    assert.equal(snap.activeTurn?.userMessages?.length, 1);
    assert.match(snap.activeTurn?.userMessages?.[0]?.content ?? "", /顺便看一下/);

    // 同一个 clientTurnId 重试不会重复插入
    const retry = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "顺便看一下 X", clientTurnId: "ct-steer-2" }),
    });
    assert.equal(retry.status, 202);
    assert.equal(((await retry.json()) as { steered?: boolean }).steered, true);
    snap = await conversation(server, headers);
    assert.equal(snap.activeTurn?.userMessages?.length, 1);

    provider.release();
    const done = await waitForTurns(server, headers, 1);
    assert.match(done.turns[0]?.assistant?.content ?? "", /收到插话/);
    assert.equal(done.turns[0]?.userMessages?.length, 1);
    assert.match(done.turns[0]?.userMessages?.[0]?.content ?? "", /顺便看一下/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: new tasks queue as separate turns and accept targeted steering", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-multi-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    class MultiProvider implements Provider {
      readonly id = "multi";
      private calls = 0;
      private startedResolve: (() => void) | null = null;
      private gateResolve: (() => void) | null = null;
      readonly started = new Promise<void>((resolve) => {
        this.startedResolve = resolve;
      });
      private readonly gate = new Promise<void>((resolve) => {
        this.gateResolve = resolve;
      });

      release(): void {
        this.gateResolve?.();
      }

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.calls += 1;
        if (this.calls === 1) {
          this.startedResolve?.();
          await this.gate;
          yield { type: "text", delta: "第一条任务的回复" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        const sawSteer = request.messages.some(
          (message) =>
            typeof message.content === "string" && message.content.includes("第二条插话"),
        );
        yield {
          type: "text",
          delta: sawSteer ? "第二条任务的回复（含插话）" : "第二条任务的回复",
        };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new MultiProvider();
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

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "开始第一个任务", clientTurnId: "ct-multi-1" }),
    });
    assert.equal(first.status, 202);
    await provider.started;

    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "开始第二个任务",
        clientTurnId: "ct-multi-2",
        forceNew: true,
      }),
    });
    assert.equal(second.status, 202);
    const secondResult = (await second.json()) as { turnId: string; queued?: boolean };
    assert.equal(secondResult.queued, true);

    let snap = await conversation(server, headers);
    assert.equal(snap.activeTurns?.length, 2, "两个任务都应作为独立任务块出现");
    const queued = snap.activeTurns?.find((turn) => turn.id === secondResult.turnId);
    assert.equal(queued?.queued, true);

    const steer = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "第二条插话",
        clientTurnId: "ct-multi-3",
        steerTurnId: secondResult.turnId,
      }),
    });
    assert.equal(steer.status, 202);
    assert.equal(((await steer.json()) as { steered?: boolean }).steered, true);
    snap = await conversation(server, headers);
    assert.equal(
      snap.activeTurns?.find((turn) => turn.id === secondResult.turnId)?.userMessages?.length,
      1,
      "插话应落在指定的排队任务上",
    );

    provider.release();
    const done = await waitForTurns(server, headers, 2);
    assert.equal(done.turns.length, 2);
    assert.match(done.turns[0]?.assistant?.content ?? "", /第一条任务/);
    assert.match(done.turns[1]?.assistant?.content ?? "", /第二条任务.*含插话/);
    assert.equal(done.activeTurns?.length ?? 0, 0);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: per-bot tool toggles restrict the runtime toolset", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tools-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([
        [
          {
            type: "tool_call",
            call: { id: "call_write", name: "write", arguments: JSON.stringify({ path: "x.txt", content: "hi" }) },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [{ type: "text", delta: "done" }, { type: "done", stopReason: "end" }],
      ]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const view = (await (await fetch(server.url + BOT + "/settings", { headers })).json()) as {
      enabledTools: string[];
      availableTools: Array<{ name: string }>;
    };
    assert.ok(view.availableTools.some((tool) => tool.name === "write"));

    const patched = await fetch(server.url + BOT + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabledTools: ["read"] }),
    });
    assert.equal(patched.status, 200);
    const next = (await patched.json()) as { enabledTools: string[] };
    assert.deepEqual(next.enabledTools, ["read"]);

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "run ls", clientTurnId: "ct-tools" }),
    });
    assert.equal(turn.status, 202);
    await waitForTurns(server!, headers, 1);

    const snap = (await (await fetch(server.url + BOT + "/conversation", { headers })).json()) as {
      turns: Array<{ tools: Array<{ name: string; state: string; errorCode?: string }> }>;
    };
    const tool = snap.turns[0]?.tools.find((entry) => entry.name === "write");
    assert.ok(tool, "tool call should be recorded");
    assert.equal(tool!.state, "error");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: attachments upload into workspace and enter the model input", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-attach-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([[{ type: "text", delta: "got it" }, { type: "done", stopReason: "end" }]]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const upload = await fetch(server.url + BOT + "/uploads?name=hello.txt", {
      method: "POST",
      headers: { "Content-Type": "text/plain", Cookie: cookie },
      body: "hello attachment\n",
    });
    assert.equal(upload.status, 201);
    const attachment = (await upload.json()) as {
      id: string;
      name: string;
      mime: string;
      size: number;
      path: string;
    };
    assert.equal(attachment.name, "hello.txt");
    assert.equal(attachment.mime, "text/plain");
    assert.equal(attachment.size, 17);
    assert.match(attachment.path, /^\.hl\/uploads\/\d{4}-\d{2}-\d{2}\/att-[A-Za-z0-9-]+\.txt$/);
    assert.equal(await readFile(path.join(workspace, attachment.path), "utf8"), "hello attachment\n");

    const served = await fetch(
      server.url + BOT + "/uploads?path=" + encodeURIComponent(attachment.path),
      { headers },
    );
    assert.equal(served.status, 200);
    assert.match(served.headers.get("content-type") ?? "", /text\/plain/);
    assert.equal(await served.text(), "hello attachment\n");

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "看看附件",
        clientTurnId: "ct-attach",
        attachments: [attachment],
      }),
    });
    assert.equal(turn.status, 202);
    const snap = await waitForTurns(server, headers, 1);
    assert.equal(snap.turns[0]?.user.content, "看看附件");
    assert.equal(snap.turns[0]?.user.attachments?.[0]?.name, "hello.txt");

    const record = JSON.parse(
      await waitForFile(
        path.join(dataDir, "bots", "main", "conversation.json"),
        "attachment conversation",
        (text) => text.includes("[附件]"),
      ),
    ) as { messages: Array<{ role: string; content: string }> };
    const userMessage = record.messages.find((message) => message.role === "user");
    assert.ok(userMessage);
    assert.match(userMessage!.content, /\[附件\]/);
    assert.ok(userMessage!.content.includes(attachment.path));

    const invalid = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({
        input: "bad path",
        clientTurnId: "ct-attach-bad",
        attachments: [{ ...attachment, path: ".hl/config.yaml" }],
      }),
    });
    assert.equal(invalid.status, 422);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});



test("web: failed tools are captured as pitfall knowledge", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-pitfall-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const pitfall = JSON.stringify({
      selfAssessment: { outcome: "partial", issues: ["文件不存在"] },
      lessons: [
        {
          kind: "pitfall",
          title: "读取文件前先用 ls 确认路径",
          confidence: "high",
          tags: ["read"],
          body: [
            "## 现象",
            "read missing.txt 报 FILE_NOT_FOUND。",
            "## 原因",
            "文件名写错。",
            "## 正确做法",
            "1. 先用 `ls` 列出目录。",
            "2. 用确认过的文件名再 read。",
            "## 验证",
            "确认文件存在且退出码为 0。",
          ].join("\n"),
        },
      ],
    });
    const updatedPitfall = JSON.stringify({
      selfAssessment: { outcome: "partial", issues: ["文件在子目录"] },
      lessons: [
        {
          kind: "pitfall",
          title: "读取文件前先用 ls 确认路径",
          confidence: "high",
          tags: ["read"],
          body: [
            "## 现象",
            "read missing.txt 报 FILE_NOT_FOUND，ls 里也没这个文件。",
            "## 原因",
            "文件实际在子目录。",
            "## 正确做法",
            "1. 先 `grep -r` 文件名定位真实路径。",
            "2. 再 read 绝对路径。",
            "## 验证",
            "确认读到的内容符合预期。",
            "## 历史解法",
            "旧做法是 ls 当前目录，文件被移到子目录后失效。",
          ].join("\n"),
        },
      ],
    });
    // 轻度诊断响应：判定异常并升级到深度复盘
    const lightDiagnosisReply = JSON.stringify({
      verdict: "bad",
      reason: "工具读取失败，需沉淀坑",
      metrics: [{ name: "result", verdict: "bad", reason: "读取失败", evidence: {} }],
      recommendDeep: true,
      evidenceSufficient: true,
    });
    const provider = new FakeProvider([
      [
        {
          type: "tool_call",
          call: {
            id: "call_missing_file",
            name: "read",
            arguments: JSON.stringify({ path: "missing.txt" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "已处理" },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: lightDiagnosisReply },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: pitfall },
        { type: "done", stopReason: "end" },
      ],
      [
        {
          type: "tool_call",
          call: {
            id: "call_missing_file_2",
            name: "read",
            arguments: JSON.stringify({ path: "missing.txt" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text", delta: "已处理" },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: lightDiagnosisReply },
        { type: "done", stopReason: "end" },
      ],
      [
        { type: "text", delta: updatedPitfall },
        { type: "done", stopReason: "end" },
      ],
    ], { scriptedMaintenance: true });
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

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "读一下 missing.txt", clientTurnId: "ct-pitfall-1" }),
    });
    assert.equal(first.status, 202);
    const snap = await waitForTurns(server, headers, 1);
    assert.equal(snap.turns[0]?.status, "done");
    assert.equal(snap.turns[0]?.tools[0]?.state, "error");

    type KnowledgeView = { docs: Array<{ type: string; title: string; body: string }> };
    let view: KnowledgeView | null = null;
    for (let attempt = 0; attempt < 1200; attempt += 1) {
      const response = await fetch(server.url + BOT + "/knowledge", { headers });
      if (response.ok) {
        view = (await response.json()) as KnowledgeView;
        if (view.docs.some((doc) => doc.type === "pitfall")) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(view, "knowledge view should be available");
    const recorded = view!.docs.filter((doc) => doc.type === "pitfall");
    assert.equal(recorded.length, 1);
    assert.match(recorded[0]!.title, /ls/);
    assert.match(recorded[0]!.body, /正确做法/);

    // 同一个坑再次出现、解法更新时，原位替换并保留历史解法，不新增文档
    const second = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "再读一次 missing.txt", clientTurnId: "ct-pitfall-2" }),
    });
    assert.equal(second.status, 202);
    await waitForTurns(server, headers, 2);
    let after: KnowledgeView | null = null;
    for (let attempt = 0; attempt < 1200; attempt += 1) {
      const response = await fetch(server.url + BOT + "/knowledge", { headers });
      if (response.ok) {
        after = (await response.json()) as KnowledgeView;
        if (after.docs.some((doc) => doc.body.includes("历史解法"))) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(after, "knowledge view should be available after update");
    const updated = after!.docs.filter((doc) => doc.type === "pitfall");
    assert.equal(updated.length, 1);
    assert.match(updated[0]!.body, /历史解法/);
    assert.match(updated[0]!.body, /grep/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @mention backfill reloads a source bot that is not in memory", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-reload-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const gateControl: { release: (() => void) | null } = { release: null };
    const gate = new Promise<void>((resolve) => {
      gateControl.release = resolve;
    });
    const provider: Provider = {
      id: "gated-mention",
      async *complete(request) {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        await gate;
        yield { type: "text", delta: "helper finished with source out of memory" };
        yield { type: "done", stopReason: "end" };
      },
    };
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

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);

    const routed = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@Helper 查一下", clientTurnId: "ct-reload-mention" }),
    });
    assert.equal(routed.status, 202);

    // Helper 已接手，此时把来源会话从内存里摘掉，模拟尚未懒加载的状态。
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/helper/conversation", { headers })
      ).json()) as { activeTurn?: unknown };
      if (snap.activeTurn) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    (server.manager as unknown as { states: Map<string, unknown> }).states.delete("main");

    gateControl.release?.();
    let shadow:
      | { status: string; forwardedTo?: string; assistant?: { content: string } }
      | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/main/conversation", { headers })
      ).json()) as {
        turns: Array<{
          status: string;
          forwardedTo?: string;
          assistant?: { content: string };
        }>;
      };
      shadow = snap.turns.find((turn) => turn.forwardedTo === "helper");
      if (shadow && shadow.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(shadow?.status, "done", "backfill must survive a source state reload");
    assert.match(shadow?.assistant?.content ?? "", /source out of memory/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: delegation result is not dropped when the source bot is gone", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-delegate-orphan-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const gateControl: { release: (() => void) | null } = { release: null };
    const gate = new Promise<void>((resolve) => {
      gateControl.release = resolve;
    });
    class OrphanDelegationProvider implements Provider {
      readonly id = "orphan-delegation";
      private mainCalls = 0;

      async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
        const system =
          request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
        if (system.includes("fact proposals")) {
          yield { type: "text", delta: '{"facts":[]}' };
          yield { type: "done", stopReason: "end" };
          return;
        }
        if (system.includes("# Helper")) {
          await gate;
          yield { type: "text", delta: "orphan helper result" };
          yield { type: "done", stopReason: "end" };
          return;
        }
        this.mainCalls += 1;
        if (this.mainCalls === 1) {
          yield {
            type: "tool_call",
            call: {
              id: "call_orphan",
              name: "bot_delegate",
              arguments: JSON.stringify({ to: "Helper", task: "完成后再找来源" }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "main done" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new OrphanDelegationProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);

    const first = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "让 Helper 做点事", clientTurnId: "ct-orphan-1" }),
    });
    assert.equal(first.status, 202);
    await waitForTurns(server, headers, 1);

    // 委派自动挂到后台事项；记下事项 id 以便来源 Bot 消失后验证结果仍被持久化。
    const matters = await server.manager.matterList({ includeBackground: true, includeClosed: true });
    const matterId = matters.matters.find((item) => item.title.includes("完成后再找来源"))?.id;
    assert.ok(matterId, "delegation should create a background matter");

    // 委派已在后台运行，此时来源 Bot 从注册表和内存里同时消失。
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/helper/conversation", { headers })
      ).json()) as { activeTurn?: unknown };
      if (snap.activeTurn) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await rm(path.join(dataDir, "bots-registry", "main", "bot.json"));
    (server.manager as unknown as { states: Map<string, unknown> }).states.delete("main");

    gateControl.release?.();
    let result:
      | { done?: boolean; summary?: string }
      | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const detail = await server.manager.matterDetail(matterId!);
      const event = detail.events.find((item) => item.type === "delegation_result");
      if (event?.data) {
        result = event.data as { done?: boolean; summary?: string };
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(result, "result must be persisted to the matter instead of silently dropped");
    assert.equal(result!.done, true);
    assert.match(result!.summary ?? "", /orphan helper result/);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: third turn waits in a short queue instead of failing", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-turn-queue-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    const gateControl: { release: (() => void) | null } = { release: null };
    const gate = new Promise<void>((resolve) => {
      gateControl.release = resolve;
    });
    class GatedQueueProvider implements Provider {
      readonly id = "gated-queue";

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
        await gate;
        yield { type: "text", delta: "queued answer" };
        yield { type: "done", stopReason: "end" };
      }
    }

    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new GatedQueueProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    for (const name of ["Beta", "Gamma"]) {
      const created = await fetch(server.url + "/api/bots", {
        method: "POST",
        headers,
        body: JSON.stringify({ name }),
      });
      assert.equal(created.status, 201);
    }

    const send = (botId: string, input: string, clientTurnId: string) =>
      fetch(server!.url + "/api/bots/" + botId + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId }),
      });

    assert.equal((await send("main", "one", "ct-q-1")).status, 202);
    assert.equal((await send("beta", "two", "ct-q-2")).status, 202);

    // 前两轮占满前台名额；第三轮应排队，而不是立刻 429。
    let thirdSettled = false;
    const third = send("gamma", "three", "ct-q-3").then((response) => {
      thirdSettled = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(thirdSettled, false, "third turn should wait for a free slot");

    gateControl.release?.();
    const thirdResponse = await third;
    assert.equal(thirdResponse.status, 202);
    await waitForTurns(server, headers, 1, "/api/bots/gamma");
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  });

test("web: 归档 Bot 从列表消失、无法对话、可恢复，main 不可归档", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-archive-"));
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

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Temp" }),
    });
    assert.equal(created.status, 201);
    const bot = (await created.json()) as { id: string };
    const botPath = "/api/bots/" + bot.id;

    // main 不可归档
    const mainArchive = await fetch(server.url + "/api/bots/main/archive", {
      method: "POST",
      headers,
    });
    assert.equal(mainArchive.status, 422);

    const archived = await fetch(server.url + botPath + "/archive", { method: "POST", headers });
    assert.equal(archived.status, 200);
    const archivedBody = (await archived.json()) as { status: string };
    assert.equal(archivedBody.status, "retired");

    // 常规列表不再包含它，归档列表包含它
    const listed = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{ id: string }>;
    assert.equal(listed.some((entry) => entry.id === bot.id), false);
    const archivedList = (await (await fetch(server.url + "/api/bots/archived", { headers })).json()) as Array<{ id: string }>;
    assert.ok(archivedList.some((entry) => entry.id === bot.id));

    // 对话接口 404
    const turn = await fetch(server.url + botPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-archive-1" }),
    });
    assert.equal(turn.status, 404);

    // 重启后仍为归档，不会因启动循环崩溃
    await host!.close();
    server = null;
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const afterRestart = (await (await fetch(server.url + "/api/bots/archived", { headers })).json()) as Array<{ id: string }>;
    assert.ok(afterRestart.some((entry) => entry.id === bot.id));

    // 恢复后立即回到对话列表，并可对话
    const restored = await fetch(server.url + botPath + "/restore", { method: "POST", headers });
    assert.equal(restored.status, 200);
    const afterRestore = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{ id: string }>;
    assert.ok(afterRestore.some((entry) => entry.id === bot.id), "恢复后应重新出现在 Bot 列表");
    const restoredTurn = await fetch(server.url + botPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hi", clientTurnId: "ct-archive-2" }),
    });
    assert.equal(restoredTurn.status, 202);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: 彻底删除已归档 Bot 不碰工作区文件，且同名可重建", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-delete-bot-"));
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

    // 工作区里放一个用户文件，删除 Bot 后必须还在
    const userFile = path.join(workspace, "user-keep.txt");
    await writeFile(userFile, "keep me", "utf8");

    const created = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Doomed" }),
    });
    assert.equal(created.status, 201);
    const bot = (await created.json()) as { id: string };
    const botPath = "/api/bots/" + bot.id;

    // 未归档时不能彻底删除
    const premature = await fetch(server.url + botPath + "/delete", { method: "POST", headers });
    assert.equal(premature.status, 409);

    // 归档后彻底删除
    assert.equal((await fetch(server.url + botPath + "/archive", { method: "POST", headers })).status, 200);
    const deleted = await fetch(server.url + botPath + "/delete", { method: "POST", headers });
    assert.equal(deleted.status, 200);
    const result = (await deleted.json()) as { id: string; workspaceUntouched: string | null };
    assert.equal(result.id, bot.id);

    // 归档列表不再包含它
    const archived = (await (await fetch(server.url + "/api/bots/archived", { headers })).json()) as Array<{ id: string }>;
    assert.equal(archived.some((entry) => entry.id === bot.id), false);

    // 用户工作区文件仍在
    assert.equal(await readFile(userFile, "utf8"), "keep me");

    // 重启后不会复活，同名 Bot 可以重建
    await host!.close();
    server = null;
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new FakeProvider([]),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const afterRestart = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{ id: string }>;
    assert.equal(afterRestart.some((entry) => entry.id === bot.id), false);

    const recreated = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Doomed", id: bot.id }),
    });
    assert.equal(recreated.status, 201);
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
});
