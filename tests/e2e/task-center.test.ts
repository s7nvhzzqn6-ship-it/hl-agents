import { test } from "vitest";
import assert from "node:assert/strict";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";
import type { ProviderEvent } from "@hl/ai";

test("阶段 4：/api/tasks/active 反映回合运行态并完成态", async () => {
  // 用一个可持续产出的 provider（脚本先给一个长任务，后续任务给 done）
  const script: ProviderEvent[][] = [
    [{ type: "text", delta: "task one" }, { type: "done", stopReason: "end" }],
    [{ type: "text", delta: "task two" }, { type: "done", stopReason: "end" }],
  ];
  const host = await createTestHost({ provider: new FakeProvider(script) });
  const bot = await (await host.request("/api/bots", { method: "POST", body: JSON.stringify({ name: "TaskBot" }) })).json() as { id: string };

  const before = await (await host.request("/api/tasks/active")).json() as { tasks: unknown[] };
  assert.equal(before.tasks.length, 0);

  const turnRes = await host.request("/api/bots/" + bot.id + "/turns", {
    method: "POST",
    body: JSON.stringify({ input: "做一个任务", clientTurnId: "ct-task-1" }),
  });
  assert.equal(turnRes.status, 202);
  const { turnId } = await turnRes.json() as { turnId: string };

  // 等待完成
  let task: { id: string; status: string; kind: string; title: string; cancelable: boolean; retryable: boolean } | undefined;
  for (let i = 0; i < 60; i += 1) {
    const view = await (await host.request("/api/tasks/active")).json() as {
      tasks: Array<{ id: string; status: string; kind: string; title: string; cancelable: boolean; retryable: boolean }>;
    };
    task = view.tasks.find((entry) => entry.id === turnId);
    if (task && task.status !== "running") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(task, "任务中心应能看到该回合");
  assert.equal(task!.status, "done");
  assert.equal(task!.kind, "chat");
  assert.ok(task!.title.includes("做一个任务"));
  assert.equal(task!.cancelable, false);

  // GET 单任务
  const single = await host.request("/api/tasks/" + turnId);
  assert.equal(single.status, 200);
  assert.equal((await single.json() as { id: string }).id, turnId);

  // 不存在的任务 404
  const missing = await host.request("/api/tasks/nonexistent");
  assert.equal(missing.status, 404);
});

test("阶段 4：任务中心需认证", async () => {
  // Gateway 模式下未登录（无会话 cookie）应返回 401；本地设备模式 loopback 自动为本机 owner
  const host = await createTestHost({
    provider: new FakeProvider([]),
    extraServerOptions: { gatewayUrl: "http://127.0.0.1:1" },
  });
  const res = await host.request("/api/tasks/active");
  assert.equal(res.status, 401);
});
