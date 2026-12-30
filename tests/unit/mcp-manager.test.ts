import { test } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { assertMcpUrl, McpManager } from "@hl/harness";

const fixture = path.resolve("tests/fixtures/mcp-echo-server.mjs");

function echoConfig(extra: Record<string, unknown> = {}) {
  return {
    name: "echo",
    transport: "stdio" as const,
    command: process.execPath,
    args: [fixture],
    timeoutMs: 5_000,
    ...extra,
  };
}

test("mcp manager: status, test, diff reload and restart", async () => {
  const manager = new McpManager([echoConfig()], { logger: () => {} });
  try {
    await manager.init();
    const first = manager.status();
    assert.equal(first[0]?.state, "connected");
    assert.deepEqual(
      first[0]?.tools.map((tool) => tool.name),
      ["echo"],
    );
    const firstConnectedAt = first[0]?.lastConnectedAt;
    assert.ok(firstConnectedAt);

    const probe = await manager.test(echoConfig());
    assert.equal(probe.ok, true);
    assert.deepEqual(
      probe.tools.map((tool) => tool.name),
      ["echo"],
    );

    await manager.reload([echoConfig()]);
    assert.equal(manager.status()[0]?.lastConnectedAt, firstConnectedAt);

    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.reload([echoConfig({ args: [fixture, "--noop"] })]);
    assert.equal(manager.status()[0]?.state, "connected");
    assert.notEqual(manager.status()[0]?.lastConnectedAt, firstConnectedAt);

    assert.equal(await manager.restart("echo"), true);
    assert.equal(await manager.restart("missing"), false);
    assert.equal(manager.status()[0]?.state, "connected");
  } finally {
    await manager.close();
  }
});

test("mcp manager: failing server records lastError", async () => {
  const manager = new McpManager(
    [
      {
        name: "broken",
        transport: "stdio",
        command: "definitely-not-a-real-command-xyz",
        timeoutMs: 2_000,
      },
    ],
    { logger: () => {} },
  );
  try {
    await manager.init();
    const status = manager.status()[0];
    assert.equal(status?.state, "error");
    assert.ok(status?.lastError);
  } finally {
    await manager.close();
  }
});

test("mcp manager: url guard allows loopback and rfc1918 only when enabled", async () => {
  await assertMcpUrl(new URL("http://127.0.0.1:9/mcp"), false);
  await assertMcpUrl(new URL("http://localhost:9/mcp"), false);
  await assertMcpUrl(new URL("http://10.1.2.3/mcp"), true);
  await assertMcpUrl(new URL("http://192.168.1.10/mcp"), true);
  await assert.rejects(() => assertMcpUrl(new URL("http://10.1.2.3/mcp"), false), /not allowed/);
  await assert.rejects(
    () => assertMcpUrl(new URL("http://169.254.169.254/latest"), true),
    /not allowed/,
  );
});
