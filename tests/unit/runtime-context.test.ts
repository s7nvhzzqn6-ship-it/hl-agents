import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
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
  // 同一回合内不折叠旧工具结果，避免每一步都改写历史前缀导致缓存失效
  const firstTurnTools = runtime.getMessages().filter((message) => message.role === "tool");
  assert.equal(firstTurnTools.length, 10);
  assert.equal(
    firstTurnTools.every((message) => message.content === bigContent),
    true,
    "同一回合内历史工具回显应保持原文",
  );

  // 下一回合开始时才折叠旧回显：前 2 条折叠，最近 8 条保持原文
  for await (const _event of runtime.run("next", new AbortController().signal)) {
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

  // 新回合模型请求里旧回显已经被折叠，而最近 8 条仍是原文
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
    keepRecentToolResults: 8,
    staleToolResultChars: 700,
    staleToolResultTotalChars: 10_000,
    staleToolArgTotalChars: 8_000,
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) {
    // consume
  }
  // 下一回合开始时才执行一次历史折叠
  for await (const _event of runtime.run("next", new AbortController().signal)) {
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

test("runtime: 上一轮与当前轮工具细节优先保留，更早历史才大幅折叠", async () => {
  type TurnScript = { prefix: string; calls: number };
  const scripts = new Map<string, TurnScript>([
    ["turn-old", { prefix: "OLD", calls: 30 }],
    ["turn-prev", { prefix: "PREV", calls: 6 }],
    ["turn-now", { prefix: "NOW", calls: 12 }],
  ]);
  class MultiTurnProvider implements Provider {
    readonly id = "multi-turn";
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      const messages = request.messages;
      let lastUser = -1;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === "user") {
          lastUser = index;
          break;
        }
      }
      const input = messages[lastUser]?.content ?? "";
      const script = scripts.get(input);
      if (!script) {
        yield { type: "text", delta: "unknown" };
        yield { type: "done", stopReason: "end" };
        return;
      }
      const made = messages
        .slice(lastUser + 1)
        .filter((message) => message.role === "assistant" && message.toolCalls?.length).length;
      if (made < script.calls) {
        yield {
          type: "tool_call",
          call: {
            id: `${script.prefix}-${made + 1}`,
            name: "big_output",
            arguments: JSON.stringify({ turn: script.prefix, index: made + 1, pad: "p".repeat(900) }),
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
  tools.register({
    name: "big_output",
    description: "returns a large output",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run(input: unknown) {
      const data = input as { turn: string; index: number };
      return { ok: true, content: `${data.turn}-${data.index}-` + "v".repeat(1600) + `-${data.turn}END` };
    },
  });
  const runtime = new AgentRuntime({
    provider: new MultiTurnProvider(),
    model: "m",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 60,
    maxToolCalls: 60,
    maxContextChars: 1_000_000,
    keepRecentToolResults: 8,
    staleToolResultChars: 1_000,
    staleToolResultTotalChars: 12_000,
    staleToolArgChars: 1_000,
    staleToolArgTotalChars: 12_000,
  });
  const signal = new AbortController().signal;
  for (const turn of ["turn-old", "turn-prev", "turn-now"]) {
    for await (const _event of runtime.run(turn, signal)) {
      // consume
    }
  }
  const messages = runtime.getMessages();
  const toolMessages = messages.filter((message) => message.role === "tool");
  const byId = new Map(toolMessages.map((message) => [message.toolCallId, message.content]));
  // 最近窗口原文
  for (let index = 5; index <= 12; index += 1) {
    assert.match(byId.get(`NOW-${index}`) ?? "", /^NOW-\d+-v{1600}-NOWEND$/);
  }
  // 上一轮工具回显仍在保留窗口内，细节完整保留
  const prevContent = byId.get("PREV-1") ?? "";
  assert.ok(prevContent.length > 400, `上一轮工具回显应保留细节，实际 ${prevContent.length}`);
  assert.match(prevContent, /PREV-1-v+-PREVEND$/);
  // 更早历史在回合边界按总预算折叠，明显短于保留窗口内的原文
  const oldContent = byId.get("OLD-1") ?? "";
  assert.ok(
    oldContent.length < prevContent.length / 2,
    `更早历史应被明显折叠，实际 ${oldContent.length} vs ${prevContent.length}`,
  );
  assert.match(oldContent, /较早工具回显已折叠/);
});

test("runtime: 超长工具输出保留头尾并落盘完整文本，旧实现直接丢内容", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-tool-output-"));
  const content = Array.from({ length: 4000 }, (_, index) => `line-${index}-${"z".repeat(20)}`).join("\n");
  class OneCallProvider implements Provider {
    readonly id = "one-call";
    private calls = 0;
    async *complete(): AsyncIterable<ProviderEvent> {
      this.calls += 1;
      if (this.calls === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-big", name: "big_output", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "done" };
      yield { type: "done", stopReason: "end" };
    }
  }
  const tools = new ToolRegistry();
  tools.register({
    name: "big_output",
    description: "returns large output",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content };
    },
  });
  try {
    const runtime = new AgentRuntime({
      provider: new OneCallProvider(),
      model: "m",
      tools,
      systemPrompt: "test",
      workspace,
      maxSteps: 4,
      maxToolCalls: 4,
    });
    for await (const _event of runtime.run("go", new AbortController().signal)) {
      // consume
    }
    const toolMessage = runtime.getMessages().find((message) => message.role === "tool");
    const shown = toolMessage?.content ?? "";
    assert.match(shown, /\[output truncated/);
    assert.match(shown, /\.hl\/tool-output\/call-big\.txt/);
    assert.match(shown, /line-0-z+/);
    assert.match(shown, /line-3999-z+/);
    assert.ok(shown.length < content.length, "发给模型的回显应小于完整输出");
    const saved = await readFile(path.join(workspace, ".hl", "tool-output", "call-big.txt"), "utf8");
    assert.equal(saved, content, "完整输出应落盘可再读取");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runtime: 动态上下文只追加在请求尾部，跨回合历史前缀保持字节一致", async () => {
  class CaptureProvider implements Provider {
    readonly id = "capture";
    readonly requests: CompletionRequest[] = [];
    private calls = 0;
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(JSON.parse(JSON.stringify(request)) as CompletionRequest);
      this.calls += 1;
      if (this.calls === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-1", name: "echo", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "ok-" + this.calls };
      yield { type: "done", stopReason: "end" };
    }
  }
  const tools = new ToolRegistry();
  tools.register({
    name: "echo",
    description: "echo",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "tool-output" };
    },
  });
  const provider = new CaptureProvider();
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 5,
  });
  runtime.setDynamicContext("DYNAMIC-TURN-1");
  for await (const _event of runtime.run("第一问", new AbortController().signal)) {
    // consume
  }
  // 同一回合内，第二步请求的前缀与第一步请求的真实消息一致（未被注入内容污染）
  const firstRequest = provider.requests[0]!;
  const secondRequest = provider.requests[1]!;
  assert.equal(firstRequest.messages.at(-1)?.content.startsWith("以下是系统注入的上下文"), true);
  assert.deepEqual(
    secondRequest.messages.slice(0, 2),
    firstRequest.messages.slice(0, 2),
    "system + user 前缀应在工具步骤间保持一致",
  );
  assert.equal(
    secondRequest.messages.some((message) => message.content.startsWith("以下是系统注入的上下文")),
    true,
  );
  // 持久化历史里没有动态上下文
  const savedHistory = runtime.snapshotMessages().map((message) => ({
    role: message.role,
    content: message.content,
  }));
  assert.equal(
    savedHistory.some((message) => message.content.includes("DYNAMIC-TURN-1")),
    false,
  );

  runtime.setDynamicContext("DYNAMIC-TURN-2");
  for await (const _event of runtime.run("第二问", new AbortController().signal)) {
    // consume
  }
  const thirdRequest = provider.requests[2]!;
  // 上一回合已发送过（并持久化）的全部消息，在下一回合请求里逐字节一致
  assert.deepEqual(
    thirdRequest.messages.slice(0, savedHistory.length).map((message) => ({
      role: message.role,
      content: message.content,
    })),
    savedHistory,
  );
  const trailing = thirdRequest.messages.at(-1)!;
  assert.equal(trailing.role, "user");
  assert.match(trailing.content, /以下是系统注入的上下文/);
  assert.match(trailing.content, /DYNAMIC-TURN-2/);
  assert.doesNotMatch(trailing.content, /DYNAMIC-TURN-1/);
  assert.equal(thirdRequest.messages.at(-2)?.content, "第二问");
});

