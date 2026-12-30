import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type RunEvent, type Tool } from "@hl/agent-core";

class RecordingProvider implements Provider {
  readonly id = "record";
  readonly requests: CompletionRequest[] = [];
  private readonly responder: (request: CompletionRequest, index: number) => ProviderEvent[];

  constructor(responder: (request: CompletionRequest, index: number) => ProviderEvent[]) {
    this.responder = responder;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const index = this.requests.length;
    this.requests.push(request);
    for (const event of this.responder(request, index)) yield event;
  }
}

function readTool(onRun: () => void): Tool {
  return {
    name: "read",
    description: "Read a workspace file",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    risk: "read",
    idempotent: true,
    async run() {
      onRun();
      return { ok: true, content: "file content" };
    },
  };
}

test("runtime direct: 只发一条 system+user，无工具、无历史、无旧摘要/动态上下文", async () => {
  const provider = new RecordingProvider(() => [
    { type: "text", delta: "三次握手用于建立可靠连接。" },
    { type: "done", stopReason: "end" },
  ]);
  const tools = new ToolRegistry();
  let executed = 0;
  tools.register(readTool(() => { executed += 1; }));
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "base-system",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 8,
  });
  runtime.setContextSummary("OLD-SUMMARY-SHOULD-NOT-APPEAR");
  runtime.setDynamicContext("STALE-DYNAMIC-CONTEXT");
  runtime.restoreMessages([
    { role: "user", content: "很久以前的对话" },
    { role: "assistant", content: "旧回答" },
  ]);

  const events: RunEvent[] = [];
  for await (const event of runtime.run("什么是 TCP 三次握手？", new AbortController().signal, undefined, {
    mode: "direct",
  })) {
    events.push(event);
  }
  assert.equal(provider.requests.length, 1);
  const request = provider.requests[0]!;
  assert.equal(request.tools.length, 0);
  assert.equal(request.messages.length, 2);
  assert.equal(request.messages[0]?.role, "system");
  assert.equal(request.messages[1]?.role, "user");
  const payload = JSON.stringify(request.messages);
  assert.equal(payload.includes("OLD-SUMMARY-SHOULD-NOT-APPEAR"), false);
  assert.equal(payload.includes("STALE-DYNAMIC-CONTEXT"), false);
  assert.equal(payload.includes("很久以前的对话"), false);
  assert.equal(executed, 0);
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.match(
    events.filter((event) => event.type === "text").map((event) => (event as { delta: string }).delta).join(""),
    /三次握手/,
  );
});

test("runtime direct: 模型声明需要当前信息时自动退回任务通道并使用工具", async () => {
  const provider = new RecordingProvider((request, index) => {
    if (index === 0) {
      return [
        { type: "text", delta: "NEEDS_CURRENT_INFO: 需要读取当前配置" },
        { type: "done", stopReason: "end" },
      ];
    }
    const hasToolResult = request.messages.some((message) => message.role === "tool");
    if (!hasToolResult) {
      return [
        {
          type: "tool_call",
          call: { id: "c1", name: "read", arguments: JSON.stringify({ path: "config.txt" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ];
    }
    return [
      { type: "text", delta: "当前配置已读取。" },
      { type: "done", stopReason: "end" },
    ];
  });
  const tools = new ToolRegistry();
  let executed = 0;
  tools.register(readTool(() => { executed += 1; }));
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "base-system",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 8,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("当前配置是什么", new AbortController().signal, undefined, {
    mode: "direct",
  })) {
    events.push(event);
  }
  assert.equal(provider.requests.length, 3);
  assert.equal(provider.requests[0]!.tools.length, 0);
  assert.ok(provider.requests[1]!.tools.some((tool) => tool.name === "read"));
  assert.equal(executed, 1);
  assert.equal(events.some((event) => event.type === "tool_result"), true);
  assert.match(
    events.filter((event) => event.type === "text").map((event) => (event as { delta: string }).delta).join(""),
    /当前配置已读取/,
  );
});

test("runtime tool ingress: 先归档完整输出，再由宿主策略替换为预览并附对象引用", async () => {
  const big = "HEAD-" + "x".repeat(20_000) + "-TAIL";
  const provider = new RecordingProvider((request, index) => {
    if (index === 0) {
      return [
        {
          type: "tool_call",
          call: { id: "c-big", name: "big", arguments: "{}" },
        },
        { type: "done", stopReason: "tool_use" },
      ];
    }
    const hasResult = request.messages.some((message) => message.role === "tool");
    return [
      { type: "text", delta: hasResult ? "ok" : "missing" },
      { type: "done", stopReason: "end" },
    ];
  });
  const tools = new ToolRegistry();
  tools.register({
    name: "big",
    description: "big output",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: big };
    },
  });
  let archivedContent = "";
  let planned = 0;
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 4,
    maxToolCalls: 4,
    archiveToolOutput: (event) => {
      archivedContent = event.content;
      return "obj:abc123";
    },
    planToolOutput: (event) => {
      planned += 1;
      return {
        offload: true,
        preview: "PREVIEW:" + event.content.slice(0, 40),
        reason: "test",
      };
    },
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) {
    // consume
  }
  assert.equal(archivedContent, big, "归档必须在预览/截断之前拿到完整内容");
  assert.equal(planned, 1);
  const toolMessage = runtime.getMessages().find((message) => message.role === "tool");
  assert.ok(toolMessage);
  assert.match(String(toolMessage!.content), /^PREVIEW:HEAD-/);
  assert.match(String(toolMessage!.content), /\[完整输出引用\] obj:abc123/);
  assert.ok(String(toolMessage!.content).length < 1_000);
});

