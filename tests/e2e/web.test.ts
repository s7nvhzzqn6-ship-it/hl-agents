import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { FactStore, startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { ServerEvent } from "@hl/protocol";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const BOT = "/api/bots/main";



function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
  overrides: Partial<ReturnType<typeof config>> = {},
  options: { allowBash?: boolean } = {},
): Promise<RunningWebServer> {
  return await startWebServer({
    config: { ...config(workspace), ...overrides },
    provider,
    allowBash: options.allowBash ?? false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    port: 0,
  });
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0] ?? "";
}

async function conversation(
  server: RunningWebServer,
  headers: Record<string, string>,
  botPath = BOT,
) {
  const response = await fetch(server.url + botPath + "/conversation", { headers });
  assert.equal(response.status, 200);
  return (await response.json()) as {
    conversation: { botId: string; status: string };
    turns: Array<{
      id: string;
      status: string;
      retryable?: boolean;
      user: { content: string; attachments?: Array<{ name: string; path: string }> };
      userMessages?: Array<{ id: string; content: string }>;
      assistant?: { content: string; deliveryStatus: string };
      usage?: { inputTokens: number };
      tools: Array<{ state: string; preview?: string }>;
    }>;
    activeTurn: {
      assistant?: { content: string };
      userMessages?: Array<{ id: string; content: string }>;
    } | null;
    lastSeq: number;
  };
}

async function waitForTurns(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
  botPath = BOT,
) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const snap = await conversation(server, headers, botPath);
    const last = snap.turns[snap.turns.length - 1];
    if (snap.turns.length >= count && last && last.status !== "running") {
      // 内存里先标 done，落盘 saveNow 紧随其后；读文件的测试需要等它完成
      await new Promise((resolve) => setTimeout(resolve, 25));
      return snap;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

async function waitForFile(
  file: string,
  label: string,
  predicate: (text: string) => boolean,
): Promise<string> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const text = await readFile(file, "utf8");
      if (predicate(text)) return text;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(label + " was not written");
}

async function collectUntilTurnEnd(url: string, cookie: string): Promise<ServerEvent[]> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Cookie: cookie, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: ServerEvent[] = [];
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = chunk
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          const event = JSON.parse(data) as ServerEvent;
          events.push(event);
          if (event.type === "turn.end") return events;
        }
        index = buffer.indexOf("\n\n");
      }
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  return events;
}

class SlowProvider implements Provider {
  readonly id = "slow";
  private readonly delayMs: number;

  constructor(delayMs = 300) {
    this.delayMs = delayMs;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "partial answer" };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.delayMs);
      request.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
    yield { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } };
    yield { type: "done", stopReason: "end" };
  }
}

