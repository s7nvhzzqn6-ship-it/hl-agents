import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { costOf, formatTurnMeter, isPeakHour, UsageStore } from "@hl/host";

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
  // 传了 ceiling 时显示压缩线，并附 token 估算
  const withCeiling = formatTurnMeter({
    turn: 3,
    usage: { inputTokens: 100, outputTokens: 10 },
    context: { used: 45678, limit: 100000, ceiling: 85000, ratio: 0.537 },
  });
  assert.match(withCeiling, /上下文 45,678\/85,000 字符 \(54%/);
  assert.match(withCeiling, /≈35,686 tokens/);
});

test("turn meter reports last-turn delta and cache hit/miss", () => {
  const meter = formatTurnMeter({
    turn: 4,
    usage: { inputTokens: 5000, outputTokens: 500, cacheReadTokens: 4000 },
    context: { used: 100, limit: 1000, ratio: 0.1 },
    lastTurnUsage: {
      inputTokens: 2000,
      outputTokens: 150,
      cacheReadTokens: 1500,
      promptCacheMissTokens: 600,
    },
  });
  assert.match(meter, /上轮增量 \+2,000 输入 \/ \+150 输出/);
  // 供应商直接报告的未命中数优先于 input - cacheRead 推导
  assert.match(meter, /上轮命中 1,500 \/ 未命中 600/);

  const derived = formatTurnMeter({
    turn: 2,
    usage: { inputTokens: 3000, outputTokens: 300, cacheReadTokens: 1000 },
    context: { used: 100, limit: 1000, ratio: 0.1 },
    lastTurnUsage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 },
  });
  assert.match(derived, /上轮增量 \+1,000 输入 \/ \+100 输出/);
  assert.match(derived, /上轮命中 800 \/ 未命中 200/);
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


test("costOf prices cache hits separately and selects peak tier by call time", () => {
  // 北京时间 2026-01-12 10:00 周一 = 高峰；01:00 = 空闲
  const peakAt = new Date("2026-01-12T02:00:00Z").getTime();
  const offAt = new Date("2026-01-12T17:00:00Z").getTime();
  assert.equal(isPeakHour(peakAt), true);
  assert.equal(isPeakHour(offAt), false);
  // 周末不算高峰
  assert.equal(isPeakHour(new Date("2026-01-11T02:00:00Z").getTime()), false);

  const pricing = {
    inputPerMillion: 1,
    cacheReadPerMillion: 0.02,
    outputPerMillion: 4,
    peak: { inputPerMillion: 2, cacheReadPerMillion: 0.04, outputPerMillion: 8 },
  };
  // 输入 1000，其中命中 800、未命中 200，输出 100
  const base = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 };
  // 空闲：200×1 + 800×0.02 + 100×4 = 616 / 1e6
  const off = costOf({ ...base, at: offAt, pricing })!;
  assert.ok(Math.abs(off - 0.000616) < 1e-12, "空闲档=" + off);
  // 高峰：200×2 + 800×0.04 + 100×8 = 1232 / 1e6
  const peak = costOf({ ...base, at: peakAt, pricing })!;
  assert.ok(Math.abs(peak - 0.001232) < 1e-12, "高峰档=" + peak);

  // 供应商直接报告的未命中数优先
  const reported = costOf({ ...base, promptCacheMissTokens: 200, at: offAt, pricing })!;
  assert.ok(Math.abs(reported - off) < 1e-12);
});

test("costOf falls back to miss price when cache-hit price is absent", () => {
  const cost = costOf({
    inputTokens: 1000,
    outputTokens: 0,
    cacheReadTokens: 800,
    pricing: { inputPerMillion: 1, outputPerMillion: 4 },
  })!;
  // 无命中价：全部输入按未命中价 = 1000×1 / 1e6
  assert.ok(Math.abs(cost - 0.001) < 1e-12, "回落价=" + cost);
  assert.equal(costOf({ inputTokens: 10, outputTokens: 10 }), null);
});
