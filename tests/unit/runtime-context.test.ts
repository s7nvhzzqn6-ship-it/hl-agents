import { test } from "vitest";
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
        call: {
          id: `call-${this.calls}`,
          name: "big_output",
          arguments: JSON.stringify({ i: this.calls }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "done" };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 工具原文由宿主投影/归档管理，runtime 不再不可恢复地折叠旧回显", async () => {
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
  assert.equal(toolMessages.every((message) => message.content === bigContent), true);

  // 新回合模型请求仍然保留原始工具结果，折叠由宿主的上下文投影负责
  const finalRequestTools = (provider.requests.at(-1)?.messages ?? []).filter(
    (message) => message.role === "tool",
  );
  assert.equal(finalRequestTools[0]?.content, bigContent);
  assert.equal(finalRequestTools.at(-1)?.content, bigContent);
});

test("runtime: 大量历史工具回显保持原文，不再由 runtime 按条数改写历史", async () => {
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
            arguments: JSON.stringify({ pad: "y".repeat(2000), i: this.calls }),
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
  assert.equal(
    toolMessages.every((message) => message.content === bigContent),
    true,
    "runtime 不再把旧工具回显不可恢复地压成摘要",
  );
});

test("runtime: 多轮工具回显全部保留原文，供宿主归档/投影按需折叠", async () => {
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
        const message = messages[index];
        if (
          message?.role === "user" &&
          !message.content.startsWith("以下是系统注入的上下文")
        ) {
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
  for (let index = 1; index <= 12; index += 1) {
    assert.match(byId.get(`NOW-${index}`) ?? "", /^NOW-\d+-v{1600}-NOWEND$/);
  }
  assert.match(byId.get("PREV-1") ?? "", /^PREV-1-v{1600}-PREVEND$/);
  assert.match(byId.get("OLD-1") ?? "", /^OLD-1-v{1600}-OLDEND$/);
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