class PhaseProvider implements Provider {
  readonly id = "phase";
  private calls = 0;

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
      yield {
        type: "tool_call",
        call: {
          id: "call_phase",
          name: "bash",
          arguments: JSON.stringify({ command: "sleep 0.4" }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "完成了" };
    yield { type: "usage", usage: { inputTokens: 2, outputTokens: 1 } };
    yield { type: "done", stopReason: "end" };
  }
}

class CompactProvider implements Provider {
  readonly id = "compact";
  private readonly turns: ProviderEvent[][];

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns.map((turn) => [...turn]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    if (request.messages[0]?.content.includes("long-term summary")) {
      yield { type: "text", delta: "compacted summary" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("CompactProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}

test("web: auth, continuous conversation, streaming and persistence", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-ws-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new FakeProvider([
      [
        { type: "text", delta: "hello from fake" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
        { type: "done", stopReason: "end" },
      ],
    ]);
    server = await start(workspace, dataDir, provider);
    assert.equal((await fetch(server.url + "/api/health")).status, 200);
    assert.equal((await fetch(server.url + "/api/bots")).status, 401);

    const cookie = await authCookie(server);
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

    await server.close();
    server = null;

    server = await start(workspace, dataDir, new FakeProvider([]));
    const restored = await conversation(server, headers);
    assert.equal(restored.turns[0]?.status, "done");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: tool result is stored and exposed", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tool-"));
  const dataDir = path.join(workspace, "web");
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
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot summary exposes working phase and last completed turn", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-phase-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new PhaseProvider(), {}, { allowBash: true });
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bootstrap code is one-time and cookie is HttpOnly", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-auth-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const first = await fetch(server.bootstrapUrl, { redirect: "manual" });
    assert.equal(first.status, 302);
    const cookie = first.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=/);
    const second = await fetch(server.bootstrapUrl, { redirect: "manual" });
    assert.equal(second.status, 401);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: active turn is visible while streaming", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-active-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new SlowProvider(400));
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: interrupted turn is recovered and requires a new clientTurnId", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-resume-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [{ type: "text", delta: "before crash" }, { type: "done", stopReason: "end" }],
      ]),
    );
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    await server.close();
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
        tools: [],
      },
    ];
    record.clientTurns = { "ct-dead": { turnId: "turn-dead", status: "running" } };
    await writeFile(file, JSON.stringify(record, null, 2));

    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [{ type: "text", delta: "fresh run" }, { type: "done", stopReason: "end" }],
      ]),
    );
    const recovered = await conversation(server, headers);
    assert.equal(recovered.turns[0]?.status, "interrupted");
    assert.equal(recovered.turns[0]?.retryable, true);
    assert.equal(recovered.turns[0]?.assistant?.content, "partial text");
    assert.equal(recovered.activeTurn, null);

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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: unknown bot SSE returns JSON 404 before headers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-sse404-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const cookie = await authCookie(server);
    const response = await fetch(server.url + "/api/bots/nope/events", {
      headers: { Cookie: cookie, Accept: "text/event-stream" },
    });
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "BOT_NOT_FOUND");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: close aborts the running turn and persists it", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-close-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new SlowProvider(5000));
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);
    await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "slow", clientTurnId: "ct-close" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await server.close();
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: model and workspace settings update and survive restart", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-settings-"));
  const altWorkspace = path.join(workspace, "alt");
  await mkdir(altWorkspace, { recursive: true });
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    await writeFile(path.join(altWorkspace, "only-in-alt.txt"), "alt content\n");
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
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
    );
    const cookie = await authCookie(server);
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

    await server.close();
    server = null;
    server = await start(workspace, dataDir, new FakeProvider([]));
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: long conversation is compacted into a summary", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-compact-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const turn = (): ProviderEvent[] => [
      { type: "text", delta: "A".repeat(600) },
      { type: "usage", usage: { inputTokens: 100, outputTokens: 100 } },
      { type: "done", stopReason: "end" },
    ];
    const provider = new CompactProvider([turn(), turn(), turn(), turn(), turn()]);
    server = await start(workspace, dataDir, provider, { maxContextChars: 1000 });
    const cookie = await authCookie(server);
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
    assert.equal(record.summary, "compacted summary");
    assert.ok(record.messages.length <= 7, "old turns should be removed");
    assert.equal(record.messages[0]?.role, "system");
    assert.equal(
      record.messages.some((message) => message.content === "turn 1"),
      false,
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: create a second bot and keep conversations isolated", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-multibot-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [
          { type: "text", delta: "from-researcher" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const cookie = await authCookie(server);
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
        avatar: { shape: "hex", color: "#1084FE" },
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as {
      id: string;
      name: string;
      avatar?: { shape: string; color: string };
    };
    assert.equal(createdBody.id, "researcher");
    assert.equal(createdBody.name, "Researcher");
    assert.deepEqual(createdBody.avatar, { shape: "hex", color: "#1084FE" });

    const listed = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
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
    await server.close();
    server = null;
    server = await start(workspace, dataDir, new FakeProvider([]));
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: user inbox records replies and failures with unread counts", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-inbox-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [
          { type: "text", delta: "inbox reply body" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const send = async (clientTurnId: string): Promise<number> => {
      const response = await fetch(server!.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "hello", clientTurnId }),
      });
      return response.status;
    };

    assert.equal(await send("ct-inbox-ok"), 202);
    await waitForTurns(server, headers, 1);

    // 第二个 turn：provider 无输出 → 失败送达
    assert.equal(await send("ct-inbox-fail"), 202);
    await waitForTurns(server, headers, 2);

    // inbox 写入与 turn 落盘异步完成，轮询等待两条条目
    let view: {
      entries: Array<{ type: string; read: boolean; title: string; botId: string }>;
      unreadTotal: number;
    } | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = (await (await fetch(server.url + "/api/inbox", { headers })).json()) as {
        entries: Array<{ type: string; read: boolean; title: string; botId: string }>;
        unreadTotal: number;
      };
      if (current.unreadTotal >= 2) {
        view = current;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(view, "inbox should have two entries");
    assert.equal(view!.unreadTotal, 2);
    assert.deepEqual(
      view!.entries.map((entry) => entry.type).sort(),
      ["failure", "reply"],
    );
    assert.ok(view!.entries.some((entry) => entry.title.includes("inbox reply body")));

    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
      unread: number;
    }>;
    assert.equal(bots[0]?.unread, 2);

    const marked = (await (
      await fetch(server.url + "/api/inbox/read", {
        method: "POST",
        headers,
        body: JSON.stringify({ botId: "main" }),
      })
    ).json()) as { unreadTotal: number };
    assert.equal(marked.unreadTotal, 0);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: @mention routes the message to the target bot", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-mention-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [
          { type: "text", delta: "helper ack" },
          { type: "done", stopReason: "end" },
        ],
        [
          { type: "text", delta: "main ack" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const cookie = await authCookie(server);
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
    assert.ok(shadow, "shadow turn should be completed with a condensed summary");
    assert.equal(shadow!.turns[0]?.assistant?.content, "委托结论：已完成");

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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: soul persona, git memory and main-bot admin tools", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tobs-"));
  const dataDir = path.join(workspace, "web");
  const memoryPath = path.join(dataDir, "bots-registry", "main", "memory", "MEMORY.md");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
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
    );
    const cookie = await authCookie(server);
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
    for (let attempt = 0; attempt < 50; attempt += 1) {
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: per-bot turn limits are configurable", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-limits-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new FakeProvider([]));
    const cookie = await authCookie(server);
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
    for (const body of [{ maxSteps: 0 }, { maxSteps: 51 }, { maxToolCalls: -1 }, { maxToolCalls: 201 }]) {
      const bad = await fetch(server.url + BOT + "/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(bad.status, 422, JSON.stringify(body));
    }
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot_delegate returns immediately and delivers the result later", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-botdelegate-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    class AsyncDelegationProvider implements Provider {
      readonly id = "async-delegation";
      private mainCalls = 0;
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
        if (system.includes("# Helper")) {
          await this.helperGate;
          yield { type: "text", delta: "目录里只有 demo 文件" };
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
            message.content.includes("[后台委派结果]") &&
            message.content.includes("demo"),
        );
        yield {
          type: "text",
          delta: remembered ? "Helper 说目录里只有 demo 文件" : "我没有收到委派结果",
        };
        yield { type: "done", stopReason: "end" };
      }
    }

    const provider = new AsyncDelegationProvider();
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    // 默认主 Bot 只走 TaskBrief 派发；bot_delegate 仅在非默认 main Bot 上兼容保留。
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

    // 放行 Helper，结果随后自动出现在主对话
    provider.releaseHelper();
    let recorded: { forwardedTo?: string; status: string; assistant?: { content: string } } | null =
      null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snap = (await (
        await fetch(server.url + delegatorPath + "/conversation", { headers })
      ).json()) as {
        turns: Array<{ forwardedTo?: string; status: string; assistant?: { content: string } }>;
      };
      recorded = snap.turns.find((entry) => entry.forwardedTo === helper.id) ?? null;
      if (recorded) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(recorded, "source should receive the async delegation result");
    assert.equal(recorded.status, "done");
    assert.match(recorded.assistant?.content ?? "", /demo/);

    helperSnap = (await (
      await fetch(server.url + "/api/bots/" + helper.id + "/conversation", { headers })
    ).json()) as { activeTurn?: unknown; turns: Array<{ forwardedBy?: string; assistant?: { content: string } }> };
    assert.equal(helperSnap.turns[0]?.forwardedBy, delegator.id);
    assert.equal(helperSnap.turns[0]?.assistant?.content, "目录里只有 demo 文件");

    // 委派结果也进入主 Bot 的上下文，后续提问能引用
    const third = await fetch(server.url + delegatorPath + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "刚才 Helper 说了什么", clientTurnId: "ct-delegate-3" }),
    });
    assert.equal(third.status, 202);
    const finalSnap = await waitForTurns(server, headers, 3, delegatorPath);
    assert.match(finalSnap.turns[2]?.assistant?.content ?? "", /demo/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: renamed display name stays addressable by @mention", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-rename-mention-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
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
    );
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot_delegate resolves the renamed display name", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-rename-delegate-"));
  const dataDir = path.join(workspace, "web");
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

    server = await start(workspace, dataDir, new DelegateByNameProvider());
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: steering injects a user message into the running turn", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-steer-"));
  const dataDir = path.join(workspace, "web");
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
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: per-bot tool toggles restrict the runtime toolset", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-tools-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([
        [
          {
            type: "tool_call",
            call: { id: "call_write", name: "write", arguments: JSON.stringify({ path: "x.txt", content: "hi" }) },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [{ type: "text", delta: "done" }, { type: "done", stopReason: "end" }],
      ]),
    );
    const cookie = await authCookie(server);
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: attachments upload into workspace and enter the model input", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-attach-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(
      workspace,
      dataDir,
      new FakeProvider([[{ type: "text", delta: "got it" }, { type: "done", stopReason: "end" }]]),
    );
    const cookie = await authCookie(server);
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
      await readFile(path.join(dataDir, "bots", "main", "conversation.json"), "utf8"),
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
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


