import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolContext } from "@hl/agent-core";
import { McpManager } from "@hl/harness";

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "mcp-echo-server.mjs",
);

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

function crashConfig(): {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
} {
  return {
    name: "echo",
    command: process.execPath,
    args: [fixture],
    env: { HL_MCP_CRASH: "1" },
    timeoutMs: 5_000,
  };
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

test("mcp: server crash triggers background reconnect and the tool recovers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-reconnect-"));
  const events: Array<Record<string, unknown>> = [];
  const manager = new McpManager([crashConfig()], {
    logger: (event) => events.push(event),
    reconnect: { baseDelayMs: 50, maxDelayMs: 300, maxAttempts: 5 },
  });
  try {
    await manager.init();
    const tools = manager.toolsFor();
    assert.equal(tools.length, 2);
    const crash = tools.find((tool) => tool.name === "mcp.echo.crash")!;
    const echo = tools.find((tool) => tool.name === "mcp.echo.echo")!;

    const killed = await crash.run({}, context(workspace));
    assert.equal(killed.ok, false);
    assert.equal(killed.error?.code, "MCP_DOWN");

    await waitFor(() =>
      events.some((event) => event.event === "web.mcp.reconnected"),
    );
    assert.ok(
      events.some((event) => event.event === "web.mcp.reconnect.scheduled"),
      "reconnect should be scheduled with backoff",
    );

    const recovered = await echo.run(
      { text: "back" },
      context(workspace),
    );
    assert.equal(recovered.ok, true);
    assert.match(recovered.content, /"text":"back"/);
    assert.equal(manager.toolSummaries().length, 2);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp: background reconnect gives up after maxAttempts and lazy reconnect still works", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-reconnect-"));
  const events: Array<Record<string, unknown>> = [];
  const manager = new McpManager(
    [{ ...crashConfig(), command: "hl-missing-command-for-test", args: [] }],
    {
      logger: (event) => events.push(event),
      reconnect: { baseDelayMs: 20, maxDelayMs: 50, maxAttempts: 2 },
    },
  );
  try {
    await manager.init();
    await waitFor(() =>
      events.some((event) => event.event === "web.mcp.reconnect.gave_up"),
    );
    const scheduled = events.filter(
      (event) => event.event === "web.mcp.reconnect.scheduled",
    );
    assert.equal(scheduled.length, 2);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const scheduledAfterGiveUp = events.filter(
      (event) => event.event === "web.mcp.reconnect.scheduled",
    );
    assert.equal(scheduledAfterGiveUp.length, 2);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }

  const lazy = new McpManager([crashConfig()], {
    reconnect: { baseDelayMs: 60_000, maxAttempts: 0 },
  });
  try {
    await lazy.init();
    const tools = lazy.toolsFor();
    const crash = tools.find((tool) => tool.name === "mcp.echo.crash")!;
    const echo = tools.find((tool) => tool.name === "mcp.echo.echo")!;
    const killed = await crash.run({}, context(workspace));
    assert.equal(killed.ok, false);
    assert.equal(killed.error?.code, "MCP_DOWN");

    await new Promise((resolve) => setTimeout(resolve, 120));
    const recovered = await echo.run({ text: "lazy" }, context(workspace));
    assert.equal(recovered.ok, true);
    assert.match(recovered.content, /"text":"lazy"/);
  } finally {
    await lazy.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp: close cancels a pending reconnect and no respawn happens", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-reconnect-"));
  const events: Array<Record<string, unknown>> = [];
  const manager = new McpManager([crashConfig()], {
    logger: (event) => events.push(event),
    reconnect: { baseDelayMs: 5_000, maxDelayMs: 5_000, maxAttempts: 3 },
  });
  try {
    await manager.init();
    const crash = manager.toolsFor().find((tool) => tool.name === "mcp.echo.crash")!;
    const killed = await crash.run({}, context(workspace));
    assert.equal(killed.ok, false);

    await waitFor(() =>
      events.some((event) => event.event === "web.mcp.reconnect.scheduled"),
    );
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    events.some((event) => event.event === "web.mcp.reconnected"),
    false,
    "closed connection must not reconnect in the background",
  );
});
