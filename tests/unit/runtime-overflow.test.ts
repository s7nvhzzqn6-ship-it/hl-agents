import { test } from "vitest";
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

test("runtime: CONTEXT_OVERFLOW 不再由 runtime 私自收缩历史，直接交给宿主投影/安全阀处理", async () => {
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
  const runtime = runtimeWith(oldMessages, provider);
  const errorEvents: Array<{ code?: string; message: string }> = [];
  for await (const event of runtime.run("最新问题", new AbortController().signal)) {
    if (event.type === "error") errorEvents.push({ code: event.code, message: event.message });
  }
  assert.equal(errorEvents.at(-1)?.code, "CONTEXT_OVERFLOW");
  assert.equal(provider.requests.length, 1, "runtime 不能私自收缩历史后重试");
  // 原始历史完整保留，由宿主下一步按事件日志投影/硬安全阀处理
  const snapshot = runtime.snapshotMessages();
  assert.equal(snapshot.some((message) => message.content === "x".repeat(2_000)), true);
  assert.equal(snapshot.some((message) => message.content === "y".repeat(2_000)), true);
});

test("runtime: 持续 CONTEXT_OVERFLOW 不循环重试，返回明确错误", async () => {
  const provider = new OverflowProvider(100);
  const runtime = runtimeWith([], provider);
  const errorEvents: Array<{ code?: string; message: string }> = [];
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    if (event.type === "error") errorEvents.push({ code: event.code, message: event.message });
  }
  assert.equal(errorEvents.at(-1)?.code, "CONTEXT_OVERFLOW");
  assert.match(errorEvents.at(-1)?.message ?? "", /上下文超出模型窗口/);
  assert.equal(provider.requests.length, 1);
});