class CheckpointProvider implements Provider {
  readonly id = "checkpoint";
  private readonly turns: ProviderEvent[][];

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns.map((turn) => [...turn]);
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.content ?? "";
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "整理记忆方案",
          openCommitments: [{ text: "周五前交评审稿" }],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "补 C1 测试",
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("CheckpointProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}

test("web: session state is written at the first budget checkpoint", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-checkpoint-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const turn = (): ProviderEvent[] => [
      { type: "text", delta: "A".repeat(1200) },
      { type: "done", stopReason: "end" },
    ];
    // 预算按「system prompt + 对话消息」总字符计算；prompt 随功能增长，
    // 这里留出余量，让两轮对话稳定落在 45%~70% 之间。
    server = await start(workspace, dataDir, new CheckpointProvider([turn(), turn()]), {
      maxContextChars: 5000,
    });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    for (let index = 1; index <= 2; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: "第 " + index + " 轮", clientTurnId: "ct-cp-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index);
    }

    const stateFile = path.join(
      dataDir,
      "bots-registry",
      "main",
      "memory",
      "structured",
      "session-state.json",
    );
    const state = JSON.parse(await readFile(stateFile, "utf8")) as {
      currentTopic: string;
      nextAction: string;
      schemaVersion: number;
    };
    assert.equal(state.currentTopic, "整理记忆方案");
    assert.equal(state.nextAction, "补 C1 测试");
    assert.equal(state.schemaVersion, 1);

    const record = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "conversation.json"), "utf8"),
    ) as { checkpoint?: { covered: number; fired: number[] } };
    assert.deepEqual(record.checkpoint?.fired, [0.2, 0.45]);
    assert.equal(record.checkpoint?.covered, 2);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


