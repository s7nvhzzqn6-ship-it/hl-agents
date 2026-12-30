import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent, UsageCall } from "@hl/ai";
import { ProviderError } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type Tool } from "@hl/agent-core";

class FailingProvider implements Provider {
  readonly id = "failing";
  async *complete(_request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    throw new ProviderError("model unavailable", 503, true);
  }
}

class FallbackProvider implements Provider {
  readonly id = "fallback";
  readonly requests: CompletionRequest[] = [];
  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    if (request) this.requests.push(request);
    yield { type: "text", delta: "from-fallback" };
    yield { type: "done", stopReason: "end" };
  }
}

class BlockedProvider implements Provider {
  readonly id = "blocked";
  calls = 0;
  async *complete(): AsyncIterable<ProviderEvent> {
    this.calls += 1;
    throw new ProviderError("blocked", 400, false, "CONTENT_BLOCKED", "敏感词");
  }
}

test("runtime: 主模型失败且未输出时自动切到备用模型", async () => {
  const fallback = new FallbackProvider();
  const runtime = new AgentRuntime({
    provider: new FailingProvider(),
    model: "primary",
    fallbackProvider: fallback,
    fallbackModel: "backup",
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  const texts: string[] = [];
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    if (event.type === "text") texts.push(event.delta);
  }
  assert.equal(fallback.requests.length, 1);
  assert.equal(fallback.requests[0]?.model, "backup");
  assert.ok(texts.includes("from-fallback"), "应输出备用模型的文本");
});

class UsageThenFailProvider implements Provider {
  readonly id = "usage-then-fail";
  async *complete(): AsyncIterable<ProviderEvent> {
    yield {
      type: "usage",
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 },
    };
    throw new ProviderError("unavailable", 503, true);
  }
}

class FallbackUsageProvider implements Provider {
  readonly id = "fallback-usage";
  async *complete(): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "from-fallback" };
    yield {
      type: "usage",
      usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 40 },
    };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 备用模型用量按实际模型条目名与调用时间分别记录", async () => {
  const observed: UsageCall[] = [];
  const runtime = new AgentRuntime({
    provider: new UsageThenFailProvider(),
    model: "primary-id",
    modelName: "primary",
    fallbackProvider: new FallbackUsageProvider(),
    fallbackModel: "backup-id",
    fallbackModelName: "backup",
    onUsage: (call) => observed.push(call),
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  let done: { usage?: unknown; usageCalls?: UsageCall[] } | undefined;
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    if (event.type === "done") done = event;
  }
  assert.ok(done);
  assert.deepEqual(observed.map((call) => call.model), ["primary", "backup"]);
  assert.ok(observed.every((call) => call.at > 0));
  assert.equal(observed[0]?.usage.cacheReadTokens, 80);
  assert.equal(observed[0]?.usage.promptCacheMissTokens, 20);
  assert.deepEqual(done.usage, {
    inputTokens: 150,
    outputTokens: 15,
    cacheReadTokens: 120,
    promptCacheMissTokens: 30,
  });
  assert.deepEqual(done.usageCalls?.map((call) => call.model), ["primary", "backup"]);
});

test("runtime: 外部子代理用量并入当前回合并带上调用时间", async () => {
  let runtimeRef: AgentRuntime | undefined;
  const tools = new ToolRegistry();
  tools.register({
    name: "delegate_fake",
    description: "delegate fake",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      runtimeRef?.recordExternalUsage({
        model: "computer",
        at: 1_234,
        usage: { inputTokens: 7, outputTokens: 2, cacheReadTokens: 5 },
      });
      return { ok: true, content: "delegated" };
    },
  });
  let calls = 0;
  const provider: Provider = {
    id: "tools",
    async *complete(): AsyncIterable<ProviderEvent> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-1", name: "delegate_fake", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "done", stopReason: "end" };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    model: "main-id",
    modelName: "main",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
  });
  runtimeRef = runtime;
  let done: { usage?: unknown; usageCalls?: UsageCall[] } | undefined;
  for await (const event of runtime.run("hi", new AbortController().signal)) {
    if (event.type === "done") done = event;
  }
  assert.ok(done);
  assert.deepEqual(done.usage, {
    inputTokens: 17,
    outputTokens: 5,
    cacheReadTokens: 5,
    promptCacheMissTokens: 12,
  });
  assert.deepEqual(
    done.usageCalls?.map((call) => ({ model: call.model, at: call.at })),
    [
      { model: "computer", at: 1_234 },
      { model: "main", at: done.usageCalls?.[1]?.at },
    ],
  );
  assert.ok((done.usageCalls?.[1]?.at ?? 0) > 0);
});

