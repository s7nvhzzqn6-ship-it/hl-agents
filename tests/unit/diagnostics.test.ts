import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { classifyErrorCode, DiagnosticsStore, type TurnMetricRecord } from "@hl/host";

function metric(overrides: Partial<TurnMetricRecord>): TurnMetricRecord {
  return {
    at: 1_700_000_000_000,
    botId: "main",
    turnId: "turn-1",
    model: "deepseek",
    status: "done",
    durationMs: 1200,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 80,
    promptCacheMissTokens: 20,
    cacheHitRatio: 0.8,
    context: { system: 10, tools: 20, messages: 30, used: 60, limit: 100 },
    messages: 4,
    historyChars: 300,
    toolCalls: 2,
    ...overrides,
  };
}

test("diagnostics store writes per-turn metrics and filters by bot/time", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-diag-"));
  try {
    const now = new Date(2026, 0, 10, 12, 0, 0).getTime();
    const store = new DiagnosticsStore(root, () => now);
    await store.recordTurn(metric({ at: now - 1000, turnId: "turn-a" }));
    await store.recordTurn(metric({ at: now, turnId: "turn-b", botId: "child" }));

    const all = await store.recentTurns({ limit: 10 });
    assert.equal(all.length, 2);
    assert.equal(all[0]?.turnId, "turn-b");
    assert.equal(all[1]?.turnId, "turn-a");

    const child = await store.recentTurns({ limit: 10, botId: "child" });
    assert.equal(child.length, 1);
    assert.equal(child[0]?.cacheHitRatio, 0.8);

    const recent = await store.recentTurns({ limit: 10, since: now });
    assert.equal(recent.length, 1);
    assert.equal(recent[0]?.turnId, "turn-b");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("diagnostics store classifies provider status and aggregates error counts", async () => {
  assert.equal(classifyErrorCode(401), "AUTH_REQUIRED");
  assert.equal(classifyErrorCode(403), "AUTH_REQUIRED");
  assert.equal(classifyErrorCode(429), "RATE_LIMITED");
  assert.equal(classifyErrorCode(400), "PROVIDER_ERROR");
  assert.equal(classifyErrorCode(400, "CONTENT_BLOCKED"), "CONTENT_BLOCKED");

  const root = await mkdtemp(path.join(os.tmpdir(), "hl-diag-error-"));
  try {
    const now = new Date(2026, 0, 10, 12, 0, 0).getTime();
    const store = new DiagnosticsStore(root, () => now);
    await store.recordError({
      at: now - 3000,
      botId: "main",
      code: "AUTH_REQUIRED",
      httpStatus: 401,
      retryable: false,
      message: "missing api key",
    });
    await store.recordError({
      at: now - 2000,
      botId: "main",
      code: "AUTH_REQUIRED",
      httpStatus: 401,
      retryable: false,
      message: "invalid api key",
    });
    await store.recordError({
      at: now - 1000,
      botId: "main",
      code: "PROVIDER_ERROR",
      httpStatus: 400,
      retryable: true,
      message: "bad request",
    });

    const summary = await store.errorSummary({ days: 7 });
    assert.equal(summary.total, 3);
    const auth = summary.byCode.find((entry) => entry.code === "AUTH_REQUIRED");
    assert.equal(auth?.count, 2);
    assert.equal(auth?.lastMessage, "invalid api key");
    const provider = summary.byCode.find((entry) => entry.code === "PROVIDER_ERROR");
    assert.equal(provider?.retryable, 1);

    const recent = await store.recentErrors({ limit: 2 });
    assert.equal(recent.length, 2);
    assert.equal(recent[0]?.message, "bad request");

    const filtered = await store.recentErrors({ code: "AUTH_REQUIRED" });
    assert.equal(filtered.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("diagnostics store reads host JSONL logs from HL_HOME", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hl-diag-home-"));
  const previous = process.env.HL_HOME;
  const now = new Date(2026, 0, 10, 12, 0, 0).getTime();
  try {
    process.env.HL_HOME = home;
    await mkdir(path.join(home, "logs"), { recursive: true });
    const file = path.join(home, "logs", "hl-2026-01-10.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ ts: new Date(now - 2000).toISOString(), event: "web.turn.error", botId: "main", code: "AUTH_REQUIRED" }),
        JSON.stringify({ ts: new Date(now - 1000).toISOString(), event: "provider.fallback", botId: "main" }),
        JSON.stringify({ ts: new Date(now).toISOString(), event: "web.turn.error", botId: "child" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const store = new DiagnosticsStore(path.join(home, "data"), () => now);
    const all = await store.recentLogs({ limit: 10 });
    assert.equal(all.length, 3);
    assert.equal(all[0]?.event, "web.turn.error");
    assert.equal(all[0]?.botId, "child");

    const errors = await store.recentLogs({ limit: 10, event: "web.turn.error" });
    assert.equal(errors.length, 2);

    const bot = await store.recentLogs({ limit: 10, botId: "main" });
    assert.equal(bot.length, 2);
  } finally {
    if (previous === undefined) delete process.env.HL_HOME;
    else process.env.HL_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
