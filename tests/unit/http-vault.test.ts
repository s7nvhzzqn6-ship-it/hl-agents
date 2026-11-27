import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import { createHttpTool } from "@hl/harness";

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

async function localServer(): Promise<{
  server: http.Server;
  url: string;
  lastAuth: () => string;
}> {
  let auth = "";
  const server = http.createServer((req, res) => {
    auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ auth, ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, url: "http://127.0.0.1:" + port, lastAuth: () => auth };
}

test("http: vault refs inject a header and response is redacted", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-http-vault-"));
  const local = await localServer();
  try {
    const seen: string[] = [];
    const tool = createHttpTool({
      allowPrivateNetwork: true,
      resolveVault: async (binding, ctx) => {
        seen.push(binding.ref + ":" + binding.header + ":" + ctx.purpose);
        return { ok: true, value: "s3cr3t-token" };
      },
    });
    const result = await tool.run(
      {
        url: local.url + "/me",
        vaultRefs: [
          { ref: "vault://cred-abc", header: "Authorization", prefix: "Bearer " },
        ],
      },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.equal(local.lastAuth(), "Bearer s3cr3t-token");
    assert.match(result.content, /\[REDACTED\]/);
    assert.doesNotMatch(result.content, /s3cr3t-token/);
    assert.deepEqual(seen, ["vault://cred-abc:Authorization:http"]);
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("http: vault refs require a resolver and safe headers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-http-vault-"));
  try {
    const missing = createHttpTool({ allowPrivateNetwork: true });
    const unavailable = await missing.run(
      {
        url: "https://api.example.com/me",
        vaultRefs: [{ ref: "vault://cred-abc", header: "Authorization" }],
      },
      context(workspace),
    );
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.error?.code, "VAULT_UNAVAILABLE");

    const tool = createHttpTool({
      allowPrivateNetwork: true,
      resolveVault: async () => ({ ok: true, value: "x" }),
    });
    const dangerous = await tool.run(
      {
        url: "https://api.example.com/me",
        vaultRefs: [{ ref: "vault://cred-abc", header: "Host" }],
      },
      context(workspace),
    );
    assert.equal(dangerous.ok, false);
    assert.equal(dangerous.error?.code, "INVALID_ARGS");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("http: private network targets are blocked by default", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-http-vault-"));
  const local = await localServer();
  try {
    const tool = createHttpTool({});
    const result = await tool.run(
      { url: local.url + "/secret" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "INVALID_ARGS");
    assert.match(result.content, /not allowed/);
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});
