import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { McpServerConfig } from "@hl/harness";

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 6,
    maxToolCalls: 6,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
  options: { allowBash?: boolean; mcpServers?: McpServerConfig[] } = {},
): Promise<RunningWebServer> {
  return await startWebServer({
    config: {
      ...config(workspace),
      ...(options.mcpServers ? { mcp: { servers: options.mcpServers } } : {}),
    },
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

async function writeBot(
  botsDir: string,
  id: string,
  definition: Record<string, unknown>,
): Promise<void> {
  const dir = path.join(botsDir, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "bot.json"), JSON.stringify(definition, null, 2), "utf8");
}

async function seedBots(botsDir: string): Promise<void> {
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });
  await writeBot(botsDir, "health", {
    schemaVersion: 1,
    id: "health",
    name: "健康助手",
    purpose: "预约、体检与用药提醒",
    status: "active",
  });
  await writeBot(botsDir, "calendar", {
    schemaVersion: 1,
    id: "calendar",
    name: "日程助手",
    purpose: "日程与会议安排",
    status: "active",
  });
}

type Script = (request: CompletionRequest) => ProviderEvent[];

class ScriptProvider implements Provider {
  readonly id = "script";
  readonly prompts: string[] = [];
  private readonly queue: Script[];

  constructor(...scripts: Script[]) {
    this.queue = [...scripts];
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    this.prompts.push(request.messages.map((message) => String(message.content)).join("\n"));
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

function text(value: string): Script {
  return () => [
    { type: "text", delta: value },
    { type: "done", stopReason: "end" },
  ];
}

async function waitForBotTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  botId: string,
  count = 1,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/" + botId + "/conversation", { headers });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as {
      turns: Array<{
        status: string;
        user: { content: string };
        assistant?: { content: string };
        internal?: boolean;
      }>;
      activeTurn: unknown;
    };
    const last = snapshot.turns[snapshot.turns.length - 1];
    if (snapshot.turns.length >= count && last && last.status !== "running") {
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(botId + " turn did not finish");
}

async function startTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  botId: string,
  input: string,
  clientTurnId: string,
): Promise<Response> {
  return await fetch(server.url + "/api/bots/" + botId + "/turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ input, clientTurnId }),
  });
}