test("runtime: 自适应思考强度按轮选择并整轮保持不变", async () => {
  class AdaptiveProvider implements Provider {
    readonly id = "adaptive";
    readonly requests: CompletionRequest[] = [];
    private calls = 0;
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(request);
      this.calls += 1;
      if (this.calls === 1) {
        yield { type: "tool_call", call: { id: "ok-1", name: "ok_tool", arguments: "{}" } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      if (this.calls === 2) {
        yield { type: "tool_call", call: { id: "fail-1", name: "fail_tool", arguments: "{}" } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "done" };
      yield { type: "done", stopReason: "end" };
    }
  }
  const provider = new AdaptiveProvider();
  const tools = new ToolRegistry();
  tools.register({
    name: "ok_tool",
    description: "ok",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "ok" };
    },
  });
  tools.register({
    name: "fail_tool",
    description: "fail",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return {
        ok: false,
        content: "boom",
        error: { code: "TEST_ERROR", message: "boom", retryable: false },
      };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 6,
    maxToolCalls: 6,
    adaptiveReasoning: true,
  });
  // 复杂任务整轮 high：即使中间工具报错也不切到 low，避免打掉前缀缓存
  for await (const _event of runtime.run("排查一下这个 bug 的根因", new AbortController().signal)) {
    // consume
  }
  assert.equal(provider.requests.length, 3);
  assert.equal(provider.requests[0]?.reasoningEffort, "high", "复杂任务首步用高强度");
  assert.equal(provider.requests[1]?.reasoningEffort, "high", "整轮保持同一强度");
  assert.equal(provider.requests[2]?.reasoningEffort, "high", "工具报错后也不切换强度");

  // “继续”沿用上一轮强度；普通短消息整轮 low
  for await (const _event of runtime.run("继续", new AbortController().signal)) {
    // consume
  }
  assert.equal(provider.requests[3]?.reasoningEffort, "high", "继续沿用上一轮强度");
  for await (const _event of runtime.run("你好", new AbortController().signal)) {
    // consume
  }
  assert.equal(provider.requests[4]?.reasoningEffort, "low", "普通短消息用低强度");
});
