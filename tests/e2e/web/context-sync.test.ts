import { test } from "vitest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { createTestHost } from "../../fixtures/test-host.ts";
import { BOT } from "../../fixtures/web-harness.ts";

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
