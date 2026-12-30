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

test("mcp: tools are discovered and vault refs are injected into arguments", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-vault-"));
  const manager = new McpManager(
    [
      {
        name: "echo",
        command: process.execPath,
        args: [fixture],
        timeoutMs: 5_000,
      },
    ],
    {
      resolveVault: async (binding, ctx) => {
        assert.equal(binding.ref, "vault://cred-abc");
        assert.equal(ctx.purpose, "mcp");
        assert.equal(ctx.target, "mcp.echo.echo");
        return { ok: true, value: "s3cr3t-token" };
      },
    },
  );
  try {
    await manager.init();
    const tools = manager.toolsFor((binding, context) => resolve(binding, context));
    assert.equal(tools.length, 1);
    const tool = tools[0]!;
    assert.equal(tool.name, "mcp.echo.echo");
    assert.match(tool.description ?? "", /Echo the arguments/);
    assert.equal(
      (tool.inputSchema as { properties?: Record<string, unknown> }).properties?.vaultRefs !==
        undefined,
      true,
    );

    const resolve = async (_binding: unknown, _context: unknown) =>
      ({ ok: true, value: "s3cr3t-token" }) as const;
    const result = await tool.run(
      {
        text: "hi",
        vaultRefs: [{ ref: "vault://cred-abc", arg: "apiKey" }],
      },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /"text":"hi"/);
    assert.match(result.content, /\[REDACTED\]/);
    assert.doesNotMatch(result.content, /s3cr3t-token/);

    const nested = await tool.run(
      {
        text: "hi",
        credentials: { existing: "keep" },
        vaultRefs: [{ ref: "vault://cred-abc", arg: "credentials.token" }],
      },
      context(workspace),
    );
    assert.equal(nested.ok, true);
    assert.match(nested.content, /"existing":"keep"/);
    assert.match(nested.content, /\[REDACTED\]/);

    assert.equal(manager.toolSummaries().length, 1);
    assert.equal(manager.toolSummaries()[0]?.name, "mcp.echo.echo");
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp: denied vault refs fail before the tool call", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-vault-"));
  const manager = new McpManager(
    [
      {
        name: "echo",
        command: process.execPath,
        args: [fixture],
        timeoutMs: 5_000,
      },
    ],
    {
      resolveVault: async () => ({
        ok: false,
        code: "VAULT_FORBIDDEN",
        message: "credential is owned by another bot",
      }),
    },
  );
  try {
    await manager.init();
    const tool = manager.toolsFor()[0]!;
    const result = await tool.run(
      {
        text: "hi",
        vaultRefs: [{ ref: "vault://cred-other", arg: "apiKey" }],
      },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "VAULT_FORBIDDEN");
    assert.doesNotMatch(result.content, /s3cr3t-token/);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("mcp: denyTools hides tools and duplicate refs are rejected", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-vault-"));
  const manager = new McpManager(
    [
      {
        name: "echo",
        command: process.execPath,
        args: [fixture],
        timeoutMs: 5_000,
        denyTools: ["echo"],
      },
    ],
    {},
  );
  try {
    await manager.init();
    assert.equal(manager.toolsFor().length, 0);
    assert.equal(manager.toolSummaries().length, 0);
  } finally {
    await manager.close();
    await rm(workspace, { recursive: true, force: true });
  }

  const manager2 = new McpManager(
    [{ name: "echo", command: process.execPath, args: [fixture], timeoutMs: 5_000 }],
    {},
  );
  try {
    await manager2.init();
    const tool = manager2.toolsFor()[0]!;
    const bad = await tool.run(
      {
        text: "hi",
        vaultRefs: [
          { ref: "vault://cred-a", arg: "apiKey" },
          { ref: "vault://cred-b", arg: "apiKey" },
        ],
      },
      context(workspace),
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.error?.code, "INVALID_ARGS");
    const proto = await tool.run(
      {
        text: "hi",
        vaultRefs: [{ ref: "vault://cred-a", arg: "__proto__.polluted" }],
      },
      context(workspace),
    );
    assert.equal(proto.ok, false);
    assert.equal(proto.error?.code, "INVALID_ARGS");
  } finally {
    await manager2.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
