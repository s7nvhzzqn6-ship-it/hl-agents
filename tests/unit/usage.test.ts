import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { formatTurnMeter, UsageStore } from "@hl/host";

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

test("turn meter reports context, tokens, cache, cost and last-turn duration", () => {
  const meter = formatTurnMeter({
    turn: 3,
    usage: { inputTokens: 12345, outputTokens: 678, cacheReadTokens: 9000 },
    context: { used: 45678, limit: 100000, ratio: 0.45678 },
    pricing: { inputPerMillion: 2, outputPerMillion: 5 },
    lastTurnMs: 92_000,
  });
  assert.match(meter, /^\[meter\] 第 3 轮 \|/);
  assert.match(meter, /上下文 45,678\/100,000 字符 \(46%\)/);
  assert.match(meter, /累计 12,345 输入 \/ 678 输出/);
  assert.match(meter, /缓存命中 9,000/);
  // 12345×2 + 678×5 = 28080 / 1e6 = 0.02808
  assert.match(meter, /费用约 0\.0281/);
  assert.match(meter, /上轮耗时 1min32s/);
});

test("turn meter rounds last-turn duration without a 60-second overflow", () => {
  const meter = formatTurnMeter({
    turn: 2,
    usage: { inputTokens: 0, outputTokens: 0 },
    context: { used: 1, limit: 100, ratio: 0.01 },
    lastTurnMs: 3_599_900,
  });
  assert.match(meter, /上轮耗时 60min/);
  assert.doesNotMatch(meter, /59min60s/);
});

test("turn meter tolerates missing pricing, cache and duration", () => {
  const meter = formatTurnMeter({
    turn: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    context: { used: 10, limit: 100, ratio: 0.1 },
  });
  assert.match(meter, /^\[meter\] 第 1 轮/);
  assert.match(meter, /费用 未配置单价/);
  assert.doesNotMatch(meter, /缓存命中/);
  assert.doesNotMatch(meter, /上轮耗时/);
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
