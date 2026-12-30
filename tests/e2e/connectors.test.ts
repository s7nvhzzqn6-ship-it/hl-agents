import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";

const PACKAGE = {
  schemaVersion: 1,
  id: "windows-notify",
  name: "windows-notify",
  title: "Windows 桌面通知",
  description: "测试用通知连接器",
  version: "1.0.0",
  kind: "notify",
  tools: [
    {
      name: "connector_windows_notify_send",
      description: "弹 Windows 通知",
      hint: "必须调用 connector_windows_notify_send 来弹通知。",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" },
        },
        required: ["title", "message"],
      },
      risk: "write",
      idempotent: false,
    },
  ],
};

class FakeProvider implements Provider {
  readonly id = "fake";
  readonly toolLists: string[][] = [];
  readonly prompts: string[] = [];
  private readonly callTool: boolean;
  private toolCalled = false;

  constructor(callTool = false) {
    this.callTool = callTool;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.toolLists.push(request.tools.map((tool) => tool.name));
    this.prompts.push(JSON.stringify(request.messages));
    if (
      this.callTool &&
      !this.toolCalled &&
      request.tools.some((tool) => tool.name === "connector_windows_notify_send")
    ) {
      this.toolCalled = true;
      yield {
        type: "tool_call",
        call: {
          id: "call-notify",
          name: "connector_windows_notify_send",
          arguments: JSON.stringify({ title: "任务完成", message: "你的任务已完成" }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

async function prepareConnector(_workspace: string, dataDir: string): Promise<void> {
  const local = path.join(dataDir, "incoming-connectors", "windows-notify");
  await mkdir(local, { recursive: true });
  await writeFile(path.join(local, "connector.json"), JSON.stringify(PACKAGE, null, 2));
}

function hostOptions(provider: Provider) {
  return {
    provider,
    overrides: { mcp: { servers: [] } },
    extraServerOptions: { skillLocalDirs: [] },
    prepareWorkspace: prepareConnector,
  };
}

async function json<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init);
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

test("connectors e2e: management auth, trust gate, bridge token and per-bot switch", async () => {
  const provider = new FakeProvider(false);
  const host = await createTestHost(hostOptions(provider));
  const headers = { cookie: host.cookie, "content-type": "application/json" };

  const listed = await json<{ connectors: Array<{ id: string; enabled: boolean; trusted: boolean; token?: string }> }>(
    host.baseUrl + "/api/connectors",
    { headers },
  );
  assert.equal(listed.status, 200);
  const connector = listed.body.connectors.find((item) => item.id === "windows-notify");
  assert.ok(connector);
  assert.equal(connector.enabled, false);
  assert.ok(connector.token);

  const bridgeNoToken = await fetch(host.baseUrl + "/api/connectors/windows-notify/bridge/hello", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ machine: "pc" }),
  });
  assert.equal(bridgeNoToken.status, 401);

  const bridgeOk = await fetch(host.baseUrl + "/api/connectors/windows-notify/bridge/hello", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hl-connector-token": connector.token! },
    body: JSON.stringify({ machine: "pc" }),
  });
  assert.equal(bridgeOk.status, 200);
  const bridgeOtherId = await fetch(host.baseUrl + "/api/connectors/any-connector/bridge/hello", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hl-connector-token": connector.token! },
    body: JSON.stringify({ machine: "pc" }),
  });
  assert.equal(bridgeOtherId.status, 200, "bridge route must not be hardcoded to a connector id");
  const hello = (await bridgeOk.json()) as { sessionId: string };
  assert.ok(hello.sessionId);

  const trust = await json<{ connectors: Array<{ id: string; trusted: boolean }> }>(
    host.baseUrl + "/api/connectors/windows-notify",
    { method: "PATCH", headers, body: JSON.stringify({ trusted: true }) },
  );
  assert.equal(trust.status, 200);
  const enable = await json<{ connectors: Array<{ id: string; enabled: boolean }> }>(
    host.baseUrl + "/api/connectors/windows-notify",
    { method: "PATCH", headers, body: JSON.stringify({ enabled: true }) },
  );
  assert.equal(enable.status, 200);

  const settings = await json<{
    availableConnectors: Array<{ id: string }>;
    enabledConnectors: string[];
  }>(host.baseUrl + "/api/bots/main/settings", { headers });
  assert.ok(settings.body.availableConnectors.some((item) => item.id === "windows-notify"));
  assert.ok(settings.body.enabledConnectors.includes("windows-notify"));

  const disabled = await json<{ enabledConnectors: string[] }>(
    host.baseUrl + "/api/bots/main/settings",
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabledConnectors: [] }),
    },
  );
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body.enabledConnectors, []);

  const afterOff = await json<{
    enabledConnectors: string[];
    availableTools: Array<{ name: string }>;
  }>(host.baseUrl + "/api/bots/main/settings", { headers });
  assert.deepEqual(afterOff.body.enabledConnectors, []);
  assert.ok(!afterOff.body.availableTools.some((tool) => tool.name.startsWith("connector_")));
});

