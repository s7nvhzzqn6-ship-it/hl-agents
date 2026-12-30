import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { WorkflowRunView, WorkflowsView } from "@hl/contracts";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";

class WorkflowProvider implements Provider {
  readonly id = "workflow";

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request?.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    yield { type: "text", delta: "工作流步骤执行完毕" };
    yield { type: "done", stopReason: "end" };
  }
}

async function writeMainBot(_workspace: string, dataDir: string): Promise<void> {
  const botsDir = path.join(dataDir, "bots-registry");
  await mkdir(path.join(botsDir, "main"), { recursive: true });
  await writeFile(
    path.join(botsDir, "main", "bot.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "main",
      name: "主助手",
      status: "active",
    }),
    "utf8",
  );
}

async function call(
  host: TestHost,
  route: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await host.request(route, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    json: response.status === 204 ? null : await response.json(),
  };
}

async function waitRun(
  host: TestHost,
  runId: string,
  status: string,
): Promise<WorkflowRunView> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const view = (await call(host, "/api/workflows")).json as WorkflowsView;
    const run = view.runs.find((entry) => entry.id === runId);
    if (run?.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const view = (await call(host, "/api/workflows")).json as WorkflowsView;
  const run = view.runs.find((entry) => entry.id === runId);
  throw new Error(
    "workflow run did not reach " + status + ": " + JSON.stringify({
      status: run?.status,
      error: run?.error,
      stepRecords: run?.stepRecords,
    }),
  );
}

test("workflow: agent → condition → approval → notify with definition snapshot", async () => {
  const host = await createTestHost({
    provider: new WorkflowProvider(),
    prepareWorkspace: writeMainBot,
  });

  const created = await call(host, "/api/workflows", "POST", {
    name: "日报发布",
    draft: false,
    steps: [
      { id: "build", type: "agent", botId: "main", prompt: "生成日报" },
      {
        id: "check",
        type: "condition",
        expression: 'steps.build.status == "succeeded"',
        onTrue: "approve",
        onFalse: "notify",
      },
      { id: "approve", type: "approval", title: "确认发布", onReject: "notify" },
      { id: "notify", type: "notify", message: "流程完成", channels: [{ type: "desktop" }] },
    ],
  });
  assert.equal(created.status, 201);
  const workflowId = created.json.id as string;

  const started = await call(host, "/api/workflows/" + workflowId + "/run", "POST");
  assert.equal(started.status, 200);
  const runId = started.json.runId as string;
  const waiting = await waitRun(host, runId, "waiting_approval");
  assert.ok(waiting.pendingApprovalId);
  assert.equal(waiting.stepRecords.find((entry) => entry.stepId === "build")?.status, "succeeded");
  assert.equal(waiting.stepRecords.find((entry) => entry.stepId === "check")?.branch, "approve");

  const edited = await call(host, "/api/workflows/" + workflowId, "PATCH", {
    name: "改名后的流程",
  });
  assert.equal(edited.status, 200);

  const resolved = await call(host, "/api/approvals/" + waiting.pendingApprovalId, "POST", {
    approved: true,
  });
  assert.equal(resolved.status, 200);
  const done = await waitRun(host, runId, "succeeded");
  assert.equal(done.definitionSnapshot.name, "日报发布", "在途实例应使用运行时快照");
  assert.equal(done.stepRecords.find((entry) => entry.stepId === "notify")?.status, "succeeded");

  const other = await call(host, "/api/workflows", "POST", {
    name: "别的 Bot 流程",
    botId: "health",
    steps: [{ id: "x", type: "notify", message: "x", channels: [{ type: "desktop" }] }],
  });
  assert.equal(other.status, 201);
  const mainView = (await call(host, "/api/workflows?botId=main")).json as WorkflowsView;
  assert.deepEqual(mainView.workflows.map((entry) => entry.id), [workflowId]);
  assert.ok(mainView.runs.some((entry) => entry.id === runId));
  const healthView = (await call(host, "/api/workflows?botId=health")).json as WorkflowsView;
  assert.deepEqual(healthView.workflows.map((entry) => entry.id), [other.json.id]);
  assert.equal(healthView.runs.length, 0);
  const search = (await call(host, "/api/search?q=%E6%97%A5%E6%8A%A5&botId=health")).json as {
    hits: Array<{ kind: string; id: string }>;
  };
  assert.equal(search.hits.some((hit) => hit.kind === "workflow" && hit.id === workflowId), false);
});

