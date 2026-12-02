import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { ProviderError } from "@hl/ai";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";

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
