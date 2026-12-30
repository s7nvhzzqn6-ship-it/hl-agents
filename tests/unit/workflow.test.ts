import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  evaluateWorkflowExpression,
  normalizeWorkflowDefinition,
  WorkflowStore,
} from "@hl/host";

test("workflow: expressions are safe and deterministic", () => {
  const context = {
    steps: {
      build: { status: "succeeded", summary: "已生成日报", output: { count: 3 } },
      check: { status: "failed" },
    },
    event: { kind: "webhook" },
    vars: { threshold: 2 },
  };
  assert.equal(
    evaluateWorkflowExpression('steps.build.status == "succeeded"', context),
    true,
  );
  assert.equal(
    evaluateWorkflowExpression('contains(steps.build.summary, "日报") && vars.threshold == 2', context),
    true,
  );
  assert.equal(
    evaluateWorkflowExpression('exists(steps.check.output) == false', context),
    true,
  );
  assert.equal(evaluateWorkflowExpression('event.kind == "file" || steps.build.status == "succeeded"', context), true);
  assert.equal(evaluateWorkflowExpression("vars.flag", { vars: { flag: "false" } }), false);
  assert.equal(evaluateWorkflowExpression("vars.flag", { vars: { flag: "0" } }), false);
  assert.throws(() => evaluateWorkflowExpression('globalThis.process.exit()', context));
});

test("workflow: definition normalization enforces fixed step graph", () => {
  const raw = {
    name: "日报",
    steps: [
      { id: "build", type: "agent", botId: "main", prompt: "生成日报" },
      { id: "check", type: "condition", expression: 'steps.build.status == "succeeded"', onTrue: "done", onFalse: "build" },
      { id: "done", type: "notify", message: "完成", channels: [{ type: "desktop" }] },
    ],
  };
  const definition = normalizeWorkflowDefinition(raw, 1_700_000_000_000);
  assert.equal(definition.steps.length, 3);
  assert.equal(definition.enabled, true);
  assert.equal(definition.draft, true);

  assert.throws(
    () =>
      normalizeWorkflowDefinition({
        name: "坏流程",
        steps: [
          {
            id: "check",
            type: "condition",
            expression: "true",
            onTrue: "missing",
            onFalse: "check",
          },
        ],
      }),
    /targets must reference/,
  );
  assert.throws(
    () =>
      normalizeWorkflowDefinition({
        name: "自环",
        steps: [
          { id: "loop", type: "condition", expression: "true", onTrue: "loop", onFalse: "loop" },
        ],
      }),
    /must not jump to itself/,
  );
});

test("workflow: store snapshots definitions and recovers interrupted runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-workflow-store-"));
  try {
    const store = new WorkflowStore(root);
    const definition = await store.saveWorkflow({
      name: "流程",
      steps: [{ id: "a", type: "agent", botId: "main", prompt: "做点事" }],
    });
    const run = {
      id: "wfr-test",
      workflowId: definition.id,
      workflowName: definition.name,
      definitionSnapshot: structuredClone(definition),
      status: "running" as const,
      stepRecords: [{ stepId: "a", label: "a", status: "running" as const, startedAt: Date.now() }],
      context: {},
      startedAt: Date.now(),
    };
    await store.createRun(run);
    const restarted = new WorkflowStore(root);
    const recovered = await restarted.getRun(run.id);
    assert.equal(recovered?.status, "interrupted");
    assert.equal(recovered?.stepRecords[0]?.status, "interrupted");
    assert.equal(recovered?.definitionSnapshot.id, definition.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
