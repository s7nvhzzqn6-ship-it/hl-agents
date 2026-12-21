import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NodeRegistry } from "../../packages/host/src/node-registry.ts";

const hello = (instanceId: string, credential: string) => ({
  instanceId,
  role: "bot-node" as const,
  capabilities: { version: 1, capabilities: [{ id: "computer", kind: "computer", names: ["computer_use"] }] },
  credential,
});

test("NodeRegistry: 签发凭证、握手、校验、撤销", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-"));
  try {
    const reg = new NodeRegistry(dir);
    await reg.load();
    const token = await reg.issueToken("node-1");
    assert.equal(reg.verifyToken("node-1", token), true);
    assert.equal(reg.verifyToken("node-1", "wrong"), false);
    assert.equal(reg.hello(hello("node-1", token)), true);
    assert.equal(reg.hello(hello("node-2", "no-token")), false);
    assert.equal(reg.isOnline("node-1"), true);
    assert.equal(reg.listNodes().length, 1);
    await reg.setDeployment("node-1", {
      endpoint: "http://1.2.3.4:18789",
      port: 18789,
      remoteHost: "1.2.3.4",
      remoteHome: "/home/u/.hl/node",
      invokeCredential: token,
    });
    assert.equal(reg.hasActiveToken("node-1"), true);
    assert.equal(reg.getDeployment("node-1").endpoint, "http://1.2.3.4:18789");
    assert.equal(reg.getDeployment("node-1").invokeCredential, token);
    assert.equal(reg.listInstances().find((i) => i.instanceId === "node-1")?.endpoint, "http://1.2.3.4:18789");
    await reg.revokeToken("node-1");
    assert.equal(reg.verifyToken("node-1", token), false);
    assert.equal(reg.hasActiveToken("node-1"), false);
    // 撤销后不再保留远端地址与明文凭证
    assert.deepEqual(reg.getDeployment("node-1"), {});
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("NodeRegistry: 任务队列与结果回投", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-"));
  try {
    const reg = new NodeRegistry(dir);
    await reg.load();
    const token = await reg.issueToken("node-1");
    reg.hello(hello("node-1", token));
    reg.enqueueTask("node-1", { taskId: "t1", botId: "main", type: "ping" });
    reg.enqueueTask("node-1", { taskId: "t2", botId: "main", type: "ping" });
    const p1 = reg.pollTasks("node-1", 0);
    assert.equal(p1.tasks.length, 2);
    assert.equal(p1.nextCursor, 2);
    const p2 = reg.pollTasks("node-1", p1.nextCursor);
    assert.equal(p2.tasks.length, 0);
    reg.submitResult({ taskId: "t1", botId: "main", ok: true, events: [] });
    assert.equal(reg.getResults("t1").length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
