import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Message, Provider, ProviderEvent } from "@hl/ai";
import { ProviderError } from "@hl/ai";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";

class OverflowProvider implements Provider {
  readonly id = "overflow";
  readonly requests: CompletionRequest[] = [];
  private readonly failures: number;
  readonly events: Array<Record<string, unknown>> = [];

  constructor(failures: number) {
    this.failures = failures;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    if (this.requests.length <= this.failures) {
      throw new ProviderError("maximum context length exceeded", 400, false, "CONTEXT_OVERFLOW");
    }
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

function runtimeWith(messages: Message[], provider: Provider, logger?: (e: Record<string, unknown>) => void) {
  const tools = new ToolRegistry();
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 5,
    logger,
  });
  runtime.restoreMessages(messages);
  return runtime;
}

test("runtime: 摘要和动态上下文追加在请求末尾，不改写历史 user 消息，system 前缀稳定", async () => {
  const provider = new OverflowProvider(0);
  const runtime = runtimeWith(
    [
      { role: "user", content: "旧问题" },
      { role: "assistant", content: "旧回答" },
    ],
    provider,
  );
  runtime.setContextSummary("SUMMARY-MARKER");
  runtime.setDynamicContext("DYNAMIC-MARKER");
  for await (const _event of runtime.run("新问题", new AbortController().signal)) {
    // consume
  }
  const request = provider.requests[0]!;
  const system = request.messages[0];
  const currentUser = request.messages.at(-2);
  const injected = request.messages.at(-1);
  assert.equal(system?.role, "system");
  assert.equal(system?.content, "sys");
  assert.doesNotMatch(system?.content ?? "", /SUMMARY-MARKER|DYNAMIC-MARKER/);
  assert.equal(currentUser?.role, "user");
  assert.equal(currentUser?.content, "新问题");
  assert.equal(injected?.role, "user");
  assert.match(injected?.content ?? "", /以下是系统注入的上下文/);
  assert.match(injected?.content ?? "", /SUMMARY-MARKER/);
  assert.match(injected?.content ?? "", /DYNAMIC-MARKER/);
  // 注入内容只存在于请求副本，不进入持久历史
  assert.doesNotMatch(JSON.stringify(runtime.snapshotMessages()), /SUMMARY-MARKER|DYNAMIC-MARKER/);
});

test("runtime: CONTEXT_OVERFLOW 先丢图、再按比例收缩历史，最终成功", async () => {
  const oldMessages: Message[] = [
    {
      role: "user",
      content: "带图消息",
      images: [{ url: "data:image/png;base64,AAAA", detail: "auto" }],
    },
    { role: "assistant", content: "x".repeat(2_000) },
    { role: "user", content: "第二问" },
    { role: "assistant", content: "y".repeat(2_000) },
  ];
  const provider = new OverflowProvider(2);
  const events: Array<Record<string, unknown>> = [];
  const runtime = runtimeWith(oldMessages, provider, (event) => events.push(event));
  for await (const _event of runtime.run("最新问题", new AbortController().signal)) {
    // consume
  }
  const recovery = events.filter((event) => event.event === "provider.context_overflow.recover");
  assert.deepEqual(
    recovery.map((event) => event.action),
    ["drop_images", "shrink"],
  );
  assert.equal(provider.requests.length, 3);
  // 第三次请求已经收缩历史并成功
  const finalMessages = provider.requests[2]!.messages;
  assert.ok(finalMessages.length < provider.requests[1]!.messages.length + 1);
});

test("runtime: 溢出时先执行宿主持久化压缩，再用压缩后的消息重试", async () => {
  const provider = new OverflowProvider(1);
  const events: Array<Record<string, unknown>> = [];
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools: new ToolRegistry(),
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 3,
    maxToolCalls: 5,
    logger: (event) => events.push(event),
    compactInTurn: async (messages) => {
      const currentUser = [...messages].reverse().find((message) => message.role === "user");
      return {
        summary: "COMPACTED-SUMMARY",
        tail: currentUser ? [{ role: "user", content: currentUser.content }] : [],
      };
    },
  });
  runtime.restoreMessages([
    { role: "user", content: "旧消息" },
    { role: "assistant", content: "旧回答" },
  ]);
  for await (const _event of runtime.run("新问题", new AbortController().signal)) {
    // consume
  }
  const recovery = events.filter((event) => event.event === "provider.context_overflow.recover");
  assert.equal(recovery[0]?.action, "compact");
  assert.equal(provider.requests.length, 2);
  assert.equal(provider.requests[1]!.messages[0]?.content, "sys");
  assert.match(provider.requests[1]!.messages.at(-1)?.content ?? "", /COMPACTED-SUMMARY/);
  assert.deepEqual(
    provider.requests[1]!.messages.filter((message) => message.role !== "system").map((message) => message.role),
    ["user", "user"],
  );
  assert.equal(provider.requests[1]!.messages.at(-2)?.content, "新问题");
});

test("runtime: 持续 CONTEXT_OVERFLOW 有上限并返回 CONTEXT_OVERFLOW 错误", async () => {
  const provider = new OverflowProvider(100);
  const events: Array<Record<string, unknown>> = [];
  const runtime = runtimeWith([], provider, (event) => events.push(event));
  const errorEvents: Array<{ code?: string; message: string }> = [];
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    if (event.type === "error") errorEvents.push({ code: event.code, message: event.message });
  }
  assert.equal(errorEvents.at(-1)?.code, "CONTEXT_OVERFLOW");
  assert.match(errorEvents.at(-1)?.message ?? "", /上下文超出模型窗口/);
  // 初始 1 次 + 丢图 1 次 + 4 级 shrink + 最小请求 1 次
  assert.ok(provider.requests.length <= 8, `重试次数应有上限，实际 ${provider.requests.length}`);
});
