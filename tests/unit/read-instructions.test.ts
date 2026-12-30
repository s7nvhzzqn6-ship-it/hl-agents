import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import { createReadTool } from "@hl/harness";
import { ConversationStore } from "@hl/host";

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

test("read: 嵌套 AGENTS.md / CLAUDE.md 按目录层级注入且同目录不重复", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-read-nested-"));
  try {
    await mkdir(path.join(workspace, "sub", "nested"), { recursive: true });
    await writeFile(path.join(workspace, "AGENTS.md"), "ROOT-RULES", "utf8");
    await writeFile(path.join(workspace, "sub", "AGENTS.md"), "SUB-RULES", "utf8");
    await writeFile(path.join(workspace, "sub", "nested", "CLAUDE.md"), "NESTED-RULES", "utf8");
    await writeFile(path.join(workspace, "sub", "nested", "a.txt"), "hello", "utf8");
    const read = createReadTool();
    const first = await read.run({ path: "sub/nested/a.txt" }, context(workspace));
    assert.equal(first.ok, true);
    assert.match(first.content, /hello/);
    assert.match(first.content, /Instructions from: sub\/nested\/CLAUDE\.md[\s\S]*NESTED-RULES/);
    assert.match(first.content, /Instructions from: sub\/AGENTS\.md[\s\S]*SUB-RULES/);
    // 根目录指令由 system prompt 注入，read 不重复追加
    assert.doesNotMatch(first.content, /ROOT-RULES/);
    // 同一目录再次读取不再重复注入
    const second = await read.run({ path: "sub/nested/a.txt" }, context(workspace));
    assert.equal(second.ok, true);
    assert.doesNotMatch(second.content, /system-reminder/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("store: 原始工具参数可独立存档与读取（供 arguments 折叠后审计）", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-tool-args-"));
  try {
    const store = new ConversationStore(root);
    const args = JSON.stringify({ command: "clish -x /etc/clish-enable -c 'show version'" });
    await store.writeToolArgs("main", "call_abc", args);
    assert.equal(await store.readToolArgs("main", "call_abc"), args);
    assert.equal(await store.readToolArgs("main", "call_missing"), null);
    await assert.rejects(() => store.writeToolArgs("main", "../escape", args));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
