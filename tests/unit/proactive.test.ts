import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Provider } from "@hl/ai";
import {
  LearningRuleStore,
  LearningStore,
  ProactiveStore,
  collectProactiveSignals,
  DEFAULT_BOT_ID,
  enqueueProactiveIfDue,
  emptySessionState,
  normalizeProactiveConfig,
  thinkProactively,
} from "@hl/host";

test("proactive config normalizes limits and unlimited budgets", () => {
  assert.deepEqual(normalizeProactiveConfig(null), {
    enabled: true,
    intervalMinutes: 0,
    maxPerDay: 4,
    channels: [{ type: "inbox" }],
    model: "",
  });
  assert.deepEqual(
    normalizeProactiveConfig({ enabled: false, intervalMinutes: 1, maxPerDay: 0 }),
    { enabled: false, intervalMinutes: 1, maxPerDay: 1, channels: [{ type: "inbox" }], model: "" },
  );
  assert.deepEqual(normalizeProactiveConfig({ maxPerDay: -1 }), {
    enabled: true,
    intervalMinutes: 0,
    maxPerDay: -1,
    channels: [{ type: "inbox" }],
    model: "",
  });
  // model 被保留并裁剪，非法值回退为空串
  assert.equal(normalizeProactiveConfig({ model: "  deepseek-flash  " }).model, "deepseek-flash");
  assert.equal(normalizeProactiveConfig({ model: "bad\nname" }).model, "");
  assert.deepEqual(
    normalizeProactiveConfig({
      channels: [
        { type: "windows" },
        { type: "connector", connectorId: "mail", tool: "send", label: "邮件" },
        { type: "connector", connectorId: "bad id", tool: "send" },
      ],
    }).channels,
    [
      { type: "windows" },
      { type: "connector", connectorId: "mail", tool: "send", label: "邮件" },
    ],
  );
});

