import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { WorkflowRunView, WorkflowsView } from "@hl/contracts";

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

async function call(server: RunningWebServer, cookie: string, route: string, method = "GET", body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(server.url + route, {
    method, headers: { "Content-Type": "application/json", Cookie: cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: response.status === 204 ? null : await response.json() };
}

test("阶段 3：工作流可在等待审批时取消", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-stage3-wf-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
  });
  server = await startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new Stage3Provider(), allowBash: false,
    dataDir: path.join(dir, "data"), botsDir: path.join(dir, "bots"), port: 0,
  });
  const login = await fetch(server.url + "/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "root", password: "rootpass" }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  const created = await call(server, cookie, "/api/workflows", "POST", {
    name: "待审批流程",
    draft: false,
    steps: [
      { id: "approve", type: "approval", title: "确认", onReject: "notify" },
      { id: "notify", type: "notify", message: "完成", channels: [{ type: "desktop" }] },
    ],
  });
  assert.equal(created.status, 201);
  const workflowId = created.json.id as string;
  const started = await call(server, cookie, "/api/workflows/" + workflowId + "/run", "POST");
  assert.equal(started.status, 200);
  const runId = started.json.runId as string;

  // 等待进入 waiting_approval
  let run: WorkflowRunView | undefined;
  for (let i = 0; i < 100; i += 1) {
    const view = (await call(server, cookie, "/api/workflows")).json as WorkflowsView;
    run = view.runs.find((r) => r.id === runId);
    if (run?.status === "waiting_approval") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(run?.status, "waiting_approval");

  // 取消
  const cancelled = await call(server, cookie, "/api/workflow-runs/" + runId + "/cancel", "POST");
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.status, "cancelled");
  assert.ok(cancelled.json.endedAt);

  // 幂等：重复取消返回同一终态
  const again = await call(server, cookie, "/api/workflow-runs/" + runId + "/cancel", "POST");
  assert.equal(again.status, 200);
  assert.equal(again.json.status, "cancelled");
});

test("阶段 3：不存在的 workflow run 取消返回 404", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-stage3-wf404-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
  });
  server = await startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new Stage3Provider(), allowBash: false,
    dataDir: path.join(dir, "data"), botsDir: path.join(dir, "bots"), port: 0,
  });
  const login = await fetch(server.url + "/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "root", password: "rootpass" }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const res = await call(server, cookie, "/api/workflow-runs/nonexistent/cancel", "POST");
  assert.equal(res.status, 404);
});
