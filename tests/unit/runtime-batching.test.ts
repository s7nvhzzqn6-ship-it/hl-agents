import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type RunEvent, type Tool } from "@hl/agent-core";

class BatchProvider implements Provider {
  readonly id = "batch";
  readonly requests: CompletionRequest[] = [];

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      for (const name of ["a", "b", "c"]) {
        yield {
          type: "tool_call",
          call: { id: "call_" + name, name, arguments: "{}" },
        };
      }
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "done" };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 同一回复里的多个独立 tool_calls 在同一个 AI 请求轮内全部执行", async () => {
  const provider = new BatchProvider();
  const tools = new ToolRegistry();
  const ran: string[] = [];
  for (const name of ["a", "b", "c"]) {
    const tool: Tool = {
      name,
      description: name,
      inputSchema: { type: "object" },
      risk: "read",
      idempotent: true,
      async run() {
        ran.push(name);
        return { ok: true, content: name + " ok" };
      },
    };
    tools.register(tool);
  }
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 20,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("批量做事", new AbortController().signal)) {
    events.push(event);
  }
  assert.deepEqual(ran.sort(), ["a", "b", "c"]);
  assert.equal(provider.requests.length, 2, "三个调用应在同一轮请求里提交并汇总，再只发一次后续请求");
  const initialHint = provider.requests[0]!.messages.at(-1);
  assert.equal(initialHint?.role, "user");
  assert.match(initialHint?.content ?? "", /先思考再并行取信息/);
  assert.match(initialHint?.content ?? "", /多个 tool_calls/);
  assert.equal(events.filter((event) => event.type === "step").length, 2);
  assert.equal(events.filter((event) => event.type === "tool_call").length, 3);
  assert.equal(events.filter((event) => event.type === "tool_result").length, 3);
  const followUp = provider.requests[1]!.messages;
  const assistant = followUp.find((message) => message.toolCalls?.length === 3);
  assert.ok(assistant, "后续请求的历史应包含同一批的 3 个 tool_calls");
  assert.equal(
    followUp.filter((message) => message.role === "tool").length,
    3,
    "三个工具结果应一次性回填到同一个后续请求",
  );
});
