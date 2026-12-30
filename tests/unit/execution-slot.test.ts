import { test } from "vitest";
import assert from "node:assert/strict";
import { BotManager } from "../../packages/host/src/manager.ts";

test("execution slot: 交接后的新持有者可以正常释放执行权", async () => {
  const manager = Object.create(BotManager.prototype) as BotManager;
  (manager as unknown as { executionGates: Map<string, unknown> }).executionGates = new Map();

  const release1 = await manager.acquireExecutionSlot("bot-a", "private");
  const waiting = manager.acquireExecutionSlot("bot-a", "private");
  release1();

  const release2 = await waiting;
  assert.equal(manager.botExecutionHolder("bot-a"), "private");
  release2();

  assert.equal(manager.botExecutionHolder("bot-a"), null);
  // 原 bug 的表现是后续获取永远挂起；这里必须能重新拿到执行权
  const release3 = await Promise.race([
    manager.acquireExecutionSlot("bot-a", "private"),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("execution slot stuck")), 500)),
  ]);
  assert.equal(manager.botExecutionHolder("bot-a"), "private");
  release3();
});
