import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import { createWorkspaceSearchTool } from "@hl/harness";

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

test("workspace_search: 按关键词定位工作区文件中的行", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-workspace-search-"));
  try {
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(workspace, "src", "app.ts"), "const port = 8787;\n// PORT note\n", "utf8");
    await writeFile(path.join(workspace, "README.md"), "Web port is 8787\n", "utf8");
    await writeFile(path.join(workspace, "node_modules", "pkg", "index.js"), "port 8787\n", "utf8");
    await writeFile(path.join(workspace, "blob.bin"), Buffer.from([0, 1, 2, 3]));

    const tool = createWorkspaceSearchTool();
    const result = await tool.run({ query: "8787", limit: 10 }, context(workspace));
    assert.equal(result.ok, true);
    assert.match(result.content, /src\/app\.ts:1:/);
    assert.match(result.content, /README\.md:1:/);
    assert.doesNotMatch(result.content, /node_modules/);
    assert.equal(result.meta?.count, 2);

    const globbed = await tool.run(
      { query: "8787", glob: "src/**/*.ts" },
      context(workspace),
    );
    assert.equal(globbed.ok, true);
    assert.match(globbed.content, /src\/app\.ts:1:/);
    assert.doesNotMatch(globbed.content, /README\.md/);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
