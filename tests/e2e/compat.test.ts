import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer, WebServerOptions } from "@hl/host";
import type { ConversationSnapshot, TaskView, WebMeta } from "@hl/protocol";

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
  provider: Provider,
  compat?: WebServerOptions["compat"],
): Promise<RunningWebServer> {
  return await startWebServer({
    config: config(workspace),
    provider,
    allowBash: false,
    dataDir: path.join(workspace, "web"),
    botsDir: path.join(workspace, "web", "bots-registry"),
    port: 0,
    ...(compat ? { compat } : {}),
  });
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0] ?? "";
}

async function writeBot(
  botsDir: string,
  id: string,
  definition: Record<string, unknown>,
): Promise<void> {
  const dir = path.join(botsDir, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "bot.json"), JSON.stringify(definition, null, 2), "utf8");
}

function mainBot(id: string, name: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name,
    kind: "main",
    roleId: "principal",
    status: "active",
  };
}

async function seedBots(botsDir: string): Promise<void> {
  await writeBot(botsDir, "main", mainBot("main", "主助手"));
  await writeBot(botsDir, "research", mainBot("research", "研究助手"));
  await writeBot(botsDir, "health", {
    schemaVersion: 1,
    id: "health",
    name: "健康助手",
    kind: "sub",
    parentId: "main",
    roleId: "specialist",
    purpose: "预约与体检",
    status: "active",
    specialist: {
      domain: "health",
      capabilities: ["预约挂号"],
      tools: [],
      memoryScope: { readKeys: ["user.health"], writeKeys: ["user.health"], privateNotes: true },
      mayWriteSharedFacts: false,
      mayContactUser: false,
      mayContactSpecialists: false,
    },
  });
}

class ScriptProvider implements Provider {
  readonly id = "compat-scripted";
  private readonly queue: Array<(request: CompletionRequest) => ProviderEvent[]>;

  constructor(queue: Array<(request: CompletionRequest) => ProviderEvent[]>) {
    this.queue = [...queue];
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const script = this.queue.shift();
    if (!script) throw new Error("ScriptProvider: no scripted turn left");
    for (const event of script(request)) yield event;
  }
}

async function waitForTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  botId: string,
): Promise<ConversationSnapshot> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/" + botId + "/conversation", {
      headers,
    });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as ConversationSnapshot;
    if (snapshot.turns.length > 0 && snapshot.turns.every((turn) => turn.status !== "running")) {
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

test("compat: default config hides multi-main and refuses legacy entries", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-compat-off-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    server = await start(
      workspace,
      new ScriptProvider([
        () => [
          {
            type: "tool_call",
            call: {
              id: "call_delegate",
              name: "bot_delegate",
              arguments: JSON.stringify({ to: "research", task: "调研竞品" }),
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        () => [
          { type: "text", delta: "自由委派已关闭，我改用任务分派。" },
          { type: "done", stopReason: "end" },
        ],
      ]),
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };

    const meta = (await (await fetch(server.url + "/api/meta", { headers })).json()) as WebMeta;
    assert.deepEqual(meta.compat, { mentions: false, multiMain: false });

    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(
      bots.map((bot) => bot.id),
      ["main"],
    );

    const create = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "新助手" }),
    });
    assert.equal(create.status, 403);
    assert.equal(((await create.json()) as { error: { code: string } }).error.code, "COMPAT_DISABLED");

    const hidden = await fetch(server.url + "/api/bots/research", { headers });
    assert.equal(hidden.status, 403);
    assert.equal(((await hidden.json()) as { error: { code: string } }).error.code, "COMPAT_DISABLED");

    const mention = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@research 调研竞品", clientTurnId: "ct-mention" }),
    });
    assert.equal(mention.status, 403);
    assert.equal(((await mention.json()) as { error: { code: string } }).error.code, "COMPAT_DISABLED");

    // 专助手设置仍可读（只读管理），但直连 Turn 恒被拒
    const healthSettings = await fetch(server.url + "/api/bots/health/settings", { headers });
    assert.equal(healthSettings.status, 200);
    const direct = await fetch(server.url + "/api/bots/health/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "你好", clientTurnId: "ct-direct" }),
    });
    assert.equal(direct.status, 403);
    assert.equal(
      ((await direct.json()) as { error: { code: string } }).error.code,
      "BOT_NOT_USER_FACING",
    );

    // bot_delegate 工具即使被模型调用也只能拿到明确提示
    const turnResponse = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "让研究助手调研竞品", clientTurnId: "ct-delegate" }),
    });
    assert.equal(turnResponse.status, 202);
    const snapshot = await waitForTurn(server, headers, "main");
    const tool = snapshot.turns[0]?.tools.find((entry) => entry.name === "bot_delegate");
    assert.ok(tool);
    assert.equal(tool.state, "error");
    assert.equal(tool.errorCode, "COMPAT_DISABLED");
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("compat: explicitly enabled switches restore advanced entry points", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-compat-on-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    server = await start(
      workspace,
      new ScriptProvider([
        () => [
          { type: "text", delta: "研究结论：竞品 A 领先" },
          { type: "done", stopReason: "end" },
        ],
      ]),
      { mentions: true, multiMain: true },
    );
    const headers = { "content-type": "application/json", cookie: await authCookie(server) };

    const meta = (await (await fetch(server.url + "/api/meta", { headers })).json()) as WebMeta;
    assert.deepEqual(meta.compat, { mentions: true, multiMain: true });

    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(bots.map((bot) => bot.id).sort(), ["main", "research"]);

    const create = await fetch(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "临时助手" }),
    });
    assert.equal(create.status, 201);

    const forwarded = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "@research 调研竞品", clientTurnId: "ct-mention-on" }),
    });
    assert.equal(forwarded.status, 202);
    const result = (await forwarded.json()) as { deliveredTo?: string };
    assert.equal(result.deliveredTo, "research");
    const snapshot = await waitForTurn(server, headers, "research");
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /竞品 A 领先/);
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