test("runtime tool ingress: 归档失败时卸载策略不会丢掉完整输出", async () => {
  const content = "HEAD-" + "y".repeat(20_000) + "-TAIL";
  let calls = 0;
  const provider = new RecordingProvider((request, index) => {
    if (index === 0) {
      return [
        { type: "tool_call", call: { id: "c-keep", name: "big", arguments: "{}" } },
        { type: "done", stopReason: "tool_use" },
      ];
    }
    calls += 1;
    return [{ type: "text", delta: "ok" }, { type: "done", stopReason: "end" }];
  });
  const tools = new ToolRegistry();
  tools.register({
    name: "big",
    description: "big output",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 4,
    maxToolCalls: 4,
    archiveToolOutput: () => {
      throw new Error("disk full");
    },
    planToolOutput: () => ({ offload: true, preview: "SHOULD-NOT-REPLACE", reason: "test" }),
  });
  for await (const _event of runtime.run("go", new AbortController().signal)) {
    // consume
  }
  assert.equal(calls, 1);
  const toolMessage = runtime.getMessages().find((message) => message.role === "tool");
  assert.ok(toolMessage);
  assert.match(String(toolMessage!.content), /^HEAD-y{100}/);
  assert.equal(String(toolMessage!.content).includes("SHOULD-NOT-REPLACE"), false);
  assert.equal(String(toolMessage!.content).includes("-TAIL"), true);
  assert.equal(requestHasToolResult(provider.requests[1]!), true);
});

function requestHasToolResult(request: { messages: Array<{ role: string }> }): boolean {
  return request.messages.some((message) => message.role === "tool");
}

test("runtime duplicate fuse: 相同只读调用与相同结果达到阈值后熔断并不再执行", async () => {
  const provider = new RecordingProvider((request, index) => {
    if (index >= 8) {
      return [
        { type: "text", delta: "done" },
        { type: "done", stopReason: "end" },
      ];
    }
    return [
      {
        type: "tool_call",
        call: { id: `call-${index}`, name: "read", arguments: JSON.stringify({ path: "a.txt" }) },
      },
      { type: "done", stopReason: "tool_use" },
    ];
  });
  const tools = new ToolRegistry();
  let executed = 0;
  tools.register(readTool(() => { executed += 1; }));
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "sys",
    workspace: os.tmpdir(),
    maxSteps: 20,
    maxToolCalls: 20,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("read it", new AbortController().signal)) {
    events.push(event);
  }
  assert.equal(executed, 2, "相同调用最多执行两次，之后直接熔断");
  const duplicateResults = events.filter(
    (event) =>
      event.type === "tool_result" && event.result.error?.code === "DUPLICATE_CALL",
  );
  assert.ok(duplicateResults.length > 0);
  const error = events.find((event) => event.type === "error");
  assert.equal(error?.type === "error" ? error.code : undefined, "NO_PROGRESS");
});