// 每个用例自建临时目录与 0 号随机端口，文件内并发减少串行长尾。
describe("collaboration e2e", { concurrency: 3 }, () => {
  test("vault: API stores references and never returns the secret", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new ScriptProvider());
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "hunter2",
        ownerBotId: "health",
      }),
    });
    assert.equal(created.status, 201);
    const item = (await created.json()) as {
      id: string;
      ref: string;
      label: string;
      secret?: string;
    };
    assert.match(item.ref, /^vault:\/\//);
    assert.equal(item.label, "医院账号");
    assert.equal("secret" in item, false);

    const listed = (await (
      await fetch(server.url + "/api/vault", { headers })
    ).json()) as { items: Array<{ ref: string }> };
    assert.equal(listed.items.length, 1);
    assert.equal(JSON.stringify(listed).includes("hunter2"), false);

    const files = await readdir(path.join(dataDir, "vault", "items"));
    for (const file of files) {
      const raw = await readFile(path.join(dataDir, "vault", "items", file), "utf8");
      assert.equal(raw.includes("hunter2"), false);
    }

    const removed = await fetch(server.url + "/api/vault/" + item.id, {
      method: "DELETE",
      headers,
    });
    assert.equal(removed.status, 200);
    const empty = (await (
      await fetch(server.url + "/api/vault", { headers })
    ).json()) as { items: unknown[] };
    assert.equal(empty.items.length, 0);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: bot resolves its own credential and redacts the secret", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new ScriptProvider(
      () => [
        {
          type: "tool_call",
          call: {
            id: "call_vault_bash",
            name: "bash",
            arguments: JSON.stringify({
              command: "printf '%s' \"$HL_TOKEN\"",
              vaultRefs: [{ ref: vaultRef, env: "HL_TOKEN" }],
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      text("登录完成。"),
    );
    server = await start(workspace, dataDir, provider, { allowBash: true });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "s3cr3t-token",
        ownerBotId: "health",
      }),
    });
    assert.equal(created.status, 201);
    vaultRef = ((await created.json()) as { ref: string }).ref;

    assert.equal(
      (await startTurn(server, headers, "health", "登录医院账号", "ct-vault-1")).status,
      202,
    );
    await waitForBotTurn(server, headers, "health");

    const health = (await (
      await fetch(server.url + "/api/bots/health/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; preview?: string }>;
      }>;
    };
    const bashTool = health.turns[0]?.tools.find((tool) => tool.name === "bash");
    assert.ok(bashTool);
    assert.equal(bashTool.state, "done");
    assert.match(bashTool.preview ?? "", /\[REDACTED\]/);
    assert.doesNotMatch(bashTool.preview ?? "", /s3cr3t-token/);

    const healthLog = await readFile(
      path.join(dataDir, "bots", "health", "conversation.json"),
      "utf8",
    );
    assert.equal(healthLog.includes("s3cr3t-token"), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: main bot cannot use a credential owned by another bot", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new ScriptProvider(
      () => [
        {
          type: "tool_call",
          call: {
            id: "call_forbidden_bash",
            name: "bash",
            arguments: JSON.stringify({
              command: "printf '%s' \"$HL_TOKEN\"",
              vaultRefs: [{ ref: vaultRef, env: "HL_TOKEN" }],
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      text("无法使用该凭证。"),
    );
    server = await start(workspace, dataDir, provider, { allowBash: true });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "s3cr3t-token",
        ownerBotId: "health",
      }),
    });
    assert.equal(created.status, 201);
    vaultRef = ((await created.json()) as { ref: string }).ref;

    assert.equal(
      (await startTurn(server, headers, "main", "试着使用医院账号", "ct-vault-2")).status,
      202,
    );
    await waitForBotTurn(server, headers, "main");

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; errorCode?: string; preview?: string }>;
      }>;
    };
    const bashTool = main.turns[0]?.tools.find((tool) => tool.name === "bash");
    assert.equal(bashTool?.state, "error");
    assert.equal(bashTool?.errorCode, "VAULT_FORBIDDEN");
    assert.doesNotMatch(bashTool?.preview ?? "", /s3cr3t-token/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: HTTP tool denies a credential owned by another bot", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new ScriptProvider(
      () => [
        {
          type: "tool_call",
          call: {
            id: "call_http_forbidden",
            name: "http_request",
            arguments: JSON.stringify({
              url: "https://api.example.com/me",
              vaultRefs: [
                {
                  ref: vaultRef,
                  header: "Authorization",
                  prefix: "Bearer ",
                },
              ],
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      text("无法使用该凭证发起请求。"),
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院账号",
        secret: "s3cr3t-token",
        ownerBotId: "health",
      }),
    });
    assert.equal(created.status, 201);
    vaultRef = ((await created.json()) as { ref: string }).ref;

    assert.equal(
      (await startTurn(server, headers, "main", "请求医院接口", "ct-http-vault")).status,
      202,
    );
    await waitForBotTurn(server, headers, "main");

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; errorCode?: string; preview?: string }>;
      }>;
    };
    const httpTool = main.turns[0]?.tools.find((tool) => tool.name === "http_request");
    assert.equal(httpTool?.state, "error");
    assert.equal(httpTool?.errorCode, "VAULT_FORBIDDEN");
    assert.doesNotMatch(httpTool?.preview ?? "", /s3cr3t-token/);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("mcp: main bot calls an MCP tool with vault refs", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  const fixture = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "fixtures",
    "mcp-echo-server.mjs",
  );
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new ScriptProvider(
      () => [
        {
          type: "tool_call",
          call: {
            id: "call_mcp_echo",
            name: "mcp.echo.echo",
            arguments: JSON.stringify({
              text: "hi",
              vaultRefs: [{ ref: vaultRef, arg: "apiKey" }],
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      text("MCP 调用完成。"),
    );
    server = await start(workspace, dataDir, provider, {
      mcpServers: [
        {
          name: "echo",
          command: process.execPath,
          args: [fixture],
          timeoutMs: 5_000,
        },
      ],
    });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Echo 凭证", secret: "s3cr3t-token" }),
    });
    assert.equal(created.status, 201);
    vaultRef = ((await created.json()) as { ref: string }).ref;

    const settings = (await (
      await fetch(server.url + "/api/bots/main/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    assert.ok(settings.availableTools.some((tool) => tool.name === "mcp.echo.echo"));

    assert.equal(
      (await startTurn(server, headers, "main", "调用 echo 工具", "ct-mcp-1")).status,
      202,
    );
    await waitForBotTurn(server, headers, "main");

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; preview?: string }>;
      }>;
    };
    const mcpTool = main.turns[0]?.tools.find((tool) => tool.name === "mcp.echo.echo");
    assert.equal(mcpTool?.state, "done");
    assert.match(mcpTool?.preview ?? "", /\[REDACTED\]/);
    assert.match(mcpTool?.preview ?? "", /"text":"hi"/);
    assert.doesNotMatch(mcpTool?.preview ?? "", /s3cr3t-token/);

    const mainLog = await readFile(
      path.join(dataDir, "bots", "main", "conversation.json"),
      "utf8",
    );
    assert.equal(mainLog.includes("s3cr3t-token"), false);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("vault refs: host allowlist blocks non-allowlisted HTTP hosts and bash", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-task-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  let vaultRef = "";
  try {
    await seedBots(botsDir);
    const provider = new ScriptProvider(
      () => [
        {
          type: "tool_call",
          call: {
            id: "call_allow_http",
            name: "http_request",
            arguments: JSON.stringify({
              url: "https://evil.example.com/me",
              vaultRefs: [
                { ref: vaultRef, header: "Authorization", prefix: "Bearer " },
              ],
            }),
          },
        },
        {
          type: "tool_call",
          call: {
            id: "call_allow_bash",
            name: "bash",
            arguments: JSON.stringify({
              command: "printf ok",
              vaultRefs: [{ ref: vaultRef, env: "HL_TOKEN" }],
            }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      text("凭证被域名限制拦下了。"),
    );
    server = await start(workspace, dataDir, provider, { allowBash: true });
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const created = await fetch(server.url + "/api/vault", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "医院 API",
        secret: "s3cr3t-token",
        allowedHosts: ["hospital.example", "*.hospital.example"],
      }),
    });
    assert.equal(created.status, 201);
    const item = (await created.json()) as { ref: string; allowedHosts?: string[] };
    vaultRef = item.ref;
    assert.deepEqual(item.allowedHosts, ["hospital.example", "*.hospital.example"]);

    assert.equal(
      (await startTurn(server, headers, "main", "调用医院接口", "ct-allow-1")).status,
      202,
    );
    await waitForBotTurn(server, headers, "main");

    const main = (await (
      await fetch(server.url + "/api/bots/main/conversation", { headers })
    ).json()) as {
      turns: Array<{
        tools: Array<{ name: string; state: string; errorCode?: string; preview?: string }>;
      }>;
    };
    const tools = main.turns[0]?.tools ?? [];
    const httpTool = tools.find((tool) => tool.name === "http_request");
    const bashTool = tools.find((tool) => tool.name === "bash");
    assert.equal(httpTool?.state, "error");
    assert.equal(httpTool?.errorCode, "VAULT_HOST_FORBIDDEN");
    assert.equal(bashTool?.state, "error");
    assert.equal(bashTool?.errorCode, "VAULT_HOST_FORBIDDEN");
    assert.doesNotMatch(
      JSON.stringify(main.turns[0]?.tools ?? []),
      /s3cr3t-token/,
    );
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("worker bot: 可直接对话，并使用与其他 Bot 相同的协作工具", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-worker-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    await writeBot(botsDir, "dev", {
      schemaVersion: 1,
      id: "dev",
      name: "开发",
      purpose: "编码与调试",
      status: "active",
    });

    const provider = new ScriptProvider(text("开发助手收到，可以直接和你聊。"));
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    const bots = (await (await fetch(server.url + "/api/bots", { headers })).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(bots.map((bot) => bot.id).sort(), ["calendar", "dev", "health", "main"]);

    const devSettings = (await (
      await fetch(server.url + "/api/bots/dev/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    const names = devSettings.availableTools.map((tool) => tool.name);
    assert.ok(names.includes("bot_delegate"));
    assert.ok(names.includes("note_write"));
    assert.equal(names.includes("task_report"), false);
    assert.equal(names.includes("ask_coordinator"), false);

    assert.equal(
      (await startTurn(server, headers, "dev", "你好，能帮我写代码吗", "ct-worker-1")).status,
      202,
    );
    const snapshot = await waitForBotTurn(server, headers, "dev");
    assert.match(snapshot.turns[0]?.assistant?.content ?? "", /可以直接和你聊/);
    assert.equal(snapshot.turns[0]?.internal, undefined);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("bot_delegate: 中文名能定位目标 Bot", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-delegate-name-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await seedBots(botsDir);
    await writeBot(botsDir, "bot", {
      schemaVersion: 1,
      id: "bot",
      name: "测试",
      alias: "tester",
      purpose: "工作 Bot",
      status: "active",
    });

    const provider = new ScriptProvider(
      () => [
        {
          type: "tool_call",
          call: {
            id: "call_delegate_zh",
            name: "bot_delegate",
            arguments: JSON.stringify({ to: "测试", task: "跑一下测试" }),
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      text("收到任务"),
      text("继续"),
    );
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const headers = { "Content-Type": "application/json", Cookie: cookie };

    assert.equal(
      (await startTurn(server, headers, "main", "派活", "ct-delegate-name")).status,
      202,
    );

    let targetTurns = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const snap = (await (
        await fetch(server.url + "/api/bots/bot/conversation", { headers })
      ).json()) as { turns: unknown[] };
      targetTurns = snap.turns.length;
      if (targetTurns > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(targetTurns > 0, "中文名「测试」应能定位到 bot");

    const delegated = provider.prompts.some((prompt) => prompt.includes("跑一下测试"));
    assert.ok(delegated, "任务内容应出现在目标 Bot 的输入里");

    const mainSettings = (await (
      await fetch(server.url + "/api/bots/main/settings", { headers })
    ).json()) as { availableTools: Array<{ name: string }> };
    assert.ok(mainSettings.availableTools.some((tool) => tool.name === "bot_delegate"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  });
});
