import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DelegationLedger, type DelegationRecord } from "@hl/domain-bots";

function record(id: string, overrides: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    id, kind: "tool", fromBotId: "a", targetBotId: "b", targetTurnId: "turn-" + id,
    targetName: "B", task: "t", status: "pending", createdAt: Date.now(),
    deadlineAt: Date.now() + 60_000, ...overrides,
  };
}

test("委派账本：先登记、目标 Turn 绑定、终态标记持久化", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-delegation-ledger-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const ledger = new DelegationLedger(dir);
  await ledger.create(record("d1", { targetTurnId: "" }));
  assert.equal((await ledger.get("d1"))?.targetTurnId, "");
  await ledger.updateTarget("d1", "turn-real");
  assert.equal((await ledger.get("turn-real"))?.targetTurnId, "turn-real");
  await ledger.mark("turn-real", "done");
  assert.equal((await ledger.get("turn-real"))?.status, "done");
  assert.equal((await ledger.pending()).length, 0);

  // 新实例重新加载，终态保持
  const reloaded = new DelegationLedger(dir);
  assert.equal((await reloaded.get("turn-real"))?.status, "done");
});

test("委派账本：重启恢复未完成记录 + deadline 扫描", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-delegation-ledger-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const ledger = new DelegationLedger(dir);
  await ledger.create(record("d1", { deadlineAt: Date.now() + 1000 }));
  await ledger.create(record("d2", { deadlineAt: Date.now() - 1000 }));
  assert.equal((await ledger.recoverable()).length, 2);
  assert.equal((await ledger.pending()).length, 1);
  assert.equal((await ledger.expired()).length, 1);
  await ledger.mark("d2", "cancelled");
  assert.equal((await ledger.recoverable()).length, 1);
});

test("委派账本：祖先链环检测与并发上限", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-delegation-ledger-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const ledger = new DelegationLedger(dir);
  // a→b→c 的在途链
  await ledger.create(record("d1", { fromBotId: "a", targetBotId: "b" }));
  await ledger.create(record("d2", { fromBotId: "b", targetBotId: "c" }));
  // c 再委派给 a 会形成环
  assert.equal(await ledger.wouldCycle("c", "a"), true);
  // c 委派给 d 不成环
  assert.equal(await ledger.wouldCycle("c", "d"), false);
  assert.equal(await ledger.pendingCount("a"), 1);
  assert.equal(await ledger.pendingCount("b"), 1);
});
