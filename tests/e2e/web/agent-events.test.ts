import { test } from "vitest";
import assert from "node:assert/strict";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { createTestHost } from "../../fixtures/test-host.ts";
import { collectUntilTurnEnd } from "../../fixtures/web-harness.ts";

test("web: 回合运行中实时广播 context.usage 事件", async (testContext) => {
  const provider = new FakeProvider([
    [
      {
        type: "tool_call",
        call: {
          id: "call-read-1",
          name: "read",
          arguments: JSON.stringify({ path: "not-exist.txt" }),
        },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    [{ type: "text", delta: "读取结束" }, { type: "done", stopReason: "end" }],
  ]);
  const host = await createTestHost({ provider, testContext });
  const turnResponse = await host.request("/api/bots/main/turns", {
    method: "POST",
    body: JSON.stringify({ input: "看一下 not-exist.txt", clientTurnId: "ct-context-usage" }),
  });
  assert.equal(turnResponse.status, 202);
  const events = await collectUntilTurnEnd(
    host.baseUrl + "/api/bots/main/events?after=0",
    host.cookie,
  );
  const usageEvents = events.filter(
    (event): event is Extract<(typeof events)[number], { type: "context.usage" }> =>
      event.type === "context.usage",
  );
  assert.ok(usageEvents.length >= 2, `expected live context.usage broadcasts, got ${usageEvents.length}`);
  assert.ok(usageEvents.every((event) => event.seq > 0));
  assert.ok(usageEvents.every((event) => typeof event.contextUsage.used === "number"));
  assert.ok(usageEvents.some((event) => (event.contextUsage.used ?? 0) > 0));
  assert.ok(events.some((event) => event.type === "turn.end"));
});