test("runtime: CONTENT_BLOCKED 透传错误码与命中词，且不重试", async () => {
  const provider = new BlockedProvider();
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  const events: Array<{ type: string; code?: string; blockedKeyword?: string }> = [];
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    events.push(event);
  }
  const error = events.find((event) => event.type === "error");
  assert.equal(error?.code, "CONTENT_BLOCKED");
  assert.equal(error?.blockedKeyword, "敏感词");
  assert.equal(provider.calls, 1, "不可重试的错误只应请求一次");
});

class ImageToolProvider implements Provider {
  readonly id = "image-tool";
  requests: CompletionRequest[] = [];
  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: "tool_call",
        call: { id: "call-image", name: "image_view", arguments: '{"path":"x.png"}' },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "text", delta: "看到了" };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 多工具调用时图片消息排在所有 tool 结果之后", async () => {
  class MultiToolProvider implements Provider {
    readonly id = "multi-tool";
    requests: CompletionRequest[] = [];
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(request);
      if (this.requests.length === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-image", name: "image_view", arguments: "{}" },
        };
        yield {
          type: "tool_call",
          call: { id: "call-bash", name: "bash", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "看到了" };
      yield { type: "done", stopReason: "end" };
    }
  }

  const provider = new MultiToolProvider();
  const tools = new ToolRegistry();
  tools.register({
    name: "image_view",
    description: "view image",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return {
        ok: true,
        content: "image loaded",
        images: [{ url: "data:image/png;base64,AAAA", detail: "auto" }],
      };
    },
  });
  tools.register({
    name: "bash",
    description: "run command",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "done" };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
  });
  for await (const _event of runtime.run("看张图并执行命令", new AbortController().signal)) {
    // consume
  }
  const messages = provider.requests[1]!.messages;
  const assistantIndex = messages.findIndex((message) => message.toolCalls?.length === 2);
  assert.ok(assistantIndex >= 0, "第一次回复应包含两条 tool_calls");
  assert.equal(messages[assistantIndex + 1]?.role, "tool");
  assert.equal(messages[assistantIndex + 1]?.toolCallId, "call-image");
  assert.equal(messages[assistantIndex + 2]?.role, "tool");
  assert.equal(messages[assistantIndex + 2]?.toolCallId, "call-bash");
  assert.equal(messages[assistantIndex + 3]?.role, "user", "图片消息必须在所有 tool 结果之后");
  assert.ok(messages[assistantIndex + 3]?.images?.length);
});

test("runtime: 工具返回的图片会作为 user 消息的图像部分发给模型", async () => {
  const provider = new ImageToolProvider();
  const tools = new ToolRegistry();
  const imageTool: Tool = {
    name: "image_view",
    description: "view image",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return {
        ok: true,
        content: "image loaded",
        images: [{ url: "data:image/png;base64,AAAA", detail: "auto" }],
      };
    },
  };
  tools.register(imageTool);
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
  });
  for await (const _event of runtime.run("看张图", new AbortController().signal)) {
    // consume
  }
  assert.equal(provider.requests.length, 2, "工具调用后应再请求一次模型");
  const last = provider.requests[1]!;
  const withImage = last.messages.filter(
    (message) => message.role === "user" && message.images?.length,
  );
  assert.equal(withImage.length, 1, "应注入一条带图片的 user 消息");
  assert.match(withImage[0]!.images![0]!.url, /^data:image\/png;base64,/);
  // 图片不应写进会话快照，避免 base64 污染历史
  assert.equal(
    runtime.snapshotMessages().some((message) => Boolean(message.images?.length)),
    false,
  );
});

