import { test } from "vitest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { createTestHost } from "../../fixtures/test-host.ts";
import { BOT } from "../../fixtures/web-harness.ts";

test("web: 达到预算 70% 自动生成语义摘要并折叠旧上下文", async (testContext) => {
  let summaryCalls = 0;
  const provider: Provider = {
    id: "context-auto-compact",
    async *complete(request): AsyncIterable<ProviderEvent> {
      const system = request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
      if (system.includes("fact proposals")) {
        yield { type: "text", delta: '{"facts":[]}' };
        yield { type: "done", stopReason: "end" };
        return;
      }
      if (system.includes("structured session state")) {
        yield {
          type: "text",
          delta: JSON.stringify({
            currentTopic: "",
            openCommitments: [],
            constraints: [],
            decisions: [],
            pendingQuestions: [],
            corrections: [],
            nextAction: "",
          }),
        };
        yield { type: "done", stopReason: "end" };
        return;
      }
      if (system.includes("long-term summary")) {
        summaryCalls += 1;
        yield {
          type: "text",
          delta: "## Goal\nSEMANTIC-SUMMARY-MARKER：保留旧对话关键事实与下一步。",
        };
        yield { type: "done", stopReason: "end" };
        return;
      }
      yield { type: "text", delta: "A".repeat(13_000) };
      yield { type: "done", stopReason: "end" };
    },
  };
  const host = await createTestHost({
    testContext,
    provider,
    overrides: { maxContextChars: 100_000, maxSteps: 8, maxToolCalls: 16 },
  });
  try {
    for (let index = 1; index <= 5; index += 1) {
      const response = await fetch(host.url(BOT + "/turns"), {
        method: "POST",
        headers: host.headers,
        body: JSON.stringify({ input: "turn " + index, clientTurnId: "ct-auto-" + index }),
      });
      assert.equal(response.status, 202);
      await host.waitForTurns(index);
    }
    const events = (
      await readFile(path.join(host.dataDir, "context", "main", "events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) =>
        JSON.parse(line) as {
          type: string;
          reason?: string;
          model?: string;
          edits?: Array<{ text?: string }>;
        },
      );
    const autoFold = events.find(
      (event) => event.type === "fold" && event.reason === "auto_compact",
    );
    assert.ok(autoFold, "达到 70% 预算应自动折叠旧上下文");
    assert.equal(autoFold!.model !== undefined, true, "自动压缩应记录生成语义摘要的模型");
    assert.match(
      autoFold!.edits?.map((edit) => edit.text ?? "").join("\n") ?? "",
      /SEMANTIC-SUMMARY-MARKER/,
      "自动压缩应调用模型生成语义摘要",
    );
    assert.match(
      autoFold!.edits?.map((edit) => edit.text ?? "").join("\n") ?? "",
      /可追溯来源/,
      "语义摘要应保留可按来源 ID 读回的目录",
    );
    assert.equal(summaryCalls >= 1, true, "应实际调用摘要模型");
    assert.equal(
      events.some((event) => event.type === "fold" && event.reason === "hard_safety_valve"),
      false,
      "未达硬上限时不应触发硬安全阀",
    );
    const snap = (await (
      await fetch(host.url(BOT + "/conversation"), { headers: host.headers })
    ).json()) as {
      contextUsage: {
        ratio: number;
        conversationBudget?: number;
        breakdown: { system: number; tools: number; messages: number };
        lastCompaction?: { reason?: string; before: number; after: number };
      };
    };
    assert.equal(snap.contextUsage.lastCompaction?.reason, "auto_compact");
    assert.ok(
      (snap.contextUsage.lastCompaction?.after ?? 0) <
        (snap.contextUsage.lastCompaction?.before ?? 0),
      "自动压缩后对话字符数应减少",
    );
    assert.ok(
      (snap.contextUsage.conversationBudget ?? 0) > 0,
      "用量视图应返回可用对话预算",
    );
    const expectedRatio =
      snap.contextUsage.breakdown.messages / (snap.contextUsage.conversationBudget ?? 1);
    assert.ok(
      Math.abs(snap.contextUsage.ratio - Math.min(1, expectedRatio)) < 0.001,
      `圆环比例应与自动压缩同口径：${snap.contextUsage.ratio} vs ${expectedRatio}`,
    );
    assert.ok(snap.contextUsage.ratio < 0.7, `压缩后占用应回落到 70% 以下：${snap.contextUsage.ratio}`);
  } finally {
    await host.dispose().catch(() => undefined);
  }
});

test("web: 主模型前缀缓存命中（热缓存）时跳过 70% 软压缩，不改写稳定前缀", async (testContext) => {
  let chunkChars = 1_000;
  const provider: Provider = {
    id: "context-warm-cache",
    async *complete(request): AsyncIterable<ProviderEvent> {
      const system = request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
      if (system.includes("fact proposals")) {
        yield { type: "text", delta: '{"facts":[]}' };
        yield { type: "done", stopReason: "end" };
        return;
      }
      if (system.includes("structured session state")) {
        yield {
          type: "text",
          delta: JSON.stringify({
            currentTopic: "",
            openCommitments: [],
            constraints: [],
            decisions: [],
            pendingQuestions: [],
            corrections: [],
            nextAction: "",
          }),
        };
        yield { type: "done", stopReason: "end" };
        return;
      }
      if (system.includes("long-term summary")) {
        yield { type: "text", delta: "SHOULD-NOT-SUMMARIZE" };
        yield { type: "done", stopReason: "end" };
        return;
      }
      yield { type: "text", delta: "A".repeat(chunkChars) };
      yield {
        type: "usage",
        usage: { inputTokens: 40_000, outputTokens: 500, cacheReadTokens: 38_000, promptCacheMissTokens: 2_000 },
      };
      yield { type: "done", stopReason: "end" };
    },
  };
  const host = await createTestHost({
    testContext,
    provider,
    overrides: { maxContextChars: 100_000, maxSteps: 8, maxToolCalls: 16 },
  });
  try {
    const readUsage = async () =>
      (await (
        await fetch(host.url(BOT + "/conversation"), { headers: host.headers })
      ).json()) as { contextUsage: { ratio: number; conversationBudget?: number } };
    let ratio = 0;
    let index = 0;
    while (ratio < 0.75 && index < 12) {
      index += 1;
      const response = await fetch(host.url(BOT + "/turns"), {
        method: "POST",
        headers: host.headers,
        body: JSON.stringify({ input: "warm turn " + index, clientTurnId: "ct-warm-" + index }),
      });
      assert.equal(response.status, 202);
      await host.waitForTurns(index);
      const snap = await readUsage();
      ratio = snap.contextUsage.ratio;
      if (index === 1 && snap.contextUsage.conversationBudget) {
        chunkChars = Math.max(1_000, Math.floor(snap.contextUsage.conversationBudget * 0.08));
      }
    }
    assert.ok(ratio > 0.7 && ratio < 1, `上下文应超过软阈值且未到硬上限：${ratio}`);
    const events = (
      await readFile(path.join(host.dataDir, "context", "main", "events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; reason?: string });
    assert.equal(
      events.some((event) => event.type === "fold"),
      false,
      "热缓存时不应因 70% 软阈值折叠旧上下文",
    );
  } finally {
    await host.dispose().catch(() => undefined);
  }
});

test("web: 单条受保护超长消息当轮按预算截断且原文可按 ctx 读回", async (testContext) => {
  const requests: CompletionRequest[] = [];
  const provider: Provider = {
    id: "context-oversized-message",
    async *complete(request): AsyncIterable<ProviderEvent> {
      requests.push(request);
      const system = request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
      if (system.includes("fact proposals")) {
        yield { type: "text", delta: '{"facts":[]}' };
        yield { type: "done", stopReason: "end" };
        return;
      }
      if (system.includes("structured session state")) {
        yield {
          type: "text",
          delta: JSON.stringify({
            currentTopic: "",
            openCommitments: [],
            constraints: [],
            decisions: [],
            pendingQuestions: [],
            corrections: [],
            nextAction: "",
          }),
        };
        yield { type: "done", stopReason: "end" };
        return;
      }
      yield { type: "text", delta: "ok" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const host = await createTestHost({
    testContext,
    provider,
    overrides: { maxContextChars: 32_000, maxSteps: 4, maxToolCalls: 8 },
  });
  try {
    const hugeInput = "超长背景：" + "Q".repeat(29_000);
    const response = await fetch(host.url(BOT + "/turns"), {
      method: "POST",
      headers: host.headers,
      body: JSON.stringify({ input: hugeInput, clientTurnId: "ct-oversized-1" }),
    });
    assert.equal(response.status, 202);
    await host.waitForTurns(1);
    const taskRequest = requests.find((request) =>
      request.messages.some(
        (message) => message.role === "user" && String(message.content).includes("超长背景"),
      ),
    );
    assert.ok(taskRequest, "应发出任务模型请求");
    const userMessage = taskRequest!.messages.find(
      (message) => message.role === "user" && String(message.content).includes("超长背景"),
    );
    const content = String(userMessage?.content ?? "");
    assert.ok(content.length < hugeInput.length, "超长单条消息应在投影视图中被截断");
    assert.match(content, /原文完整保留/);
    assert.match(content, /ctx:/);
    assert.equal(content.includes("Q".repeat(20_000)), false);
    const eventsFile = await readFile(
      path.join(host.dataDir, "context", "main", "events.jsonl"),
      "utf8",
    );
    assert.equal(eventsFile.includes("Q".repeat(29_000)), true, "事件日志必须保留完整原文");
    const snap = (await (
      await fetch(host.url(BOT + "/conversation"), { headers: host.headers })
    ).json()) as {
      contextUsage: {
        ratio: number;
        lastCompaction?: { reason?: string };
      };
    };
    assert.equal(snap.contextUsage.lastCompaction?.reason, "oversized_message");
    assert.ok(snap.contextUsage.ratio < 0.7, `截断后应回落到 70% 以下：${snap.contextUsage.ratio}`);
  } finally {
    await host.dispose().catch(() => undefined);
  }
});

test("web: 重置会话同时清空上下文事件日志，旧历史不会在下一轮复活", async (testContext) => {
  const requests: CompletionRequest[] = [];
  const provider: Provider = {
    id: "context-reset",
    async *complete(request): AsyncIterable<ProviderEvent> {
      requests.push(request);
      const system = request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
      if (system.includes("fact proposals")) {
        yield { type: "text", delta: '{"facts":[]}' };
        yield { type: "done", stopReason: "end" };
        return;
      }
      if (system.includes("structured session state")) {
        yield {
          type: "text",
          delta: JSON.stringify({
            currentTopic: "",
            openCommitments: [],
            constraints: [],
            decisions: [],
            pendingQuestions: [],
            corrections: [],
            nextAction: "",
          }),
        };
        yield { type: "done", stopReason: "end" };
        return;
      }
      yield { type: "text", delta: "ack" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const host = await createTestHost({
    testContext,
    provider,
    overrides: { maxSteps: 8, maxToolCalls: 16 },
  });
  const headers = host.headers;
  const send = async (input: string, clientTurnId: string) => {
    const response = await fetch(host.url(BOT + "/turns"), {
      method: "POST",
      headers,
      body: JSON.stringify({ input, clientTurnId }),
    });
    assert.equal(response.status, 202);
  };

  await send("请记住唯一代号 RESET-SECRET-42", "ct-reset-1");
  await host.waitForTurns(1);

  const reset = await fetch(host.url(BOT + "/conversation/reset"), {
    method: "POST",
    headers,
    body: JSON.stringify({ archive: false }),
  });
  assert.equal(reset.status, 200);

  await send("现在总结一下", "ct-reset-2");
  await host.waitForTurns(1);
  const second = [...requests]
    .reverse()
    .find((request) => request.messages.some((message) => message.content === "现在总结一下"));
  assert.ok(second, "reset 后应发出新一轮模型请求");
  assert.equal(
    JSON.stringify(second!.messages).includes("RESET-SECRET-42"),
    false,
    "重置后的事件日志投影不能复活旧历史",
  );
  const eventsFile = await readFile(
    path.join(host.dataDir, "context", "main", "events.jsonl"),
    "utf8",
  );
  assert.equal(eventsFile.includes("RESET-SECRET-42"), false);
});