class RebuildProvider implements Provider {
  readonly id = "rebuild";
  rebuiltSystem = "";

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.content ?? "";
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "准备周五评审",
          openCommitments: [{ text: "周五前交评审稿", due: "2026-11-28" }],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "整理评审稿",
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("long-term summary")) {
      yield { type: "text", delta: "compacted summary" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const input = lastUser?.content ?? "";
    if (input.includes("接下来做什么")) {
      this.rebuiltSystem = request.messages.map((message) => message.content).join("\n");
      const known = this.rebuiltSystem.includes("周五前交评审稿");
      yield { type: "text", delta: known ? "接着整理评审稿" : "没有相关记忆" };
    } else {
      yield { type: "text", delta: "A".repeat(600) };
    }
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } };
    yield { type: "done", stopReason: "end" };
  }
}

test("web: rebuilt window keeps the current commitment (C1)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-rebuild-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new RebuildProvider();
    server = await start(workspace, dataDir, provider, { maxContextChars: 1000 });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const inputs = ["周五前要交评审稿，帮我记着", "另外把文档也看看", "接下来做什么"];
    for (let index = 0; index < inputs.length; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: inputs[index], clientTurnId: "ct-rebuild-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }

    const snap = await conversation(server, headers);
    assert.equal(snap.turns[2]?.assistant?.content, "接着整理评审稿");
    assert.match(provider.rebuiltSystem, /Current session state \(structured\)/);
    assert.match(provider.rebuiltSystem, /周五前交评审稿/);
    assert.match(provider.rebuiltSystem, /Conversation summary so far/);
    assert.match(provider.rebuiltSystem, /compacted summary/);
    assert.equal(provider.rebuiltSystem.includes("周五前要交评审稿，帮我记着"), false);

    const record = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "conversation.json"), "utf8"),
    ) as {
      summary?: string;
      messages: Array<{ role: string; content: string }>;
      checkpoint?: { covered: number; fired: number[] };
    };
    assert.equal(record.summary, "compacted summary");
    assert.equal(
      record.messages.some((message) => message.content === "周五前要交评审稿，帮我记着"),
      false,
    );
    assert.deepEqual(record.checkpoint, { covered: 0, fired: [] });
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


