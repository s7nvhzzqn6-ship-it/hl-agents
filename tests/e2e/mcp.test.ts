import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Provider, ProviderEvent } from "@hl/ai";
import type { McpServerConfig } from "@hl/harness";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";

const fixture = path.resolve("tests/fixtures/mcp-echo-server.mjs");

const fileEcho: McpServerConfig = {
  name: "fileecho",
  transport: "stdio",
  command: process.execPath,
  args: [fixture],
  timeoutMs: 5_000,
};

const webEcho = {
  name: "echo",
  transport: "stdio" as const,
  command: process.execPath,
  args: [fixture],
  timeoutMs: 5_000,
};

class SlowProvider implements Provider {
  readonly id = "fake";

  async *complete(): AsyncIterable<ProviderEvent> {
    await new Promise((resolve) => setTimeout(resolve, 500));
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

async function start(
  workspace: string,
  dataDir: string,
  servers: McpServerConfig[],
): Promise<RunningWebServer> {
  return await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 4,
      maxToolCalls: 4,
      maxContextChars: 200_000,
      configPath: null,
      mcp: { servers },
    },
    provider: new SlowProvider(),
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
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

async function json<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init);
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

test("web mcp: manage stdio server, per-bot tools, guards and turn busy", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-web-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-ws-"));
  const server = await start(workspace, dataDir, [fileEcho]);
  try {
    const unauth = await fetch(server.url + "/api/mcp");
    assert.equal(unauth.status, 401);

    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };

    const initial = await json<{
      servers: Array<{
        name: string;
        state: string;
        source: string;
        enabled: boolean;
        tools: Array<{ name: string }>;
      }>;
    }>(server.url + "/api/mcp", { headers: { cookie } });
    assert.equal(initial.status, 200);
    const fileEntry = initial.body.servers.find((entry) => entry.name === "fileecho");
    assert.equal(fileEntry?.source, "config");
    assert.equal(fileEntry?.enabled, true);
    assert.equal(fileEntry?.state, "connected");
    assert.deepEqual(
      fileEntry?.tools.map((tool) => tool.name),
      ["mcp.fileecho.echo"],
    );

    const noConfirm = await fetch(server.url + "/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(webEcho),
    });
    assert.equal(noConfirm.status, 422);

    const created = await json<{
      servers: Array<{ name: string; enabled: boolean; state: string }>;
    }>(server.url + "/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...webEcho, confirm: true }),
    });
    assert.equal(created.status, 201);
    const createdEntry = created.body.servers.find((entry) => entry.name === "echo");
    assert.equal(createdEntry?.enabled, false);
    assert.equal(createdEntry?.state, "disabled");

    const probe = await json<{ ok: boolean; tools: Array<{ name: string }> }>(
      server.url + "/api/mcp/test",
      { method: "POST", headers, body: JSON.stringify({ name: "echo" }) },
    );
    assert.equal(probe.status, 200);
    assert.equal(probe.body.ok, true);
    assert.deepEqual(
      probe.body.tools.map((tool) => tool.name),
      ["mcp.echo.echo"],
    );

    const enabled = await json<{
      servers: Array<{ name: string; state: string; tools: Array<{ name: string }> }>;
    }>(server.url + "/api/mcp/echo", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enabled.status, 200);
    const enabledEntry = enabled.body.servers.find((entry) => entry.name === "echo");
    assert.equal(enabledEntry?.state, "connected");
    assert.deepEqual(
      enabledEntry?.tools.map((tool) => tool.name),
      ["mcp.echo.echo"],
    );

    const botOn = await json<{ availableTools: Array<{ name: string }> }>(
      server.url + "/api/bots/main/settings",
      { headers: { cookie } },
    );
    assert.equal(
      botOn.body.availableTools.some((tool) => tool.name === "mcp.echo.echo"),
      true,
    );

    const disabled = await json<{
      servers: Array<{ name: string; state: string; tools: Array<{ name: string }> }>;
    }>(server.url + "/api/mcp/echo", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disabled.status, 200);
    const disabledEntry = disabled.body.servers.find((entry) => entry.name === "echo");
    assert.equal(disabledEntry?.state, "disabled");
    assert.equal(disabledEntry?.tools.length, 0);

    const botOff = await json<{ availableTools: Array<{ name: string }> }>(
      server.url + "/api/bots/main/settings",
      { headers: { cookie } },
    );
    assert.equal(
      botOff.body.availableTools.some((tool) => tool.name === "mcp.echo.echo"),
      false,
    );

    const removeConfig = await fetch(server.url + "/api/mcp/fileecho", {
      method: "DELETE",
      headers,
    });
    assert.equal(removeConfig.status, 403);

    const removed = await json<{ servers: Array<{ name: string }> }>(
      server.url + "/api/mcp/echo",
      { method: "DELETE", headers },
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(
      removed.body.servers.map((entry) => entry.name),
      ["fileecho"],
    );

    const badUrl = await fetch(server.url + "/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "bad", transport: "http", url: "ftp://x", confirm: true }),
    });
    assert.equal(badUrl.status, 422);

    const reserved = await fetch(server.url + "/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "test", transport: "stdio", command: "node", confirm: true }),
    });
    assert.equal(reserved.status, 422);

    await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "slow", clientTurnId: "turn-busy" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const busy = await fetch(server.url + "/api/mcp/fileecho", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(busy.status, 409);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
