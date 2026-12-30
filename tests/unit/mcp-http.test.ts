import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolContext } from "@hl/agent-core";
import { McpManager } from "@hl/harness";

function context(workspace: string): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

interface FakeServerState {
  validSessions: Set<string>;
  toolsListCalls: number;
  greetAfterCalls: number;
  sseForCalls: Set<string>;
}

/**
 * 假 Streamable HTTP MCP server：
 * - initialize 签发 Mcp-Session-Id；其它请求缺会话或会话失效返回 404；
 * - tools/list 按 sseForCalls 决定 JSON 或 SSE 响应；
 * - toolsListCalls 超过 greetAfterCalls 后多出一个 greet 工具，用于刷新测试。
 */
async function fakeServer(state: FakeServerState): Promise<{
  server: http.Server;
  url: string;
}> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      if (req.method === "DELETE") {
        const session = req.headers["mcp-session-id"];
        if (typeof session === "string") state.validSessions.delete(session);
        res.writeHead(200).end();
        return;
      }
      let message: {
        id?: number;
        method?: string;
        params?: { name?: string };
      };
      try {
        message = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const session = req.headers["mcp-session-id"];
      const isInitialize = message.method === "initialize";
      if (!isInitialize) {
        if (typeof session !== "string" || !state.validSessions.has(session)) {
          res.writeHead(404).end();
          return;
        }
      }
      const reply = (result: unknown, extraHeaders: Record<string, string> = {}): void => {
        const accept = String(req.headers.accept ?? "");
        const wantsSse =
          state.sseForCalls.has(message.method ?? "") &&
          accept.includes("text/event-stream");
        if (wantsSse) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            ...extraHeaders,
          });
          res.write("event: message\n");
          res.write(
            "data: " +
              JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) +
              "\n\n",
          );
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          ...extraHeaders,
        });
        res.end(
          JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
        );
      };

      if (isInitialize) {
        const session = "sess-" + Math.random().toString(36).slice(2, 10);
        state.validSessions.add(session);
        reply(
          {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1.0.0" },
          },
          { "mcp-session-id": session },
        );
        return;
      }
      if (message.method === "tools/list") {
        state.toolsListCalls += 1;
        const tools = [
          {
            name: "echo",
            description: "Echo the arguments back as JSON.",
            inputSchema: { type: "object", properties: {} },
          },
        ];
        if (state.toolsListCalls > state.greetAfterCalls) {
          tools.push({
            name: "greet",
            description: "Greets after a list refresh.",
            inputSchema: { type: "object", properties: {} },
          });
        }
        reply({ tools });
        return;
      }
      if (message.method === "tools/call") {
        reply({ content: [{ type: "text", text: JSON.stringify(message.params ?? {}) }] });
        return;
      }
      reply({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, url: "http://127.0.0.1:" + port };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition not met in time");
}

test("mcp http: discovers tools, keeps the session and calls tools over SSE", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-http-"));
  const state: FakeServerState = {
    validSessions: new Set(),
    toolsListCalls: 0,
    greetAfterCalls: Number.MAX_SAFE_INTEGER,
    sseForCalls: new Set(["tools/call"]),
  };
  const local = await fakeServer(state);
  const manager = new McpManager(
    [
      {
        name: "fake",
        transport: "http",
        url: local.url,
        timeoutMs: 5_000,
      },
    ],
    {
      resolveVault: async () => ({ ok: true, value: "s3cr3t-token" }),
      refreshIntervalMs: 0,
    },
  );
  try {
    await manager.init();
    const tools = manager.toolsFor();
    assert.equal(tools.length, 1);
    assert.equal(tools[0]!.name, "mcp.fake.echo");

    // initialize 之后会话已建立；后续请求带上了会话头（404 会失败，这里成功即证明）
    const result = await tools[0]!.run(
      {
        text: "hi",
        vaultRefs: [{ ref: "vault://cred-abc", arg: "apiKey" }],
      },
      context(workspace),
    );
    assert.equal(result.ok, true);
    // secret 已注入（server 回显了 apiKey 字段）且在返回前被脱敏
    assert.match(result.content, /"apiKey":"\[REDACTED\]"/);
    assert.doesNotMatch(result.content, /s3cr3t-token/);

    await manager.close();
    assert.equal(state.validSessions.size, 0, "close should DELETE the session");
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp http: session expiry triggers a re-handshake and the call recovers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-http-"));
  const state: FakeServerState = {
    validSessions: new Set(),
    toolsListCalls: 0,
    greetAfterCalls: Number.MAX_SAFE_INTEGER,
    sseForCalls: new Set(),
  };
  const local = await fakeServer(state);
  const manager = new McpManager(
    [{ name: "fake", transport: "http", url: local.url, timeoutMs: 5_000 }],
    { refreshIntervalMs: 0 },
  );
  try {
    await manager.init();
    const tool = manager.toolsFor()[0]!;
    const first = await tool.run({ text: "one" }, context(workspace));
    assert.equal(first.ok, true);

    // 模拟远端重启：旧会话全部失效
    state.validSessions.clear();
    const second = await tool.run({ text: "two" }, context(workspace));
    assert.equal(second.ok, true);
    assert.match(second.content, /"text":"two"/);
  } finally {
    await manager.close();
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp http: tools added on the server appear after the periodic refresh", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-http-"));
  const events: Array<Record<string, unknown>> = [];
  const state: FakeServerState = {
    validSessions: new Set(),
    toolsListCalls: 0,
    greetAfterCalls: 1,
    sseForCalls: new Set(),
  };
  const local = await fakeServer(state);
  const manager = new McpManager(
    [{ name: "fake", transport: "http", url: local.url, timeoutMs: 5_000 }],
    {
      logger: (event) => events.push(event),
      refreshIntervalMs: 80,
    },
  );
  try {
    await manager.init();
    assert.equal(manager.toolsFor().length, 1);

    await waitFor(() =>
      events.some((event) => event.event === "web.mcp.tools.refreshed"),
    );
    const names = manager.toolSummaries().map((tool) => tool.name);
    assert.deepEqual(names, ["mcp.fake.echo", "mcp.fake.greet"]);
    assert.equal(
      manager.toolsFor()[1]!.name,
      "mcp.fake.greet",
      "refreshed tools must be registered",
    );
  } finally {
    await manager.close();
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp stdio: dynamic tool lists are picked up by the periodic refresh", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-refresh-"));
  const fixture = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "fixtures",
    "mcp-echo-server.mjs",
  );
  const manager = new McpManager(
    [
      {
        name: "echo",
        command: process.execPath,
        args: [fixture],
        env: { HL_MCP_DYNAMIC: "1" },
        timeoutMs: 5_000,
      },
    ],
    { refreshIntervalMs: 80 },
  );
  try {
    await manager.init();
    assert.equal(manager.toolSummaries().length, 1);

    // 子进程存活时周期刷新可见新工具； Dead 连接不会被定时器反复拉起
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && manager.toolSummaries().length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(
      manager.toolSummaries().map((tool) => tool.name),
      ["mcp.echo.echo", "mcp.echo.timer"],
    );
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

