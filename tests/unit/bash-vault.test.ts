import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import { createBashTool } from "@hl/harness";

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

test("bash: vault refs are injected as env and scrubbed from output", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-bash-vault-"));
  try {
    const seen: string[] = [];
    const bash = createBashTool({
      allowed: true,
      resolveVault: async (binding) => {
        seen.push(binding.ref + ":" + binding.env);
        return { ok: true, value: "s3cr3t-token" };
      },
    });
    const result = await bash.run(
      {
        command: "printf '%s' \"$HL_TOKEN\"",
        vaultRefs: [{ ref: "vault://cred-abc", env: "HL_TOKEN" }],
      },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.match(result.content, /\[REDACTED\]/);
    assert.doesNotMatch(result.content, /s3cr3t-token/);
    assert.deepEqual(seen, ["vault://cred-abc:HL_TOKEN"]);

    const encoded = await bash.run(
      {
        command: "printf '%s' \"$HL_TOKEN\" | base64",
        vaultRefs: [{ ref: "vault://cred-abc", env: "HL_TOKEN" }],
      },
      context(workspace),
    );
    assert.equal(encoded.ok, true);
    assert.doesNotMatch(encoded.content, /czNjcjN0LXRva2Vu/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("bash: vault refs reject dangerous env names and missing resolvers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-bash-vault-"));
  try {
    const bash = createBashTool({
      allowed: true,
      resolveVault: async () => ({ ok: true, value: "x" }),
    });
    const dangerous = await bash.run(
      {
        command: "echo hi",
        vaultRefs: [{ ref: "vault://cred-abc", env: "PATH" }],
      },
      context(workspace),
    );
    assert.equal(dangerous.ok, false);

    const missing = createBashTool({ allowed: true });
    const unavailable = await missing.run(
      {
        command: "echo hi",
        vaultRefs: [{ ref: "vault://cred-abc", env: "HL_TOKEN" }],
      },
      context(workspace),
    );
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.error?.code, "VAULT_UNAVAILABLE");

    const denied = await bash.run(
      {
        command: "echo hi",
        vaultRefs: [{ ref: "vault://cred-abc", env: "HL_TOKEN" }],
      },
      context(workspace),
    );
    assert.equal(denied.ok, true);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
