import { test } from "vitest";
import assert from "node:assert/strict";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { createTestHost } from "../../fixtures/test-host.ts";

test("web: 多轮工具调用只保留最后一轮回复，过程旁白不拼进最终结果", async (testContext) => {
  const provider = new FakeProvider([
    [
      { type: "text", delta: "第一轮过程旁白：我先核对设备状态。" },
      {
        type: "tool_call",
        call: {
          id: "call-read-check",
          name: "read",
          arguments: JSON.stringify({ path: "missing.txt" }),
        },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    [
      { type: "text", delta: "## 最终结果\n\n任务全部通过。" },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const host = await createTestHost({ provider, testContext });
  const sent = await host.request("/api/bots/main/turns", {
    method: "POST",
    body: JSON.stringify({ input: "执行检查", clientTurnId: "ct-content-reset" }),
  });
  assert.equal(sent.status, 202);
  let content = "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const snapshot = (await (await host.request("/api/bots/main/conversation")).json()) as {
      turns: Array<{ status: string; assistant?: { content?: string } }>;
    };
    const turn = snapshot.turns.find((item) => item.status === "done");
    if (turn) {
      content = turn.assistant?.content ?? "";
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.equal(content, "## 最终结果\n\n任务全部通过。");
});
