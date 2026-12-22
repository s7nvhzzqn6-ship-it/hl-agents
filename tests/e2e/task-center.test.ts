import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { ProviderEvent } from "@hl/ai";

async function start(dir: string, provider: FakeProvider) {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider, allowBash: false,
    dataDir: path.join(dir, "data"), botsDir: path.join(dir, "bots"), skillsDir: path.join(dir, "skills"), port: 0,
  });
}

async function login(base: string): Promise<string> {
  const res = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "root", password: "rootpass" }),
  });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

test("阶段 4：/api/tasks/active 反映回合运行态并完成态", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-tasks-active-"));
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
  // 用一个可持续产出的 provider（脚本先给一个长任务，后续任务给 done）
  const script: ProviderEvent[][] = [
    [{ type: "text", delta: "task one" }, { type: "done", stopReason: "end" }],
    [{ type: "text", delta: "task two" }, { type: "done", stopReason: "end" }],
  ];
  server = await start(dir, new FakeProvider(script));
  const base = server.url.replace(/\/$/, "");
  const cookie = await login(base);
  const headers = { cookie, "content-type": "application/json" };
  const bot = await (await fetch(base + "/api/bots", { method: "POST", headers, body: JSON.stringify({ name: "TaskBot" }) })).json() as { id: string };

  const before = await (await fetch(base + "/api/tasks/active", { headers: { cookie } })).json() as { tasks: unknown[] };
  assert.equal(before.tasks.length, 0);

  const turnRes = await fetch(base + "/api/bots/" + bot.id + "/turns", {
    method: "POST", headers, body: JSON.stringify({ input: "做一个任务", clientTurnId: "ct-task-1" }),
  });
  assert.equal(turnRes.status, 202);
  const { turnId } = await turnRes.json() as { turnId: string };

  // 等待完成
  let task: { id: string; status: string; kind: string; title: string; cancelable: boolean; retryable: boolean } | undefined;
  for (let i = 0; i < 60; i += 1) {
    const view = await (await fetch(base + "/api/tasks/active", { headers: { cookie } })).json() as {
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
  const single = await fetch(base + "/api/tasks/" + turnId, { headers: { cookie } });
  assert.equal(single.status, 200);
  assert.equal((await single.json() as { id: string }).id, turnId);

  // 不存在的任务 404
  const missing = await fetch(base + "/api/tasks/nonexistent", { headers: { cookie } });
  assert.equal(missing.status, 404);
});

test("阶段 4：任务中心需认证", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-tasks-auth-"));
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
  server = await start(dir, new FakeProvider([]));
  const res = await fetch(server.url + "/api/tasks/active");
  assert.equal(res.status, 401);
});
