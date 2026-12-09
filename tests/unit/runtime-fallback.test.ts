import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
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