function shadowTurn(input: {
  id: string;
  target: string;
  content: string;
  reply: string;
  startedAt: number;
}): Record<string, unknown> {
  return {
    id: input.id,
    botId: "main",
    clientTurnId: "legacy-" + input.id,
    status: "done",
    startedAt: input.startedAt,
    endedAt: input.startedAt + 1_000,
    forwardedTo: input.target,
    user: {
      id: "msg-" + input.id,
      role: "user",
      content: input.content,
      createdAt: input.startedAt,
    },
    assistant: {
      id: "assistant-" + input.id,
      role: "assistant",
      content: input.reply,
      deliveryStatus: "delivered",
      createdAt: input.startedAt + 1_000,
    },
    tools: [],
  };
}

async function writeLegacyConversation(dataDir: string): Promise<void> {
  const now = new Date(1_700_000_000_000).toISOString();
  const record = {
    schemaVersion: 1,
    botId: "main",
    createdAt: now,
    updatedAt: now,
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    messages: [],
    turns: [
      shadowTurn({
        id: "turn-legacy-1",
        target: "research",
        content: "调研竞品",
        reply: "竞品 A 领先",
        startedAt: 1_700_000_000_000,
      }),
      shadowTurn({
        id: "turn-legacy-2",
        target: "ghost",
        content: "给幽灵发消息",
        reply: "没有回应",
        startedAt: 1_700_000_100_000,
      }),
      {
        id: "turn-normal",
        botId: "main",
        clientTurnId: "ct-normal",
        status: "done",
        startedAt: 1_700_000_200_000,
        endedAt: 1_700_000_201_000,
        user: {
          id: "msg-normal",
          role: "user",
          content: "普通对话",
          createdAt: 1_700_000_200_000,
        },
        assistant: {
          id: "assistant-normal",
          role: "assistant",
          content: "普通回复",
          deliveryStatus: "delivered",
          createdAt: 1_700_000_201_000,
        },
        tools: [],
      },
    ],
    clientTurns: {},
  };
  const dir = path.join(dataDir, "bots", "main");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "conversation.json"), JSON.stringify(record, null, 2), "utf8");
}

test("compat: legacy shadow turns migrate once and unmappable turns stay read-only", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-compat-migrate-"));
  const botsDir = path.join(workspace, "web", "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    await writeLegacyConversation(path.join(workspace, "web"));
    server = await start(workspace, new ScriptProvider([]));
    let headers = { "content-type": "application/json", cookie: await authCookie(server) };

    let snapshot = await waitForTurn(server, headers, "main");
    const mapped = snapshot.turns.find((turn) => turn.id === "turn-legacy-1");
    const unmapped = snapshot.turns.find((turn) => turn.id === "turn-legacy-2");
    const normal = snapshot.turns.find((turn) => turn.id === "turn-normal");
    assert.ok(mapped?.taskIds?.[0]?.startsWith("legacy-"));
    assert.match(unmapped?.legacy ?? "", /目标 Bot 已不存在/);
    assert.equal(normal?.legacy, undefined);
    assert.equal(normal?.taskIds, undefined);

    let tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as TaskView[];
    assert.equal(tasks.length, 1);
    const migrated = tasks[0]!;
    assert.equal(migrated.status, "succeeded");
    assert.equal(migrated.legacy?.turnId, "turn-legacy-1");
    assert.equal(migrated.result?.summary, "竞品 A 领先");
    assert.equal(migrated.brief.goal, "调研竞品");
    assert.equal(migrated.attempts[0]?.turnId, "turn-legacy-1");

    const detail = (await (
      await fetch(server.url + "/api/tasks/" + migrated.taskId, { headers })
    ).json()) as TaskView;
    assert.equal(detail.legacy?.turnId, "turn-legacy-1");

    // 重启后不重复迁移，只读标记保持
    await server.close();
    server = await start(workspace, new ScriptProvider([]));
    headers = { "content-type": "application/json", cookie: await authCookie(server) };
    snapshot = await waitForTurn(server, headers, "main");
    assert.deepEqual(
      snapshot.turns.find((turn) => turn.id === "turn-legacy-1")?.taskIds,
      [migrated.taskId],
    );
    assert.match(
      snapshot.turns.find((turn) => turn.id === "turn-legacy-2")?.legacy ?? "",
      /目标 Bot 已不存在/,
    );
    tasks = (await (await fetch(server.url + "/api/tasks", { headers })).json()) as TaskView[];
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.taskId, migrated.taskId);
  } finally {
    await server?.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