class RememberProvider implements Provider {
  readonly id = "remember";
  factCalls = 0;
  systems: string[] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.content ?? "";
    if (system.includes("fact proposals")) {
      this.factCalls += 1;
      const prompt = request.messages.map((message) => message.content).join("\n");
      const facts: Array<{ key: string; body: string; volatility: string }> = [];
      if (prompt.includes("产品经理")) {
        facts.push({ key: "user.job", body: "产品经理", volatility: "evolving" });
      } else if (prompt.includes("做产品")) {
        facts.push({ key: "user.job", body: "做产品", volatility: "evolving" });
      }
      if (prompt.includes("喜欢用中文")) {
        facts.push({ key: "user.preferred_language", body: "中文", volatility: "persistent" });
      }
      yield { type: "text", delta: JSON.stringify({ facts }) };
      yield { type: "done", stopReason: "end" };
      return;
    }
    this.systems.push(
      [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "",
    );
    yield { type: "text", delta: "好的" };
    yield { type: "done", stopReason: "end" };
  }
}

test("web: explicit remember writes evidenced facts and revokes the same key", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-facts-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new RememberProvider();
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    for (const [index, input] of [
      "记住：我现在做产品，喜欢用中文",
      "记住：我升职做产品经理了",
    ].entries()) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-fact-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }
    const snap = await conversation(server, headers);
    const file = path.join(
      dataDir,
      "bots-registry",
      "main",
      "memory",
      "structured",
      "facts.jsonl",
    );
    const raw = await waitForFile(file, "facts", (text) => text.includes("产品经理"));
    assert.equal(provider.factCalls, 2);
    const lines = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        id: string;
        key: string;
        body: string;
        status: string;
        source: string;
        evidenceIds: string[];
        supersedesId?: string;
        volatility: string;
      });
    assert.equal(lines.length, 4, "audit log keeps the superseded version");
    const records = [...new Map(lines.map((record) => [record.id, record])).values()];
    assert.equal(records.length, 3);
    const job = records.filter((record) => record.key === "user.job");
    assert.equal(job.length, 2);
    assert.equal(job[0]?.status, "superseded");
    assert.equal(job[1]?.status, "active");
    assert.equal(job[1]?.body, "产品经理");
    assert.equal(job[1]?.supersedesId, job[0]?.id);
    assert.equal(job[1]?.source, "user_explicit");
    assert.equal(job[1]?.volatility, "evolving");
    assert.deepEqual(job[1]?.evidenceIds, [snap.turns[1]?.user && (snap.turns[1].user as { id?: string }).id]);
    const language = records.find((record) => record.key === "user.preferred_language");
    assert.equal(language?.body, "中文");
    assert.equal(language?.status, "active");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: ordinary chat does not create long-term facts (C5)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-nofact-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new RememberProvider();
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "今天天气不错", clientTurnId: "ct-nofact" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);
    await waitForFile(
      path.join(dataDir, "bots-registry", "main", "memory", "structured", "episodes.jsonl"),
      "episode",
      (text) => text.includes("今天天气不错"),
    );
    assert.equal(provider.factCalls, 0);
    await assert.rejects(
      readFile(path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl"), "utf8"),
      /ENOENT/,
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: facts survive restart, revoke old values and project to MEMORY.md (C2/C3)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-fact-restart-"));
  const dataDir = path.join(workspace, "web");
  const memoryPath = path.join(dataDir, "bots-registry", "main", "memory", "MEMORY.md");
  const factsPath = path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl");
  const pendingPath = path.join(
    dataDir,
    "bots-registry",
    "main",
    "memory",
    "structured",
    "pending.jsonl",
  );
  let server: RunningWebServer | null = null;
  try {
    const first = new RememberProvider();
    server = await start(workspace, dataDir, first);
    let cookie = await authCookie(server);
    let headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    let response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我现在做产品", clientTurnId: "ct-fact-r1" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);
    await waitForFile(factsPath, "fact", (text) => text.includes("做产品"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");
    await server.close();
    server = null;

    // 手写笔记必须保留，投影只维护标记块
    await writeFile(memoryPath, "# 核心记忆\n\n手写笔记：周五复盘。\n", "utf8");

    const second = new RememberProvider();
    server = await start(workspace, dataDir, second);
    cookie = await authCookie(server);
    headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    // 新进程：生效事实要随 system prompt 注入
    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "我现在做什么工作", clientTurnId: "ct-fact-r2" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 2);
    assert.match(second.systems[0] ?? "", /\[user\.job\] 做产品/);

    // 同键纠正：旧条撤销，新条生效
    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我升职做产品经理了", clientTurnId: "ct-fact-r3" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 3);
    await waitForFile(factsPath, "fact", (text) => text.includes("产品经理"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");
    assert.equal(second.factCalls, 1);

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "我现在做什么工作", clientTurnId: "ct-fact-r4" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 4);
    assert.match(second.systems[2] ?? "", /\[user\.job\] 产品经理/);
    assert.doesNotMatch(second.systems[2] ?? "", /做产品/);

    const memory = await readFile(memoryPath, "utf8");
    assert.match(memory, /手写笔记：周五复盘。/);
    assert.match(memory, /\`user\.job\` 产品经理/);
    assert.doesNotMatch(memory, /做产品/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


class HistoryProvider implements Provider {
  readonly id = "history";
  historyCalls = 0;
  answers: string[] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0]?.content ?? "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("long-term summary")) {
      yield { type: "text", delta: "compacted summary" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("structured session state")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          currentTopic: "历史检索",
          openCommitments: [],
          constraints: [],
          decisions: [],
          pendingQuestions: [],
          corrections: [],
          nextAction: "",
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }

    const last = request.messages[request.messages.length - 1];
    if (last?.role === "tool") {
      const content = last.content;
      let answer = "没有相关记录";
      if (content.includes("No matching history")) answer = "我不知道";
      else if (content.includes("ABC-42")) answer = "项目代号是 ABC-42";
      else if (content.includes("100") && content.includes("120")) answer = "先 100 万，后来 120 万";
      else if (content.includes("做方案") && content.includes("做原型")) answer = "先做方案";
      this.answers.push(answer);
      yield { type: "text", delta: answer };
      yield { type: "done", stopReason: "end" };
      return;
    }

    const lastUser =
      [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
    let query = "";
    if (lastUser.includes("代号") && /什么|？|\?/.test(lastUser)) query = "项目代号";
    else if (lastUser.includes("护照")) query = "护照号";
    else if (lastUser.includes("哪个高")) query = "预算";
    else if (lastUser.includes("哪件事")) query = "做方案 做原型";
    if (query) {
      this.historyCalls += 1;
      yield {
        type: "tool_call",
        call: {
          id: "call-history-" + this.historyCalls,
          name: "history_search",
          arguments: JSON.stringify({ query }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }

    yield { type: "text", delta: "A".repeat(600) };
    yield { type: "done", stopReason: "end" };
  }
}

test("web: recalls details dropped by compaction and refuses unknown facts (C4/C7)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-history-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const provider = new HistoryProvider();
    server = await start(workspace, dataDir, provider, { maxContextChars: 1000 });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const inputs = ["项目代号是 ABC-42，先放这", "继续看看文档", "项目代号是什么"];
    for (let index = 0; index < inputs.length; index += 1) {
      const response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input: inputs[index], clientTurnId: "ct-hist-" + index }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, index + 1);
    }

    let snap = await conversation(server, headers);
    assert.equal(snap.turns[2]?.assistant?.content, "项目代号是 ABC-42");
    assert.equal(provider.historyCalls, 1);

    // 摘要与当前窗口都没有这条细节，检索必须回到完整历史
    const record = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "conversation.json"), "utf8"),
    ) as { summary?: string; messages: Array<{ role: string; content: string }> };
    assert.equal(record.summary, "compacted summary");
    assert.equal(
      record.messages.some((message) => message.content === "项目代号是 ABC-42，先放这"),
      false,
    );

    const unknown = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "我上次说的护照号是多少", clientTurnId: "ct-hist-unknown" }),
    });
    assert.equal(unknown.status, 202);
    await waitForTurns(server, headers, 4);
    snap = await conversation(server, headers);
    assert.equal(snap.turns[3]?.assistant?.content, "我不知道");
    assert.equal(provider.historyCalls, 2);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: compares facts across a restart using the episode timeline (C6/C8)", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-history2-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    let provider = new HistoryProvider();
    server = await start(workspace, dataDir, provider);
    let cookie = await authCookie(server);
    let headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    let response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "预算先按 100 万算", clientTurnId: "ct-hist-a1" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);
    await server.close();
    server = null;

    provider = new HistoryProvider();
    server = await start(workspace, dataDir, provider);
    cookie = await authCookie(server);
    headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "预算改成 120 万", clientTurnId: "ct-hist-a2" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 2);

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "两次预算哪个高", clientTurnId: "ct-hist-a3" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 3);
    const snap = await conversation(server, headers);
    assert.equal(snap.turns[2]?.assistant?.content, "先 100 万，后来 120 万");
    assert.equal(provider.historyCalls, 1);

    for (const [index, input] of ["第一件事先做方案", "后来改成做原型"].entries()) {
      response = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-hist-a" + (4 + index) }),
      });
      assert.equal(response.status, 202);
      await waitForTurns(server, headers, 4 + index);
    }

    response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "先做方案还是做原型，哪件事在前", clientTurnId: "ct-hist-a6" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 6);
    const later = await conversation(server, headers);
    assert.equal(later.turns[5]?.assistant?.content, "先做方案");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: pending consolidation survives a restart", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-pending-"));
  const dataDir = path.join(workspace, "web");
  const factsPath = path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl");
  const pendingPath = path.join(
    dataDir,
    "bots-registry",
    "main",
    "memory",
    "structured",
    "pending.jsonl",
  );
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new RememberProvider());
    let cookie = await authCookie(server);
    let headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const response = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我现在做产品", clientTurnId: "ct-pending-1" }),
    });
    assert.equal(response.status, 202);
    await waitForTurns(server, headers, 1);

    // 空闲整合有 250ms 延迟，关闭前应还在队列里
    const queued = await readFile(pendingPath, "utf8");
    assert.ok(queued.trim().split("\n").length >= 2);
    await server.close();
    server = null;

    const second = new RememberProvider();
    server = await start(workspace, dataDir, second);
    cookie = await authCookie(server);
    headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    await waitForFile(factsPath, "fact", (text) => text.includes("做产品"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});


test("web: memory API lists, edits and forgets facts", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-memory-api-"));
  const dataDir = path.join(workspace, "web");
  const factsPath = path.join(dataDir, "bots-registry", "main", "memory", "structured", "facts.jsonl");
  const pendingPath = path.join(
    dataDir,
    "bots-registry",
    "main",
    "memory",
    "structured",
    "pending.jsonl",
  );
  const memoryPath = path.join(dataDir, "bots-registry", "main", "memory", "MEMORY.md");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new RememberProvider());
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记住：我现在做产品", clientTurnId: "ct-memory-api" }),
    });
    assert.equal(turn.status, 202);
    await waitForTurns(server, headers, 1);
    await waitForFile(factsPath, "fact", (text) => text.includes("做产品"));
    await waitForFile(pendingPath, "queue drained", (text) => text.trim() === "");

    const factsUrl = server.url + BOT + "/memory/facts";
    const listed = (await (await fetch(factsUrl, { headers })).json()) as {
      facts: Array<{ id: string; key: string; body: string; status: string }>;
      pendingCount: number;
    };
    assert.equal(listed.pendingCount, 0);
    const active = listed.facts.filter((fact) => fact.status === "active");
    assert.equal(active.length, 1);
    assert.equal(active[0]?.key, "user.job");

    const edited = (await (
      await fetch(factsUrl + "/" + active[0]!.id, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ body: "做产品经理" }),
      })
    ).json()) as {
      facts: Array<{ id: string; body: string; status: string; supersedesId?: string }>;
    };
    const editedActive = edited.facts.filter((fact) => fact.status === "active");
    assert.equal(editedActive.length, 1);
    assert.equal(editedActive[0]?.body, "做产品经理");
    assert.ok(editedActive[0]?.supersedesId);

    const memoryAfterEdit = await readFile(memoryPath, "utf8");
    assert.match(memoryAfterEdit, /做产品经理/);
    assert.doesNotMatch(memoryAfterEdit, /- `user\.job` 做产品\n/);

    const episodes = (await (
      await fetch(server.url + BOT + "/memory/episodes?limit=10", { headers })
    ).json()) as { episodes: Array<{ body: string }> };
    assert.ok(episodes.episodes.some((episode) => episode.body.includes("做产品")));

    const invalid = await fetch(factsUrl + "/" + editedActive[0]!.id, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ body: "  " }),
    });
    assert.equal(invalid.status, 422);

    const forgotten = (await (
      await fetch(factsUrl + "/" + editedActive[0]!.id, { method: "DELETE", headers })
    ).json()) as { facts: Array<{ status: string }> };
    assert.equal(forgotten.facts.filter((fact) => fact.status === "active").length, 0);
    const memoryAfterForget = await readFile(memoryPath, "utf8");
    assert.doesNotMatch(memoryAfterForget, /hl:facts:begin/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("web: bot knowledge base is independent from memory and usable by tools", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-knowledge-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    class KnowledgeProvider implements Provider {
      readonly id = "knowledge";
      private calls = 0;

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
          yield {
            type: "tool_call",
            call: {
              id: "call_kb_write",
              name: "knowledge_write",
              arguments: JSON.stringify({
                title: "HTTP 超时排查",
                type: "pitfall",
                tags: ["http", "timeout"],
                body: "## 结论\n\n先查代理再查服务端。",
                mode: "create",
              }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        if (this.calls === 2) {
          yield {
            type: "tool_call",
            call: {
              id: "call_kb_search",
              name: "knowledge_search",
              arguments: JSON.stringify({ query: "超时", limit: 5 }),
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text", delta: "已从专属知识库找到超时排查经验。" };
        yield { type: "done", stopReason: "end" };
      }
    }

    server = await start(workspace, dataDir, new KnowledgeProvider());
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    const kb = server.url + BOT + "/knowledge";

    const created = await fetch(kb + "/docs", {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "网络超时处理",
        type: "pitfall",
        tags: ["network"],
        body: "## 结论\n\n先看 DNS，再看代理。",
        status: "active",
      }),
    });
    assert.equal(created.status, 201);
    const doc = (await created.json()) as { id: string };
    assert.match(doc.id, /^pitfalls\//);

    const view = (await (await fetch(kb, { headers })).json()) as {
      summary: { total: number; active: number };
    };
    assert.equal(view.summary.total, 1);
    assert.equal(view.summary.active, 1);

    const search = await fetch(kb + "/search", {
      method: "POST",
      headers,
      body: JSON.stringify({ query: "network" }),
    });
    assert.equal(search.status, 200);
    const searchBody = (await search.json()) as { results: Array<{ id: string }> };
    assert.equal(searchBody.results[0]?.id, doc.id);

    const exported = await fetch(kb + "/export?format=zip&scope=bot", { headers });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-type") ?? "", /application\/zip/);

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "记一条知识并查一下", clientTurnId: "ct-kb" }),
    });
    assert.equal(turn.status, 202);
    const done = await waitForTurns(server, headers, 1);
    assert.match(done.turns[0]?.assistant?.content ?? "", /专属知识库/);

    const afterBot = (await (await fetch(kb, { headers })).json()) as {
      summary: { total: number };
    };
    assert.equal(afterBot.summary.total, 2);

    const archived = await fetch(kb + "/docs/" + encodeURIComponent(doc.id), {
      method: "DELETE",
      headers,
    });
    assert.equal(archived.status, 200);
    const afterArchive = (await (
      await fetch(kb + "/search", {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "network" }),
      })
    ).json()) as { results: unknown[] };
    assert.equal(afterArchive.results.length, 0);

    const memoryCommit = await fetch(server.url + BOT + "/memory", { headers });
    assert.equal(memoryCommit.status, 200);
    const knowledgeCommit = await fetch(kb + "/commits", { headers });
    assert.equal(knowledgeCommit.status, 200);
    const knowledgeCommitBody = (await knowledgeCommit.json()) as { commits: unknown[] };
    assert.equal(knowledgeCommitBody.commits.length > 0, true);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

class PrefixProvider implements Provider {
  readonly id = "prefix";
  readonly requests: Array<{
    system: string;
    tools: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  private readonly script: ProviderEvent[][];

  constructor(script: ProviderEvent[][]) {
    this.script = script;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push({
      system: request.messages.find((message) => message.role === "system")?.content ?? "",
      tools: JSON.stringify(request.tools),
      messages: request.messages.map((message) => ({
        role: message.role,
        content:
          message.content +
          (message.toolCalls?.length
            ? " [tool:" + message.toolCalls.map((call) => call.name).join(",") + "]"
            : ""),
      })),
    });
    const turn = this.script.shift();
    if (!turn) throw new Error("PrefixProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}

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