test("runtime: 工具执行期间注入的后台消息排在本批 tool 结果之后", async () => {
  class TwoToolProvider implements Provider {
    readonly id = "two-tool";
    requests: CompletionRequest[] = [];
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(request);
      if (this.requests.length === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-first", name: "inject", arguments: "{}" },
        };
        yield {
          type: "tool_call",
          call: { id: "call-second", name: "plain", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "完成" };
      yield { type: "done", stopReason: "end" };
    }
  }

  const provider = new TwoToolProvider();
  const tools = new ToolRegistry();
  let runtime: AgentRuntime;
  tools.register({
    name: "inject",
    description: "inject background note",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      runtime.appendContextMessage({ role: "user", content: "[后台委派结果] 已完成" });
      return { ok: true, content: "first done" };
    },
  });
  tools.register({
    name: "plain",
    description: "plain tool",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "second done" };
    },
  });
  runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
  });
  for await (const _event of runtime.run("委派两个任务", new AbortController().signal)) {
    // consume
  }
  const messages = provider.requests[1]!.messages;
  const assistantIndex = messages.findIndex((message) => message.toolCalls?.length === 2);
  assert.ok(assistantIndex >= 0);
  assert.deepEqual(
    messages.slice(assistantIndex + 1, assistantIndex + 3).map((message) => message.toolCallId),
    ["call-first", "call-second"],
    "后台消息不得插在 assistant.tool_calls 与 tool 结果之间",
  );
  assert.match(
    messages[assistantIndex + 3]?.content ?? "",
    /后台委派结果/,
    "后台消息应在本批 tool 结果之后",
  );
});

test("runtime: 旧历史中错位的 tool 结果会在请求前修复", async () => {
  class EchoProvider implements Provider {
    readonly id = "echo";
    requests: CompletionRequest[] = [];
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(request);
      yield { type: "text", delta: "ok" };
      yield { type: "done", stopReason: "end" };
    }
  }
  const provider = new EchoProvider();
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  runtime.restoreMessages([
    { role: "user", content: "委派两个任务" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "call-a", name: "first", arguments: "{}" },
        { id: "call-b", name: "second", arguments: "{}" },
      ],
    },
    { role: "tool", toolCallId: "call-a", content: "a done" },
    { role: "user", content: "[后台委派结果] 错位插入" },
    { role: "tool", toolCallId: "call-b", content: "b done" },
  ]);
  for await (const _event of runtime.run("继续", new AbortController().signal)) {
    // consume
  }
  const messages = provider.requests[0]!.messages;
  const assistantIndex = messages.findIndex((message) => message.toolCalls?.length === 2);
  assert.deepEqual(
    messages.slice(assistantIndex + 1, assistantIndex + 3).map((message) => message.toolCallId),
    ["call-a", "call-b"],
  );
  assert.match(messages[assistantIndex + 3]?.content ?? "", /错位插入/);
});

test("runtime: 中断后恢复上下文会丢弃上一轮挂起的后台注入", async () => {
  class AbortInToolProvider implements Provider {
    readonly id = "abort-tool";
    requests: CompletionRequest[] = [];
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(request);
      if (this.requests.length === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-inject", name: "inject", arguments: "{}" },
        };
        yield {
          type: "tool_call",
          call: { id: "call-rest", name: "plain", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "第二轮完成" };
      yield { type: "done", stopReason: "end" };
    }
  }

  const provider = new AbortInToolProvider();
  const tools = new ToolRegistry();
  const firstController = new AbortController();
  let runtime: AgentRuntime;
  tools.register({
    name: "inject",
    description: "inject then abort",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      runtime.appendContextMessage({ role: "user", content: "[挂起] 旧轮次后台结果" });
      firstController.abort();
      return { ok: true, content: "done" };
    },
  });
  tools.register({
    name: "plain",
    description: "plain tool",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "done" };
    },
  });
  runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 3,
  });
  for await (const _event of runtime.run("第一轮", firstController.signal)) {
    // consume
  }
  // 模拟 failTurn：中断后恢复上下文
  runtime.restoreMessages([{ role: "user", content: "第一轮" }]);
  for await (const _event of runtime.run("第二轮", new AbortController().signal)) {
    // consume
  }
  const messages = provider.requests[1]!.messages;
  assert.equal(
    messages.some((message) => (message.content ?? "").includes("[挂起] 旧轮次后台结果")),
    false,
    "恢复上下文后，上一轮挂起的注入不得串到新一轮",
  );
});

class BadRequestThenOkProvider implements Provider {
  readonly id = "bad-request-then-ok";
  readonly messageCounts: number[] = [];
  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const messages = request?.messages ?? [];
    this.messageCounts.push(messages.length);
    // 历史里消息偏多时判 400；重建后只剩 system + 当前 user 则成功。
    if (messages.length > 2) {
      throw new ProviderError("bad request", 400, false);
    }
    yield { type: "text", delta: "rebuilt-ok" };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 通用 400 重建历史后重试一次", async () => {
  const provider = new BadRequestThenOkProvider();
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  // 注入畸形历史：重建应把它丢掉，只保留 system + 当前轮 user。
  runtime.restoreMessages([
    { role: "user", content: "旧问题" },
    { role: "assistant", content: "旧回答" },
    { role: "user", content: "另一轮" },
    { role: "assistant", content: "另一回答" },
  ]);
  const texts: string[] = [];
  const errors: string[] = [];
  for await (const event of runtime.run("当前问题", new AbortController().signal)) {
    if (event.type === "text") texts.push(event.delta);
    if (event.type === "error") errors.push(event.code ?? "error");
  }
  assert.equal(errors.length, 0, "重建后应成功，不应上报错误");
  assert.ok(texts.includes("rebuilt-ok"), "应输出重建后重试的文本");
  assert.equal(provider.messageCounts.length, 2, "第一次 400，第二次重建后成功");
  assert.equal(provider.messageCounts[1], 2, "重建请求只剩 system + 当前 user");
});