test("workflow: cyclic conditions fail at step budget", async () => {
  const host = await createTestHost({ provider: new WorkflowProvider() });
  const created = await call(host, "/api/workflows", "POST", {
    name: "循环",
    draft: false,
    steps: [
      { id: "a", type: "condition", expression: "true", onTrue: "b", onFalse: "b" },
      { id: "b", type: "condition", expression: "true", onTrue: "a", onFalse: "a" },
    ],
  });
  assert.equal(created.status, 201);
  const started = await call(host, "/api/workflows/" + created.json.id + "/run", "POST");
  const failed = await waitRun(host, started.json.runId, "failed");
  assert.equal(failed.error, "STEP_BUDGET_EXCEEDED");
});

test("workflow: scheduled trigger run follows workflow terminal status", async () => {
  const host = await createTestHost({
    provider: new WorkflowProvider(),
    prepareWorkspace: writeMainBot,
  });
  const workflow = await call(host, "/api/workflows", "POST", {
    name: "触发流程",
    draft: false,
    steps: [{ id: "done", type: "notify", message: "完成", channels: [{ type: "desktop" }] }],
  });
  const task = await call(host, "/api/scheduled-tasks", "POST", {
    name: "触发工作流",
    workflowId: workflow.json.id,
    repeat: "daily",
    time: "09:00",
  });
  assert.equal(task.status, 201);
  const taskId = task.json.id as string;
  const triggered = await call(host, "/api/scheduled-tasks/" + taskId + "/run", "POST");
  assert.equal(triggered.json.status, "running");
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const view = await call(host, "/api/scheduled-tasks");
    const run = (view.json.runs as Array<{ taskId: string; status: string }>).find(
      (entry) => entry.taskId === taskId,
    );
    if (run?.status === "succeeded") {
      assert.ok(triggered.json.workflowRunId);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("scheduled trigger run did not follow workflow to terminal status");
});

test("workflow: approval can be resolved after host restart", async () => {
  const firstHost = await createTestHost({
    provider: new WorkflowProvider(),
    prepareWorkspace: writeMainBot,
  });
  try {
    const created = await call(firstHost, "/api/workflows", "POST", {
      name: "重启审批",
      draft: false,
      steps: [{ id: "review", type: "approval", title: "确认继续", onReject: "abort" }],
    });
    const workflowId = created.json.id as string;
    const started = await call(firstHost, "/api/workflows/" + workflowId + "/run", "POST");
    const runId = started.json.runId as string;
    const waiting = await waitRun(firstHost, runId, "waiting_approval");
    const approvalId = waiting.pendingApprovalId!;

    await firstHost.close();
    const secondHost = await createTestHost({
      provider: new WorkflowProvider(),
      workspace: firstHost.workspace,
      dataDir: firstHost.dataDir,
      botsDir: path.join(firstHost.dataDir, "bots-registry"),
    });
    try {
      const resumed = await waitRun(secondHost, runId, "waiting_approval");
      assert.equal(resumed.pendingApprovalId, approvalId);

      const resolved = await call(secondHost, "/api/approvals/" + approvalId, "POST", {
        approved: true,
      });
      assert.equal(resolved.status, 200);
      const done = await waitRun(secondHost, runId, "succeeded");
      assert.equal(done.stepRecords[0]?.status, "succeeded");
    } finally {
      await secondHost.dispose();
    }
  } finally {
    await firstHost.dispose();
  }
});
