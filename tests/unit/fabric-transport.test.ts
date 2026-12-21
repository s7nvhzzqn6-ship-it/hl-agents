import test from "node:test";
import assert from "node:assert/strict";
import { createHttpTransport, createNodeWorker } from "../../packages/fabric/src/index.ts";
import type { NodeTask } from "../../packages/fabric/src/index.ts";

test("http-transport: poll 拉任务并解析游标", async () => {
  let calls = 0;
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body ?? "{}")) as { after: number };
    return new Response(JSON.stringify({ tasks: [{ taskId: "t" + body.after, botId: "main", type: "ping" }], nextCursor: body.after + 1 }), { status: 200 });
  };
  const transport = createHttpTransport<NodeTask>({
    baseUrl: "http://control", instanceId: "node-1", credential: "tok", fetchImpl: fakeFetch as typeof fetch,
    requestTimeoutMs: 1000, idleIntervalMs: 1, backoffMinMs: 1, backoffMaxMs: 1,
  });
  const batch = await transport.poll({ value: "0" });
  assert.equal(batch.messages.length, 1);
  assert.equal(batch.nextCursor, "1");
  assert.equal(calls, 1);
  await transport.send({ taskId: "t0", botId: "main", ok: true } as never);
  assert.equal(calls, 2);
});

test("http-transport: abort 后 poll 返回空而不抛", async () => {
  const fakeFetch = async () => { throw new Error("network down"); };
  const transport = createHttpTransport<NodeTask>({
    baseUrl: "http://control", instanceId: "node-1", credential: "tok", fetchImpl: fakeFetch as typeof fetch,
    requestTimeoutMs: 1000, idleIntervalMs: 1, backoffMinMs: 1, backoffMaxMs: 1,
  });
  transport.abort();
  const batch = await transport.poll({ value: "5" });
  assert.equal(batch.messages.length, 0);
  assert.equal(batch.nextCursor, "5");
});

test("node-worker: 握手 + 执行一次任务 + 回投", async () => {
  const calls: string[] = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.endsWith("/hello")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.endsWith("/poll")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { after: number };
      if (body.after === 0) return new Response(JSON.stringify({ tasks: [{ taskId: "t1", botId: "main", type: "ping" }], nextCursor: 1 }), { status: 200 });
      return new Response(JSON.stringify({ tasks: [], nextCursor: 1 }), { status: 200 });
    }
    if (url.endsWith("/result")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
  const executed: string[] = [];
  const worker = createNodeWorker({
    baseUrl: "http://control", instanceId: "node-1", credential: "tok", fetchImpl: fakeFetch as typeof fetch,
    hello: { instanceId: "node-1", role: "bot-node", capabilities: { version: 1, capabilities: [] }, credential: "tok" },
    executeTask: async (task) => { executed.push(task.taskId); return { taskId: task.taskId, botId: task.botId, ok: true }; },
    idleIntervalMs: 1, backoffMinMs: 1, backoffMaxMs: 1, requestTimeoutMs: 1000,
  });
  const run = worker.start();
  await new Promise((r) => setTimeout(r, 50));
  worker.stop();
  await run;
  assert.ok(executed.includes("t1"));
  assert.ok(calls.some((c) => c.endsWith("/hello")));
  assert.ok(calls.some((c) => c.endsWith("/result")));
});