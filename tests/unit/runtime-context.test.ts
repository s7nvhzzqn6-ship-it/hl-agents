import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";

class ManyToolCallsProvider implements Provider {
  readonly id = "many-tools";
  readonly requests: CompletionRequest[] = [];
  private calls = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    this.calls += 1;
    if (this.calls <= 10) {
      yield {
        type: "tool_call",
        call: { id: `call-${this.calls}`, name: "big_output", arguments: "{}" },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "done" };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 超过窗口的旧工具回显折叠为摘要，最近窗口保持原文", async () => {
  const provider = new ManyToolCallsProvider();
  const tools = new ToolRegistry();
  const bigContent = "HEAD-" + "x".repeat(4000) + "-TAIL";
  tools.register({
    name: "big_output",
    description: "returns a large output",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: bigContent };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 20,
    maxToolCalls: 20,
    keepRecentToolResults: 8,
    staleToolResultChars: 700,
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) {
    // consume
  }

  const toolMessages = runtime
    .getMessages()
    .filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 10);
  assert.equal(toolMessages[0]?.toolCallId, "call-1");
  assert.match(toolMessages[0]?.content ?? "", /较早工具回显已折叠/);
  assert.match(toolMessages[1]?.content ?? "", /较早工具回显已折叠/);
  for (let index = 2; index < 10; index += 1) {
    assert.equal(toolMessages[index]?.content, bigContent, `最近工具结果 ${index} 必须保持原文`);
  }

  // 最后一次模型请求里旧回显已经被折叠，而最近 8 条仍是原文
  const finalRequestTools = (provider.requests.at(-1)?.messages ?? []).filter(
    (message) => message.role === "tool",
  );
  assert.match(finalRequestTools[0]?.content ?? "", /较早工具回显已折叠/);
  assert.equal(finalRequestTools.at(-1)?.content, bigContent);
});

test("runtime: 大量历史工具回显与参数受总预算约束，不会按条数线性膨胀", async () => {
  const totalCalls = 30;
  class LongHistoryProvider implements Provider {
    readonly id = "long-history";
    private calls = 0;

    async *complete(): AsyncIterable<ProviderEvent> {
      this.calls += 1;
      if (this.calls <= totalCalls) {
        yield {
          type: "tool_call",
          call: {
            id: `call-${this.calls}`,
            name: "big_output",
            arguments: JSON.stringify({ pad: "y".repeat(2000) }),
          },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "done" };
      yield { type: "done", stopReason: "end" };
    }
  }
  const tools = new ToolRegistry();
  const bigContent = "HEAD-" + "x".repeat(1500) + "-TAIL";
  tools.register({
    name: "big_output",
    description: "returns a large output",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: bigContent };
    },
  });
  const runtime = new AgentRuntime({
    provider: new LongHistoryProvider(),
    model: "m",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 40,
    maxToolCalls: 40,
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) {
    // consume
  }

  const messages = runtime.getMessages();
  const toolMessages = messages.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, totalCalls);
  const staleTools = toolMessages.slice(0, totalCalls - 8);
  const staleToolChars = staleTools.reduce((sum, message) => sum + message.content.length, 0);
  assert.ok(staleToolChars < 11_000, `旧工具回显总字符应受预算约束，实际 ${staleToolChars}`);
  for (const message of staleTools) assert.match(message.content, /较早工具回显已折叠/);
  for (const message of toolMessages.slice(-8)) assert.equal(message.content, bigContent);

  const staleArgs = messages
    .flatMap((message) => message.toolCalls ?? [])
    .slice(0, totalCalls - 8)
    .reduce((sum, call) => sum + call.arguments.length, 0);
  assert.ok(staleArgs < 9_000, `旧参数总字符应受预算约束，实际 ${staleArgs}`);
});
