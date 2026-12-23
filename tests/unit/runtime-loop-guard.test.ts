import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type RunEvent, type Tool } from "@hl/agent-core";

class RepeatExploreProvider implements Provider {
  readonly id = "repeat-explore";
  readonly requests: CompletionRequest[] = [];
  private step = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    this.step += 1;
    // 每步并行发两个只读查看调用，模拟模型陷入反复翻文档的循环
    yield {
      type: "tool_call",
      call: {
        id: `ls-${this.step}-a`,
        name: "bash",
        arguments: JSON.stringify({ command: "ls -la docs" }),
      },
    };
    yield {
      type: "tool_call",
      call: {
        id: `ls-${this.step}-b`,
        name: "bash",
        arguments: JSON.stringify({ command: "sed -n '1,80p' docs/guide.md" }),
      },
    };
    yield { type: "done", stopReason: "tool_use" };
  }
}

test("runtime: 连续只读查资料循环会被提醒并中止，不再拖到工具预算耗尽", async () => {
  const provider = new RepeatExploreProvider();
  const tools = new ToolRegistry();
  let executed = 0;
  const bash: Tool = {
    name: "bash",
    description: "fake bash",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    risk: "destructive",
    idempotent: false,
    parallelSafe: true,
    async run() {
      executed += 1;
      return { ok: true, content: "file content" };
    },
  };
  tools.register(bash);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 100,
    maxToolCalls: 200,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("do the task", new AbortController().signal)) {
    events.push(event);
  }
  const error = events.find((event) => event.type === "error");
  assert.ok(error && error.type === "error");
  assert.equal(error.code, "NO_PROGRESS");
  assert.ok(executed <= 24, `只读调用执行数应被封顶，实际 ${executed}`);
  assert.ok(provider.requests.length <= 15, `模型请求数应被限制，实际 ${provider.requests.length}`);
  const warned = provider.requests.some((request) =>
    JSON.stringify(request.messages).includes("停滞警告"),
  );
  assert.equal(warned, true, "达到阈值后应在请求里注入停滞警告");
});
