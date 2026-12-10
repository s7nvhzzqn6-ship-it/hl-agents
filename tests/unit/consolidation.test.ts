import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConsolidationStore, type ConsolidationItem } from "@hl/host";
import {
  consolidationRunner,
  dueConsolidationItems,
  pendingReflectTurnIds,
} from "../../packages/host/src/manager/consolidation-runner.ts";

test("consolidation queue: failed items back off and become dead letters", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-consolidation-retry-"));
  try {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const now = start;
    const store = new ConsolidationStore(root, { now: () => new Date(now) });
    const created = await store.enqueue("main", {
      type: "reflect",
      payload: { turnId: "turn-1" },
    });
    assert.equal(created.attempts, undefined);

    let current = (await store.list("main"))[0]!;
    const delays = [30_000, 120_000, 600_000, 3_600_000];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const failed = await store.markFailed("main", current, new Error("模型失败 " + attempt));
      assert.equal(failed.attempts, attempt);
      assert.equal(failed.status, "pending");
      assert.equal(failed.nextAttemptAt, new Date(start + delays[attempt - 1]!).toISOString());
      current = (await store.list("main"))[0]!;
      assert.equal(current.attempts, attempt);
      assert.equal(current.lastError, "模型失败 " + attempt);
    }

    const dead = await store.markFailed("main", current, new Error("最后一次失败"));
    assert.equal(dead.attempts, 5);
    assert.equal(dead.status, "dead");
    assert.equal(dead.nextAttemptAt, undefined);
    const persisted = (await store.list("main"))[0]!;
    assert.equal(persisted.status, "dead");
    assert.equal(persisted.lastError, "最后一次失败");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("consolidation worker: backoff items are skipped but their traces stay protected", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const base: ConsolidationItem = {
    id: "item-1",
    type: "reflect",
    createdAt: new Date(now).toISOString(),
    payload: { turnId: "turn-backoff" },
    attempts: 1,
    status: "pending",
    nextAttemptAt: new Date(now + 60_000).toISOString(),
  };
  const dead: ConsolidationItem = {
    ...base,
    id: "item-2",
    payload: { turnId: "turn-dead" },
    status: "dead",
    nextAttemptAt: undefined,
  };
  const ready: ConsolidationItem = {
    ...base,
    id: "item-3",
    payload: { turnId: "turn-ready" },
    nextAttemptAt: undefined,
  };
  const items = [base, dead, ready];

  assert.deepEqual(
    dueConsolidationItems(items, now).map((item) => item.id),
    ["item-3"],
  );
  assert.deepEqual(pendingReflectTurnIds(items).sort(), ["turn-backoff", "turn-ready"]);
});

test("consolidation queue: keeps order, removes only processed items, ignores corrupt lines", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-consolidation-"));
  try {
    const store = new ConsolidationStore(root);
    assert.deepEqual(await store.list("main"), []);

    const first = await store.enqueue("main", {
      type: "turn",
      payload: { userContent: "先做方案", userMessageId: "msg-1" },
    });
    const second = await store.enqueue("main", {
      type: "remember",
      payload: { userText: "记住我做产品", userMessageId: "msg-2" },
    });

    let items = await store.list("main");
    assert.deepEqual(items.map((item) => item.type), ["turn", "remember"]);
    assert.equal(items[0]?.id, first.id);
    assert.equal(items[1]?.id, second.id);

    await store.remove("main", [first.id]);
    items = await store.list("main");
    assert.deepEqual(items.map((item) => item.id), [second.id]);

    const third = await store.enqueue("main", {
      type: "turn",
      payload: { userContent: "后来做原型", userMessageId: "msg-3" },
    });
    await store.remove("main", [second.id]);
    items = await store.list("main");
    assert.deepEqual(items.map((item) => item.id), [third.id]);

    const file = store.filePath("main");
    assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 1);
    await writeFile(file, (await readFile(file, "utf8")) + "{bad\n", "utf8");
    assert.equal((await store.list("main")).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("新回合作废待执行建议，但保留复盘与死信条目", async () => {
  const items = [
    { id: "suggest-pending", type: "suggest", status: "pending" },
    { id: "suggest-dead", type: "suggest", status: "dead" },
    { id: "reflect-pending", type: "reflect", status: "pending" },
  ];
  const removed: string[] = [];
  const consolidation = {
    async list(botId: string) {
      return botId === "main" ? items : [];
    },
    async remove(_botId: string, ids: readonly string[]) {
      removed.push(...ids);
    },
  };
  let aborted = 0;
  const timer = setTimeout(() => undefined, 60_000);
  timer.unref?.();
  const state = {
    record: { botId: "bot-child" },
    consolidation: null,
    consolidationTimer: timer,
    consolidationController: { abort: () => (aborted += 1) },
  };
  const ctx = { consolidation, isClosing: () => false };

  consolidationRunner.preemptConsolidation.call(ctx as never, state as never);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(aborted, 1);
  assert.equal(state.consolidationTimer, null);
  // 只撤掉还没执行的建议；复盘条目和死信保持原样。
  assert.deepEqual(removed, ["suggest-pending"]);
});
