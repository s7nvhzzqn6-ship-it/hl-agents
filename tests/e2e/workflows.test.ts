import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { WorkflowRunView, WorkflowsView } from "@hl/protocol";

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    maxContextChars: 200_000,
    configPath: null,
  };
}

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

async function call(
  server: RunningWebServer,
  cookie: string,
  route: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(server.url + route, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    json: response.status === 204 ? null : await response.json(),
  };
}

async function waitRun(
  server: RunningWebServer,
  cookie: string,
  runId: string,
  status: string,
): Promise<WorkflowRunView> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const view = (await call(server, cookie, "/api/workflows")).json as WorkflowsView;
    const run = view.runs.find((entry) => entry.id === runId);
    if (run?.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const view = (await call(server, cookie, "/api/workflows")).json as WorkflowsView;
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
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-workflow-ws-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    const botsDir = path.join(dataDir, "bots-registry");
    await mkdir(path.join(botsDir, "main"), { recursive: true });
    await writeFile(
      path.join(botsDir, "main", "bot.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "main",
        name: "主助手",
        kind: "main",
        roleId: "principal",
        status: "active",
      }),
      "utf8",
    );
    server = await startWebServer({
      config: config(workspace),
      provider: new WorkflowProvider(),
      allowBash: false,
      dataDir,
      botsDir,
      port: 0,
    });
    const bootstrap = await fetch(server.bootstrapUrl, { redirect: "manual" });
    const cookie = (bootstrap.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const created = await call(server, cookie, "/api/workflows", "POST", {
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

    const started = await call(server, cookie, "/api/workflows/" + workflowId + "/run", "POST");
    assert.equal(started.status, 200);
    const runId = started.json.runId as string;
    const waiting = await waitRun(server, cookie, runId, "waiting_approval");
    assert.ok(waiting.pendingApprovalId);
    assert.equal(waiting.stepRecords.find((entry) => entry.stepId === "build")?.status, "succeeded");
    assert.equal(waiting.stepRecords.find((entry) => entry.stepId === "check")?.branch, "approve");

    const edited = await call(server, cookie, "/api/workflows/" + workflowId, "PATCH", {
      name: "改名后的流程",
    });
    assert.equal(edited.status, 200);

    const resolved = await call(server, cookie, "/api/approvals/" + waiting.pendingApprovalId, "POST", {
      approved: true,
    });
    assert.equal(resolved.status, 200);
    const done = await waitRun(server, cookie, runId, "succeeded");
    assert.equal(done.definitionSnapshot.name, "日报发布", "在途实例应使用运行时快照");
    assert.equal(done.stepRecords.find((entry) => entry.stepId === "notify")?.status, "succeeded");

    const other = await call(server, cookie, "/api/workflows", "POST", {
      name: "别的 Bot 流程",
      botId: "health",
      steps: [{ id: "x", type: "notify", message: "x", channels: [{ type: "desktop" }] }],
    });
    assert.equal(other.status, 201);
    const mainView = (await call(server, cookie, "/api/workflows?botId=main")).json as WorkflowsView;
    assert.deepEqual(mainView.workflows.map((entry) => entry.id), [workflowId]);
    assert.ok(mainView.runs.some((entry) => entry.id === runId));
    const healthView = (await call(server, cookie, "/api/workflows?botId=health")).json as WorkflowsView;
    assert.deepEqual(healthView.workflows.map((entry) => entry.id), [other.json.id]);
    assert.equal(healthView.runs.length, 0);
    const search = (await call(server, cookie, "/api/search?q=%E6%97%A5%E6%8A%A5&botId=health")).json as {
      hits: Array<{ kind: string; id: string }>;
    };
    assert.equal(search.hits.some((hit) => hit.kind === "workflow" && hit.id === workflowId), false);
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("workflow: cyclic conditions fail at step budget", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-workflow-cycle-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await startWebServer({
      config: config(workspace),
      provider: new WorkflowProvider(),
      allowBash: false,
      dataDir,
      botsDir: path.join(dataDir, "bots-registry"),
      port: 0,
    });
    const cookie = (await fetch(server.bootstrapUrl, { redirect: "manual" })).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const created = await call(server, cookie, "/api/workflows", "POST", {
      name: "循环",
      draft: false,
      steps: [
        { id: "a", type: "condition", expression: "true", onTrue: "b", onFalse: "b" },
        { id: "b", type: "condition", expression: "true", onTrue: "a", onFalse: "a" },
      ],
    });
    assert.equal(created.status, 201);
    const started = await call(server, cookie, "/api/workflows/" + created.json.id + "/run", "POST");
    const failed = await waitRun(server, cookie, started.json.runId, "failed");
    assert.equal(failed.error, "STEP_BUDGET_EXCEEDED");
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("workflow: scheduled trigger run follows workflow terminal status", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-workflow-trigger-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  await mkdir(path.join(botsDir, "main"), { recursive: true });
  await writeFile(
    path.join(botsDir, "main", "bot.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "main",
      name: "主助手",
      kind: "main",
      roleId: "principal",
      status: "active",
    }),
    "utf8",
  );
  let server: RunningWebServer | null = null;
  try {
    server = await startWebServer({
      config: config(workspace),
      provider: new WorkflowProvider(),
      allowBash: false,
      dataDir,
      botsDir,
      port: 0,
    });
    const cookie = (await fetch(server.bootstrapUrl, { redirect: "manual" })).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const workflow = await call(server, cookie, "/api/workflows", "POST", {
      name: "触发流程",
      draft: false,
      steps: [{ id: "done", type: "notify", message: "完成", channels: [{ type: "desktop" }] }],
    });
    const task = await call(server, cookie, "/api/scheduled-tasks", "POST", {
      name: "触发工作流",
      workflowId: workflow.json.id,
      repeat: "daily",
      time: "09:00",
    });
    assert.equal(task.status, 201);
    const taskId = task.json.id as string;
    const triggered = await call(server, cookie, "/api/scheduled-tasks/" + taskId + "/run", "POST");
    assert.equal(triggered.json.status, "running");
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = await call(server, cookie, "/api/scheduled-tasks");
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
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

test("workflow: approval can be resolved after host restart", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-workflow-restart-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  await mkdir(path.join(botsDir, "main"), { recursive: true });
  await writeFile(
    path.join(botsDir, "main", "bot.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "main",
      name: "主助手",
      kind: "main",
      roleId: "principal",
      status: "active",
    }),
    "utf8",
  );
  let server: RunningWebServer | null = null;
  try {
    const start = (): Promise<RunningWebServer> =>
      startWebServer({
        config: config(workspace),
        provider: new WorkflowProvider(),
        allowBash: false,
        dataDir,
        botsDir,
        port: 0,
      });
    server = await start();
    let cookie = (await fetch(server.bootstrapUrl, { redirect: "manual" })).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const created = await call(server, cookie, "/api/workflows", "POST", {
      name: "重启审批",
      draft: false,
      steps: [{ id: "review", type: "approval", title: "确认继续", onReject: "abort" }],
    });
    const workflowId = created.json.id as string;
    const started = await call(server, cookie, "/api/workflows/" + workflowId + "/run", "POST");
    const runId = started.json.runId as string;
    const waiting = await waitRun(server, cookie, runId, "waiting_approval");
    const approvalId = waiting.pendingApprovalId!;

    await server.close();
    server = await start();
    cookie = (await fetch(server.bootstrapUrl, { redirect: "manual" })).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const resumed = await waitRun(server, cookie, runId, "waiting_approval");
    assert.equal(resumed.pendingApprovalId, approvalId);

    const resolved = await call(server, cookie, "/api/approvals/" + approvalId, "POST", {
      approved: true,
    });
    assert.equal(resolved.status, 200);
    const done = await waitRun(server, cookie, runId, "succeeded");
    assert.equal(done.stepRecords[0]?.status, "succeeded");
  } finally {
    if (server) await server.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
