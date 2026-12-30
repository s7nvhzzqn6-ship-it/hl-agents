import { test } from "vitest";
import assert from "node:assert/strict";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { WorkflowRunView, WorkflowsView } from "@hl/contracts";
import { createTestHost, type TestHost } from "../fixtures/test-host.ts";

class Stage3Provider implements Provider {
  readonly id = "stage3";
  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request?.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    yield { type: "text", delta: "步骤完成" };
    yield { type: "done", stopReason: "end" };
  }
}

async function call(host: TestHost, route: string, method = "GET", body?: unknown): Promise<{ status: number; json: any }> {
  const response = await host.request(route, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: response.status === 204 ? null : await response.json() };
}

test("阶段 3：工作流可在等待审批时取消", async () => {
  const host = await createTestHost({ provider: new Stage3Provider() });

  const created = await call(host, "/api/workflows", "POST", {
    name: "待审批流程",
    draft: false,
    steps: [
      { id: "approve", type: "approval", title: "确认", onReject: "notify" },
      { id: "notify", type: "notify", message: "完成", channels: [{ type: "desktop" }] },
    ],
  });
  assert.equal(created.status, 201);
  const workflowId = created.json.id as string;
  const started = await call(host, "/api/workflows/" + workflowId + "/run", "POST");
  assert.equal(started.status, 200);
  const runId = started.json.runId as string;

  // 等待进入 waiting_approval
  let run: WorkflowRunView | undefined;
  for (let i = 0; i < 100; i += 1) {
    const view = (await call(host, "/api/workflows")).json as WorkflowsView;
    run = view.runs.find((r) => r.id === runId);
    if (run?.status === "waiting_approval") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(run?.status, "waiting_approval");

  // 取消
  const cancelled = await call(host, "/api/workflow-runs/" + runId + "/cancel", "POST");
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.status, "cancelled");
  assert.ok(cancelled.json.endedAt);

  // 幂等：重复取消返回同一终态
  const again = await call(host, "/api/workflow-runs/" + runId + "/cancel", "POST");
  assert.equal(again.status, 200);
  assert.equal(again.json.status, "cancelled");
});

test("阶段 3：不存在的 workflow run 取消返回 404", async () => {
  const host = await createTestHost({ provider: new Stage3Provider() });
  const res = await call(host, "/api/workflow-runs/nonexistent/cancel", "POST");
  assert.equal(res.status, 404);
});
