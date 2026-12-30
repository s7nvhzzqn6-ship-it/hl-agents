import { test } from "vitest";
import assert from "node:assert/strict";
import { createSkillTools, SkillRegistry, type SkillAuthorInput } from "@hl/harness";
import type { ToolContext } from "@hl/agent-core";

const ctx: ToolContext = {
  turnId: "turn-1",
  runId: "run-1",
  workspace: process.cwd(),
  signal: new AbortController().signal,
  log: () => undefined,
  budget: { maxSteps: 8, maxToolCalls: 16 },
  callId: "call-1",
};

test("skill_author: forwards create/update/delete/list to the host callback", async () => {
  const registry = new SkillRegistry({ roots: async () => [] });
  await registry.refresh();
  const calls: SkillAuthorInput[] = [];
  const tools = createSkillTools(registry, {
    author: async (input) => {
      calls.push(input);
      if (input.action === "list") {
        return { ok: true, message: "自建技能：- run-node", skills: [{ name: "run-node" }] };
      }
      return { ok: true, message: "done", name: input.name };
    },
  });
  const tool = tools.find((entry) => entry.name === "skill_author");
  assert.ok(tool);

  const created = await tool.run(
    {
      action: "create",
      name: "run-node",
      description: "运行 Node 脚本",
      triggers: ["跑 node"],
      body: "## 触发条件\n...",
    },
    ctx,
  );
  assert.equal(created.ok, true);
  assert.equal(calls[0]?.action, "create");
  assert.deepEqual(calls[0]?.triggers, ["跑 node"]);

  const badUpdate = await tool.run({ action: "update", name: "run-node" }, ctx);
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.error?.code, "INVALID_ARGS");

  const listed = await tool.run({ action: "list" }, ctx);
  assert.equal(listed.ok, true);
  assert.match(listed.content, /run-node/);

  const deleted = await tool.run({ action: "delete", name: "run-node" }, ctx);
  assert.equal(deleted.ok, true);
  assert.equal(calls.at(-1)?.action, "delete");
});

test("skill_author: accepts and forwards assets on create and update", async () => {
  const registry = new SkillRegistry({ roots: async () => [] });
  await registry.refresh();
  const calls: SkillAuthorInput[] = [];
  const tools = createSkillTools(registry, {
    author: async (input) => {
      calls.push(input);
      return { ok: true, message: "done", name: input.name };
    },
  });
  const tool = tools.find((entry) => entry.name === "skill_author");
  assert.ok(tool);
  assert.match(JSON.stringify(tool.inputSchema), /"assets"/);

  const created = await tool.run(
    {
      action: "create",
      name: "run-node",
      description: "运行 Node 脚本",
      triggers: ["跑 node"],
      body: "## 触发条件\n...",
      assets: [
        { name: "run.sh", content: "#!/bin/sh\necho hi\n" },
        { name: "report.md", kind: "template", content: "# 报告\n" },
      ],
    },
    ctx,
  );
  assert.equal(created.ok, true);
  assert.deepEqual(calls[0]?.assets, [
    { name: "run.sh", content: "#!/bin/sh\necho hi\n" },
    { name: "report.md", kind: "template", content: "# 报告\n" },
  ]);

  const updated = await tool.run(
    {
      action: "update",
      name: "run-node",
      assets: [{ name: "run.sh", kind: "script", content: "echo v2\n" }],
    },
    ctx,
  );
  assert.equal(updated.ok, true);
  assert.deepEqual(calls[1]?.assets, [
    { name: "run.sh", kind: "script", content: "echo v2\n" },
  ]);

  // 省略 assets 时 update 仍按原校验，不传 assets 字段
  const updatedBody = await tool.run(
    { action: "update", name: "run-node", body: "## 触发条件\n新正文" },
    ctx,
  );
  assert.equal(updatedBody.ok, true);
  assert.equal("assets" in (calls[2] ?? {}), false);
});

test("skill_author: is not registered without a host callback", async () => {
  const registry = new SkillRegistry({ roots: async () => [] });
  await registry.refresh();
  const tools = createSkillTools(registry, {});
  assert.equal(tools.some((entry) => entry.name === "skill_author"), false);
});
