import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DeepSeekProvider } from "@hl/ai";
import type { ProviderEvent } from "@hl/ai";
import { normalizeModelEntries } from "@hl/host";
import type { ModelProvider } from "@hl/protocol";

const STREAM = [
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
].join("");

async function captureBody(
  provider: ModelProvider,
  reasoningEffort: "off" | "low" | "medium" | "high",
  maxTokens?: number,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(STREAM);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const client = new DeepSeekProvider({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:" + port,
      model: "test-model",
      provider,
    });
    const events: ProviderEvent[] = [];
    for await (const event of client.complete({
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      reasoningEffort,
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })) {
      events.push(event);
    }
    assert.equal(events.at(-1)?.type, "done");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return body;
}

test("providers: settings accept every supported provider and reject unknown ones", () => {
  const entries = normalizeModelEntries(
    [
      { name: "qwen", provider: "qwen", model: "qwen-max", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
      { name: "kimi", provider: "kimi", model: "kimi-k2", baseUrl: "https://api.moonshot.cn/v1" },
      { name: "mimo", provider: "mimo", model: "mimo-v2.6-pro", baseUrl: "https://api.xiaomimimo.com/v1" },
      { name: "claude", provider: "claude", model: "claude-sonnet-4-5", baseUrl: "https://api.anthropic.com/v1" },
      { name: "google", provider: "google", model: "gemini-2.5-pro", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
      { name: "bogus", provider: "unknown-vendor", model: "x", baseUrl: "https://example.com" },
    ],
    [],
    { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  );
  assert.deepEqual(
    entries.map((entry) => entry.provider),
    ["qwen", "kimi", "mimo", "claude", "google", "deepseek"],
  );
});

test("providers: qwen/kimi/mimo/google skip thinking params but keep usage stream option", async () => {
  for (const provider of ["qwen", "kimi", "mimo", "google"] as const) {
    const body = await captureBody(provider, "high");
    assert.equal(body.thinking, undefined, provider);
    assert.equal(body.reasoning_effort, undefined, provider);
    assert.deepEqual(body.stream_options, { include_usage: true }, provider);
    assert.equal(body.max_tokens, undefined, provider);
  }
});

test("providers: deepseek sends thinking flags and openai sends reasoning_effort", async () => {
  const deepseek = await captureBody("deepseek", "high");
  assert.deepEqual(deepseek.thinking, { type: "enabled" });
  assert.equal(deepseek.reasoning_effort, "high");

  const off = await captureBody("deepseek", "off");
  assert.deepEqual(off.thinking, { type: "disabled" });
  assert.equal(off.reasoning_effort, undefined);

  const openai = await captureBody("openai", "medium");
  assert.equal(openai.reasoning_effort, "medium");
  assert.equal(openai.thinking, undefined);
});

test("providers: claude omits stream_options and defaults max_tokens", async () => {
  const body = await captureBody("claude", "high");
  assert.equal(body.stream_options, undefined);
  assert.equal(body.max_tokens, 8192);
  assert.equal(body.thinking, undefined);
  assert.equal(body.reasoning_effort, undefined);

  const explicit = await captureBody("claude", "low", 2048);
  assert.equal(explicit.max_tokens, 2048);
});