class AuthFailThenOkProvider implements Provider {
  readonly id = "auth-fail-then-ok";
  readonly models: string[] = [];
  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.models.push(request?.model ?? "");
    throw new ProviderError("unauthorized", 401, false);
  }
}

class AuthOkProvider implements Provider {
  readonly id = "auth-ok";
  readonly models: string[] = [];
  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.models.push(request?.model ?? "");
    yield { type: "text", delta: "auth-fallback-ok" };
    yield { type: "done", stopReason: "end" };
  }
}

test("runtime: 401 时切到同模型的备用鉴权 provider 重试", async () => {
  const primary = new AuthFailThenOkProvider();
  const fallbackKey = new AuthOkProvider();
  const runtime = new AgentRuntime({
    provider: primary,
    model: "primary-model",
    authFallbackProvider: fallbackKey,
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  const texts: string[] = [];
  const errors: string[] = [];
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    if (event.type === "text") texts.push(event.delta);
    if (event.type === "error") errors.push(event.code ?? "error");
  }
  assert.equal(errors.length, 0, "切备用 key 后应成功，不上报错误");
  assert.ok(texts.includes("auth-fallback-ok"));
  assert.equal(primary.models.length, 1);
  assert.equal(fallbackKey.models.length, 1);
  assert.equal(fallbackKey.models[0], "primary-model", "备用 key 切换不改变模型");
});

test("runtime: 备用 key 也 401 时不死循环，正常上报错误", async () => {
  const primary = new AuthFailThenOkProvider();
  const fallbackKey = new AuthFailThenOkProvider();
  const runtime = new AgentRuntime({
    provider: primary,
    model: "primary-model",
    authFallbackProvider: fallbackKey,
    tools: new ToolRegistry(),
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 2,
  });
  const errors: string[] = [];
  for await (const event of runtime.run("hello", new AbortController().signal)) {
    if (event.type === "error") errors.push(event.code ?? "error");
  }
  assert.ok(errors.length > 0, "两把 key 都失败应上报错误");
  assert.ok(primary.models.length <= 3 && fallbackKey.models.length <= 3, "不得死循环重试");
});

test("runtime: 历史图片只重发最近两张，更早的图片消息降级为文字", async () => {
  class MultiImageProvider implements Provider {
    readonly id = "multi-image";
    requests: CompletionRequest[] = [];
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      this.requests.push(request);
      if (this.requests.length <= 3) {
        yield {
          type: "tool_call",
          call: { id: `call-img-${this.requests.length}`, name: "image_view", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "完成" };
      yield { type: "done", stopReason: "end" };
    }
  }
  const provider = new MultiImageProvider();
  const tools = new ToolRegistry();
  let count = 0;
  tools.register({
    name: "image_view",
    description: "view image",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      count += 1;
      return {
        ok: true,
        content: `image ${count}`,
        images: [{ url: `data:image/png;base64,AAAA${count}`, detail: "auto" }],
      };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "primary",
    tools,
    systemPrompt: "test",
    workspace: os.tmpdir(),
    maxSteps: 5,
  });
  for await (const _event of runtime.run("连看三张图", new AbortController().signal)) {
    // consume
  }
  const last = provider.requests[3]!;
  const withImages = last.messages.filter(
    (message) => message.role === "user" && Boolean(message.images?.length),
  );
  assert.equal(withImages.length, 2, "只应保留最近两张图片");
  const stripped = last.messages.find(
    (message) =>
      message.role === "user" && message.content.includes("较早的工具图片已省略"),
  );
  assert.ok(stripped, "更早的图片消息应降级为文字占位");
  assert.equal("images" in (stripped ?? {}), false);
  assert.equal(
    runtime.snapshotMessages().some((message) => Boolean(message.images?.length)),
    false,
  );
});
