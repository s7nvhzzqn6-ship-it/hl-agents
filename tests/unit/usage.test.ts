import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UsageStore } from "@hl/host";

test("usage store aggregates by day, model and bot with optional pricing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-usage-"));
  try {
    const day1 = new Date(2026, 0, 10, 10, 0, 0, 0).getTime();
    const day2 = new Date(2026, 0, 11, 9, 0, 0, 0).getTime();
    const store = new UsageStore(root, () => new Date(day2));

    await store.record({
      at: day1,
      botId: "main",
      model: "priced",
      source: "turn",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
    });
    await store.record({
      at: day1,
      botId: "bot-child",
      model: "priced",
      source: "turn",
      inputTokens: 10,
      outputTokens: 10,
    });
    await store.record({
      at: day2,
      botId: "main",
      model: "unpriced",
      source: "reflect",
      inputTokens: 5,
      outputTokens: 5,
    });
    // 零 token 不落账
    await store.record({
      at: day2,
      botId: "main",
      model: "priced",
      source: "proactive",
      inputTokens: 0,
      outputTokens: 0,
    });

    const summary = await store.summary({
      days: 3,
      at: day2,
      prices: { priced: { inputPerMillion: 1, outputPerMillion: 2 } },
    });

    assert.equal(summary.days, 3);
    assert.equal(summary.daily.length, 3);
    assert.equal(summary.totals.inputTokens, 115);
    assert.equal(summary.totals.outputTokens, 65);
    assert.equal(summary.totals.totalTokens, 180);
    assert.equal(summary.totals.cacheReadTokens, 20);
    assert.equal(summary.totals.calls, 3);
    // 100×1 + 50×2 + 10×1 + 10×2 = 230 / 1e6
    assert.ok(Math.abs((summary.totals.cost ?? 0) - 0.00023) < 1e-9);

    const priced = summary.byModel.find((entry) => entry.key === "priced")!;
    assert.equal(priced.totalTokens, 170);
    assert.ok(priced.cost !== null);
    const unpriced = summary.byModel.find((entry) => entry.key === "unpriced")!;
    assert.equal(unpriced.cost, null);
    assert.deepEqual(summary.unpricedModels, ["unpriced"]);

    assert.deepEqual(
      summary.byBot.map((entry) => entry.key).sort(),
      ["bot-child", "main"],
    );

    const onlyMain = await store.summary({
      days: 3,
      at: day2,
      botId: "main",
      prices: { priced: { inputPerMillion: 1, outputPerMillion: 2 } },
    });
    assert.equal(onlyMain.totals.calls, 2);
    assert.equal(onlyMain.totals.inputTokens, 105);

    const file = path.join(root, "usage", "2026-01.jsonl");
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]!).botId, "main");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("usage store ignores corrupt lines and empty ranges", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-usage-empty-"));
  try {
    const store = new UsageStore(root);
    const summary = await store.summary({ days: 7 });
    assert.equal(summary.totals.totalTokens, 0);
    assert.equal(summary.totals.cost, null);
    assert.equal(summary.daily.length, 7);
    assert.deepEqual(summary.byModel, []);
    assert.deepEqual(summary.unpricedModels, []);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