test("proactive signals observe other bots without acting on them", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-proactive-bots-"));
  try {
    const inbox = {
      list: async () => [
        {
          id: "inbox-comm-1",
          botId: "comm",
          type: "notice" as const,
          title: "季度报告相关邮件已到",
          createdAt: Date.now(),
          read: false,
        },
      ],
    };
    const otherSession = emptySessionState();
    otherSession.currentTopic = "季度报告";
    const current = {
      record: {
        botId: "main",
        turns: [
          {
            id: "turn-1",
            botId: "main",
            user: { content: "季度报告进展如何" },
            status: "done",
            startedAt: Date.now(),
            endedAt: Date.now(),
            tools: [],
          },
        ],
      },
      profile: { name: "主助手" },
      sessionState: emptySessionState(),
    };
    const other = {
      record: { botId: "comm", turns: [] },
      profile: { name: "通信Bot" },
      sessionState: otherSession,
    };
    const ctx = {
      states: new Map([
        ["main", current],
        ["comm", other],
      ]),
      inbox,
      learning: new LearningStore(root),
      learningRules: new LearningRuleStore(root),
      proactive: new ProactiveStore(root),
    };
    const signals = await collectProactiveSignals(
      ctx as unknown as Parameters<typeof collectProactiveSignals>[0],
      current as never,
    );
    const cross = signals.find((signal) => signal.id === "cross-bot");
    assert.ok(cross);
    assert.equal(cross.source, "bot");
    assert.match(cross.text, /通信Bot/);
    assert.match(cross.text, /只观察，不代为执行/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("proactive signals include a real context state signal only when worth reviewing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-proactive-ctx-"));
  try {
    const current = {
      record: {
        botId: "main",
        turns: [
          { id: "t1", botId: "main", user: { content: "任务" }, status: "done", tools: [] },
        ],
        summary: "长期摘要".repeat(50),
        lastCompactTurn: 1,
      },
      profile: { name: "主助手" },
      sessionState: emptySessionState(),
    };
    const ctx = {
      states: new Map([["main", current]]),
      inbox: { list: async () => [] },
      learning: new LearningStore(root),
      learningRules: new LearningRuleStore(root),
      proactive: new ProactiveStore(root),
      contextUsageOf: () => ({ ratio: 0.7 }),
    };
    const signals = await collectProactiveSignals(
      ctx as unknown as Parameters<typeof collectProactiveSignals>[0],
      current as never,
    );
    const contextSignal = signals.find((signal) => signal.id === "context-state");
    assert.ok(contextSignal);
    assert.equal(contextSignal.source, "session");
    assert.match(contextSignal.text, /70%/);
    assert.match(contextSignal.text, /长期摘要/);

    // 占用低且距上次压缩很近时，不加入上下文信号，避免无谓唤醒模型。
    const quietCtx = { ...ctx, contextUsageOf: () => ({ ratio: 0.1 }) };
    const quiet = await collectProactiveSignals(
      quietCtx as unknown as Parameters<typeof collectProactiveSignals>[0],
      { ...current, record: { ...current.record, turns: current.record.turns.slice(0, 1) } } as never,
    );
    assert.equal(quiet.find((signal) => signal.id === "context-state"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("idle main bot enqueues proactive thinking from worker signals immediately", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-proactive-main-"));
  try {
    const queued: Array<{ type: string; status?: string }> = [];
    const main = {
      record: { botId: DEFAULT_BOT_ID, turns: [] },
      profile: { name: "hl" },
      sessionState: emptySessionState(),
      consolidation: null,
      learningPhases: new Map(),
      queuedTurns: [],
    };
    const worker = {
      record: {
        botId: "bot-8db8a44c",
        turns: [
          {
            id: "turn-worker",
            botId: "bot-8db8a44c",
            user: { content: "通信助手刚处理完一封邮件" },
            status: "done",
            startedAt: Date.now() - 11 * 60_000,
            endedAt: Date.now() - 10 * 60_000,
            tools: [],
          },
        ],
      },
      profile: { name: "通信助手" },
      sessionState: emptySessionState(),
      consolidation: null,
      learningPhases: new Map(),
      queuedTurns: [],
    };
    let mainBusy = false;
    const ctx = {
      states: new Map([
        [main.record.botId, main],
        [worker.record.botId, worker],
      ]),
      proactive: new ProactiveStore(root),
      consolidation: {
        list: async () => queued,
        enqueue: async (_botId: string, input: { type: string }) => {
          queued.push({ ...input, status: "pending" });
          return input;
        },
      },
      isClosing: () => false,
      hasOwnRunningTurn: () => mainBusy,
    };
    const castCtx = ctx as unknown as Parameters<typeof enqueueProactiveIfDue>[0];

    assert.equal(await enqueueProactiveIfDue(castCtx, main as never), true);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.type, "suggest");

    // 子 Bot 刚结束的 Turn 也能立刻触发，不再等固定静默期。
    queued.length = 0;
    worker.record.turns[0]!.endedAt = Date.now();
    assert.equal(await enqueueProactiveIfDue(castCtx, main as never), true);
    assert.equal(queued.length, 1);

    // 主 Bot 自己正在跑 Turn 时不打扰。
    queued.length = 0;
    mainBusy = true;
    assert.equal(await enqueueProactiveIfDue(castCtx, main as never), false);
    assert.equal(queued.length, 0);

    // 轨迹还在落盘、复盘尚未入队时也不打扰。
    mainBusy = false;
    worker.learningPhases.set("turn-worker", "queued");
    assert.equal(await enqueueProactiveIfDue(castCtx, main as never), false);
    assert.equal(queued.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("proactive thinking 回报含缓存口径的 usage 与实际模型条目名", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-proactive-usage-"));
  try {
    const provider: Provider = {
      id: "proactive-fake",
      async *complete() {
        yield { type: "text", delta: '{"suggestions":[]}' };
        yield {
          type: "usage",
          usage: { inputTokens: 800, outputTokens: 40, cacheReadTokens: 600 },
        };
        yield { type: "done", stopReason: "end" };
      },
    };
    const state = {
      record: { botId: "main", turns: [] },
      profile: { name: "主助手" },
      sessionState: { ...emptySessionState(), currentTopic: "季度报告" },
    };
    const ctx = {
      states: new Map([["main", state]]),
      proactive: new ProactiveStore(root),
      learning: new LearningStore(root),
      learningRules: new LearningRuleStore(root),
      inbox: { list: async () => [] },
      modelEntry: () => ({
        name: "proactive-model",
        model: "model-id",
        provider: "deepseek",
        baseUrl: "http://fake",
      }),
      providerFor: () => provider,
    };
    const result = await thinkProactively(
      ctx as unknown as Parameters<typeof thinkProactively>[0],
      state as never,
    );
    assert.equal(result.model, "proactive-model");
    assert.equal(result.tokens, 840);
    assert.deepEqual(result.usage, {
      inputTokens: 800,
      outputTokens: 40,
      cacheReadTokens: 600,
      promptCacheMissTokens: 200,
    });
    assert.ok(result.at > 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("proactive store dedupes suggestions and reserves daily budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-proactive-"));
  try {
    let now = Date.now();
    const store = new ProactiveStore(root, () => new Date(now));
    const draft = {
      title: "整理季度报告",
      detail: "汇总当前未完成事项并给出摘要",
      reason: "会话状态里有明确下一步",
      confidence: "high" as const,
      source: "session" as const,
      prompt: "整理季度报告并给出摘要",
    };

    const first = await store.add("main", [draft, { ...draft, title: " 整理季度报告 " }]);
    assert.equal(first.length, 1);
    const duplicate = await store.add("main", [draft]);
    assert.equal(duplicate.length, 0);
    assert.equal((await store.list("main")).length, 1);

    assert.equal(await store.reserve("main", 1), true);
    assert.equal(await store.reserve("main", 1), false);
    assert.equal(await store.reserve("main", -1), true);
    await store.finish("main", 120);
    const budget = await store.readBudget("main");
    assert.equal(budget.tokens, 120);
    assert.ok(budget.calls >= 2);
    assert.equal(await store.isDue("main", 30), false);
    now += 31 * 60_000;
    assert.equal(await store.isDue("main", 30), true);

    const accepted = await store.setStatus("main", first[0]!.id, "accepted");
    assert.equal(accepted?.status, "accepted");
    assert.equal(await store.setStatus("main", first[0]!.id, "dismissed"), null);

    const audit = await readFile(path.join(store.dir("main"), "audit.jsonl"), "utf8");
    assert.match(audit, /"action":"created"/);
    assert.match(audit, /"action":"accepted"/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