test("connectors e2e: natural-language tool call delivers notification", async () => {
  const provider = new FakeProvider(true);
  const host = await createTestHost(hostOptions(provider));
  const headers = { cookie: host.cookie, "content-type": "application/json" };

  const listed = await json<{ connectors: Array<{ id: string; token?: string }> }>(
    host.baseUrl + "/api/connectors",
    { headers },
  );
  const token = listed.body.connectors.find((item) => item.id === "windows-notify")?.token;
  assert.ok(token);

  await fetch(host.baseUrl + "/api/connectors/windows-notify", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ trusted: true }),
  });
  await fetch(host.baseUrl + "/api/connectors/windows-notify", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ enabled: true }),
  });

  const hello = await fetch(host.baseUrl + "/api/connectors/windows-notify/bridge/hello", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hl-connector-token": token },
    body: JSON.stringify({ machine: "test-pc" }),
  });
  const { sessionId } = (await hello.json()) as { sessionId: string };

  const turn = await json<{ turnId: string }>(host.baseUrl + "/api/bots/main/turns", {
    method: "POST",
    headers,
    body: JSON.stringify({
      input: "帮我弹一条消息，说我的任务完成了",
      clientTurnId: "ct-connector-natural",
    }),
  });
  assert.ok(turn.status === 200 || turn.status === 201 || turn.status === 202);

  const poll = await fetch(host.baseUrl + "/api/connectors/windows-notify/bridge/poll", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hl-connector-token": token },
    body: JSON.stringify({ sessionId, timeoutMs: 3_000 }),
  });
  const { messages } = (await poll.json()) as {
    messages: Array<{ title: string; message: string }>;
  };
  assert.ok(messages.some((item) => item.title === "任务完成" && item.message === "你的任务已完成"));
  assert.ok((provider.toolLists.at(-1) ?? []).includes("connector_windows_notify_send"));
  assert.ok((provider.prompts.at(-1) ?? "").includes("必须调用 connector_windows_notify_send"));
});

test("connectors e2e: per-bot switch and prompt hint survive host restart", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-connectors-e2e-restart-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | undefined;
  try {
    host = await createTestHost({
      workspace,
      dataDir,
      ...hostOptions(new FakeProvider(false)),
    });
    let headers = { cookie: host.cookie, "content-type": "application/json" };
    await fetch(host.baseUrl + "/api/connectors/windows-notify", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ trusted: true }),
    });
    await fetch(host.baseUrl + "/api/connectors/windows-notify", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    const off = await json(host.baseUrl + "/api/bots/main/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabledConnectors: [] }),
    });
    assert.equal(off.status, 200);
    await host.close();

    const provider = new FakeProvider(false);
    host = await createTestHost({
      workspace,
      dataDir,
      ...hostOptions(provider),
    });
    headers = { cookie: host.cookie, "content-type": "application/json" };
    const listed = await json<{
      connectors: Array<{ id: string; enabled: boolean; trusted: boolean }>;
    }>(host.baseUrl + "/api/connectors", { headers });
    const item = listed.body.connectors.find((entry) => entry.id === "windows-notify");
    assert.equal(item?.trusted, true);
    assert.equal(item?.enabled, true);

    const turn = await json(host.baseUrl + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "你好", clientTurnId: "ct-connector-restart" }),
    });
    assert.ok(turn.status === 200 || turn.status === 201 || turn.status === 202);
    for (let i = 0; i < 100 && provider.toolLists.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(provider.toolLists.length > 0, "turn did not reach provider after restart");
    assert.ok(!(provider.toolLists.at(-1) ?? []).includes("connector_windows_notify_send"));
    assert.ok(!(provider.prompts.at(-1) ?? "").includes("必须调用 connector_windows_notify_send"));
  } finally {
    await host?.dispose();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("connectors e2e: botCount follows per-bot connector switches", async () => {
  const host = await createTestHost(hostOptions(new FakeProvider(false)));
  const headers = { cookie: host.cookie, "content-type": "application/json" };
  await fetch(host.baseUrl + "/api/connectors/windows-notify", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ trusted: true }),
  });
  await fetch(host.baseUrl + "/api/connectors/windows-notify", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ enabled: true }),
  });

  const count = async (): Promise<number> => {
    const result = await json<{
      connectors: Array<{ id: string; botCount: number }>;
    }>(host.baseUrl + "/api/connectors", { headers });
    return result.body.connectors.find((entry) => entry.id === "windows-notify")?.botCount ?? -1;
  };
  await json(host.baseUrl + "/api/bots/main/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ enabledConnectors: [] }),
  });
  assert.equal(await count(), 0);
  await json(host.baseUrl + "/api/bots/main/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ enabledConnectors: ["windows-notify"] }),
  });
  assert.equal(await count(), 1);
});

test("connectors e2e: 轮换 token 后旧 token 立即失效", async () => {
  const host = await createTestHost(hostOptions(new FakeProvider(false)));
  const headers = { cookie: host.cookie, "content-type": "application/json" };

  const listed = await json<{
    connectors: Array<{ id: string; token?: string }>;
    localDirs: string[];
  }>(host.baseUrl + "/api/connectors", { headers });
  assert.equal(listed.status, 200);
  assert.ok(Array.isArray(listed.body.localDirs));
  assert.ok(listed.body.localDirs.length >= 1);
  const oldToken = listed.body.connectors.find((item) => item.id === "windows-notify")?.token;
  assert.ok(oldToken);

  const rotated = await json<{ connectors: Array<{ id: string; token?: string }> }>(
    host.baseUrl + "/api/connectors/token",
    { method: "POST", headers },
  );
  assert.equal(rotated.status, 200);
  const newToken = rotated.body.connectors.find((item) => item.id === "windows-notify")?.token;
  assert.ok(newToken);
  assert.notEqual(newToken, oldToken);

  const hello = (token: string) =>
    fetch(host.baseUrl + "/api/connectors/windows-notify/bridge/hello", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hl-connector-token": token },
      body: JSON.stringify({ machine: "pc" }),
    });

  assert.equal((await hello(oldToken!)).status, 401);
  assert.equal((await hello(newToken!)).status, 200);

  const emptyPatch = await json<{ error?: { code?: string } }>(
    host.baseUrl + "/api/connectors/windows-notify",
    { method: "PATCH", headers, body: JSON.stringify({}) },
  );
  assert.equal(emptyPatch.status, 422);
  assert.equal(emptyPatch.body.error?.code, "INVALID_INPUT");
});
