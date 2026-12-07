import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { loadConfig } from "@hl/harness";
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
  provider: Provider = new SlowProvider(),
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
    provider,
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

class CaptureProvider implements Provider {
  readonly id = "fake";
  readonly calls: string[][] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.calls.push(request.tools.map((tool) => tool.name));
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

/** 发一轮并等到该轮结束；count 为期望的累计轮数 */
async function sendTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  input: string,
  count: number,
): Promise<void> {
  const response = await fetch(server.url + "/api/bots/main/turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ input, clientTurnId: "turn-" + input }),
  });
  assert.equal(response.status, 202);
  for (let attempt = 0; attempt < 160; attempt += 1) {
    const snapshot = await json<{ turns: Array<{ status: string }> }>(
      server.url + "/api/bots/main/conversation",
      { headers },
    );
    const last = snapshot.body.turns[snapshot.body.turns.length - 1];
    if (snapshot.body.turns.length >= count && last && last.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

test("web mcp: per-bot server switch filters runtime tools", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-bot-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-bot-ws-"));
  const provider = new CaptureProvider();
  const server = await start(workspace, dataDir, [fileEcho], provider);
  try {
    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };

    const off = await json<{ enabledMcpServers: string[] }>(
      server.url + "/api/bots/main/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabledMcpServers: [] }),
      },
    );
    assert.equal(off.status, 200);
    assert.deepEqual(off.body.enabledMcpServers, []);

    await sendTurn(server, headers, "off", 1);
    const offTools = provider.calls.at(-1) ?? [];
    assert.equal(offTools.includes("mcp.fileecho.echo"), false);
    assert.equal(offTools.includes("read"), true);

    const on = await json<{
      enabledMcpServers: string[];
      enabledMcpTools: string[];
    }>(server.url + "/api/bots/main/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        // 历史 Bot 常见的显式白名单：不含任何 mcp.*，不应挡住 MCP 工具
        enabledTools: ["read"],
        enabledMcpServers: ["fileecho"],
      }),
    });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.enabledMcpServers, ["fileecho"]);
    assert.deepEqual(on.body.enabledMcpTools, ["mcp.fileecho.echo"]);

    await sendTurn(server, headers, "legacy", 2);
    const legacyTools = provider.calls.at(-1) ?? [];
    assert.equal(legacyTools.includes("read"), true);
    assert.equal(legacyTools.includes("write"), false);
    assert.equal(legacyTools.includes("mcp.fileecho.echo"), true);

    // 单个工具关闭后不再注入
    const toolsOff = await json<{ enabledMcpTools: string[] }>(
      server.url + "/api/bots/main/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabledMcpTools: [] }),
      },
    );
    assert.equal(toolsOff.status, 200);
    assert.deepEqual(toolsOff.body.enabledMcpTools, []);
    await sendTurn(server, headers, "tool-off", 3);
    assert.equal(provider.calls.at(-1)?.includes("mcp.fileecho.echo"), false);

    const toolsOn = await json<{ enabledMcpTools: string[] }>(
      server.url + "/api/bots/main/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabledMcpTools: ["mcp.fileecho.echo"] }),
      },
    );
    assert.equal(toolsOn.status, 200);
    assert.deepEqual(toolsOn.body.enabledMcpTools, ["mcp.fileecho.echo"]);
    await sendTurn(server, headers, "tool-on", 4);
    assert.equal(provider.calls.at(-1)?.includes("mcp.fileecho.echo"), true);

    const saved = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "settings.json"), "utf8"),
    ) as { enabledMcpServers?: string[]; enabledMcpTools?: string[]; enabledTools?: string[] };
    assert.deepEqual(saved.enabledMcpServers, ["fileecho"]);
    assert.deepEqual(saved.enabledMcpTools, ["mcp.fileecho.echo"]);
    assert.deepEqual(saved.enabledTools, ["read"]);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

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

    const botOn = await json<{
      availableTools: Array<{ name: string }>;
      availableMcpServers: Array<{ name: string; state: string; toolCount: number }>;
      enabledMcpServers: string[];
    }>(server.url + "/api/bots/main/settings", { headers: { cookie } });
    assert.equal(
      botOn.body.availableTools.some((tool) => tool.name === "mcp.echo.echo"),
      true,
    );
    // 页面新增的 server 无需重启 host 即可被 Bot 看到
    assert.deepEqual(
      botOn.body.availableMcpServers.map((entry) => entry.name),
      ["echo", "fileecho"],
    );
    assert.equal(
      botOn.body.availableMcpServers.find((entry) => entry.name === "echo")?.toolCount,
      1,
    );
    assert.deepEqual(botOn.body.enabledMcpServers, ["echo", "fileecho"]);

    // 一键添加示例 server：立即连接、无需重启 host，并出现在 Bot 可选列表
    const demo = await json<{
      servers: Array<{
        name: string;
        enabled: boolean;
        state: string;
        tools: Array<{ name: string }>;
      }>;
    }>(server.url + "/api/mcp/demo", { method: "POST", headers });
    assert.equal(demo.status, 201);
    const demoEntry = demo.body.servers.find((entry) => entry.name === "demo");
    assert.equal(demoEntry?.enabled, true);
    assert.equal(demoEntry?.state, "connected");
    assert.deepEqual(
      demoEntry?.tools.map((tool) => tool.name),
      ["mcp.demo.now", "mcp.demo.calc", "mcp.demo.roll_dice"],
    );
    const withDemo = await json<{ availableTools: Array<{ name: string }> }>(
      server.url + "/api/bots/main/settings",
      { headers: { cookie } },
    );
    assert.equal(
      withDemo.body.availableTools.some((tool) => tool.name === "mcp.demo.calc"),
      true,
    );
    const demoRemoved = await fetch(server.url + "/api/mcp/demo", {
      method: "DELETE",
      headers,
    });
    assert.equal(demoRemoved.status, 200);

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
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("web mcp: config.yaml mcp.servers hot reloads without restart", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-config-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-config-ws-"));
  const configPath = path.join(dataDir, "config.yaml");
  const base = [
    "provider:",
    "  kind: deepseek",
    "  base_url: http://fake",
    "  model: fake",
    "  api_key: fake",
    `workspace: ${workspace}`,
    "max_steps: 4",
    "max_tool_calls: 4",
    "",
  ].join("\n");
  await writeFile(configPath, base);
  const config = await loadConfig({ path: configPath });
  const server = await startWebServer({
    config,
    provider: new SlowProvider(),
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    port: 0,
  });
  try {
    const cookie = await authCookie(server);
    const headers = { cookie };
    const before = await json<{ servers: Array<{ name: string }> }>(
      server.url + "/api/mcp",
      { headers },
    );
    assert.deepEqual(before.body.servers, []);

    await writeFile(
      configPath,
      base +
        [
          "mcp:",
          "  servers:",
          "    fileecho:",
          "      transport: stdio",
          `      command: ${process.execPath}`,
          // YAML 双引号会把 Windows 路径里的 \ 当转义符；统一用正斜杠。
          `      args: ["${fixture.replace(/\\/g, "/")}"]`,
          "",
        ].join("\n"),
    );

    let connected = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const list = await json<{ servers: Array<{ name: string; state: string }> }>(
        server.url + "/api/mcp",
        { headers },
      );
      const entry = list.body.servers.find((item) => item.name === "fileecho");
      if (entry?.state === "connected") {
        connected = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(connected, true);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("web mcp: directory config, import and catalog need no code changes", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-source-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-source-ws-"));
  await mkdir(path.join(dataDir, "mcp.d"), { recursive: true });
  await writeFile(
    path.join(dataDir, "mcp.d", "team.json"),
    JSON.stringify({
      mcpServers: {
        dirEcho: {
          command: process.execPath,
          args: [fixture],
          timeoutMs: 5_000,
        },
      },
    }),
  );
  const clientConfig = path.join(dataDir, "cursor-mcp.json");
  await writeFile(
    clientConfig,
    JSON.stringify({
      mcpServers: {
        imported: {
          command: process.execPath,
          args: [fixture],
          timeoutMs: 5_000,
        },
      },
    }),
  );
  await writeFile(
    path.join(dataDir, "mcp-catalog.json"),
    JSON.stringify({
      presets: [
        {
          id: "team-preset",
          name: "presetEcho",
          title: "团队预设",
          description: "测试用",
          transport: "stdio",
          config: {
            transport: "stdio",
            command: process.execPath,
            args: [fixture],
            timeoutMs: 5_000,
          },
          fields: [],
        },
      ],
    }),
  );

  const server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 4,
      maxToolCalls: 4,
      maxContextChars: 200_000,
      configPath: null,
      mcp: { servers: [] },
    },
    provider: new SlowProvider(),
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    mcpImportPaths: [clientConfig],
    port: 0,
  });
  try {
    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };

    // mcp.d 目录条目启动即生效，且只读
    const list = await json<{
      servers: Array<{ name: string; source: string; state: string; tools: Array<{ name: string }> }>;
    }>(server.url + "/api/mcp", { headers: { cookie } });
    const dirEntry = list.body.servers.find((entry) => entry.name === "dirEcho");
    assert.equal(dirEntry?.source, "dir");
    assert.equal(dirEntry?.state, "connected");
    assert.deepEqual(
      dirEntry?.tools.map((tool) => tool.name),
      ["mcp.dirEcho.echo"],
    );

    const editDir = await fetch(server.url + "/api/mcp/dirEcho", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ command: "other" }),
    });
    assert.equal(editDir.status, 403);
    const deleteDir = await fetch(server.url + "/api/mcp/dirEcho", {
      method: "DELETE",
      headers,
    });
    assert.equal(deleteDir.status, 403);

    // 从其它客户端配置导入
    const preview = await json<{
      sources: Array<{ path: string; label: string; servers: Array<{ name: string; transport: string }> }>;
    }>(server.url + "/api/mcp/import", { headers: { cookie } });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.sources.length, 1);
    assert.deepEqual(
      preview.body.sources[0]?.servers.map((entry) => entry.name),
      ["imported"],
    );

    const imported = await json<{
      imported: string[];
      servers: Array<{ name: string; source: string; state: string }>;
    }>(server.url + "/api/mcp/import", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: clientConfig, names: ["imported"], confirm: true }),
    });
    assert.equal(imported.status, 200);
    assert.deepEqual(imported.body.imported, ["imported"]);
    const importedEntry = imported.body.servers.find((entry) => entry.name === "imported");
    assert.equal(importedEntry?.source, "web");
    assert.equal(importedEntry?.state, "connected");

    // 预设目录：内置 + mcp-catalog.json
    const catalog = await json<{
      presets: Array<{ id: string; name: string; fields: unknown[] }>;
    }>(server.url + "/api/mcp/catalog", { headers: { cookie } });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.presets.some((entry) => entry.id === "filesystem"), true);
    const custom = catalog.body.presets.find((entry) => entry.id === "team-preset");
    assert.equal(custom?.name, "presetEcho");
    assert.deepEqual(custom?.fields, []);

    // 页面按模板创建（与 UI 相同路径）
    const created = await fetch(server.url + "/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "presetEcho",
        transport: "stdio",
        command: process.execPath,
        args: [fixture],
        confirm: true,
      }),
    });
    assert.equal(created.status, 201);
    const enabled = await json<{ servers: Array<{ name: string; state: string }> }>(
      server.url + "/api/mcp/presetEcho",
      { method: "PATCH", headers, body: JSON.stringify({ enabled: true }) },
    );
    assert.equal(
      enabled.body.servers.find((entry) => entry.name === "presetEcho")?.state,
      "connected",
    );
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("web mcp: tool refresh rebuilds only bots that use MCP", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-rebuild-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-rebuild-ws-"));
  const server = await start(workspace, dataDir, [fileEcho]);
  try {
    const headers = {
      cookie: await authCookie(server),
      "content-type": "application/json",
    };
    const created = await json<{ id: string }>(server.url + "/api/bots", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "NoMcp" }),
    });
    assert.equal(created.status, 201);
    const patched = await json(server.url + "/api/bots/" + created.body.id + "/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabledMcpServers: [] }),
    });
    assert.equal(patched.status, 200);

    const manager = server.manager as unknown as {
      states: Map<string, { runtime: object }>;
      scheduleMcpRebuild: () => void;
    };
    const mainBefore = manager.states.get("main")?.runtime;
    const otherBefore = manager.states.get(created.body.id)?.runtime;
    assert.ok(mainBefore);
    assert.ok(otherBefore);
    manager.scheduleMcpRebuild();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.notEqual(manager.states.get("main")?.runtime, mainBefore);
    assert.equal(manager.states.get(created.body.id)?.runtime, otherBefore);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
