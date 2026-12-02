import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  ClaudeProvider,
  createProvider,
  DeepSeekProvider,
  GoogleProvider,
  KimiProvider,
  MiMoProvider,
  OpenAIProvider,
  QwenProvider,
} from "@hl/ai";
import type { ProviderEvent } from "@hl/ai";
import { loadConfig } from "@hl/harness";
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
    const client = createProvider({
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

test("providers: 工厂为每种供应商返回独立适配器", () => {
  const config = { apiKey: "k", baseUrl: "http://localhost", model: "m" };
  const cases = [
    ["deepseek", DeepSeekProvider],
    ["openai", OpenAIProvider],
    ["qwen", QwenProvider],
    ["kimi", KimiProvider],
    ["mimo", MiMoProvider],
    ["claude", ClaudeProvider],
    ["google", GoogleProvider],
  ] as const;
  for (const [kind, Adapter] of cases) {
    const provider = createProvider({ ...config, provider: kind });
    assert.ok(provider instanceof Adapter, kind);
    assert.equal(provider.id, kind);
  }
});

test("providers: 本地配置接受所有供应商并应用默认端点", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-provider-config-"));
  const file = path.join(root, "config.yaml");
  await writeFile(
    file,
    `provider:\n  kind: qwen\n  api_key_env: TEST_QWEN_KEY\nworkspace: ${JSON.stringify(root)}\n`,
    "utf8",
  );
  process.env.TEST_QWEN_KEY = "test-qwen-key";
  try {
    const config = await loadConfig({ path: file });
    assert.equal(config.provider, "qwen");
    assert.equal(config.apiKey, "test-qwen-key");
    assert.equal(config.baseUrl, "https://dashscope.aliyuncs.com/compatible-mode/v1");
    assert.equal(config.model, "qwen4-max");
  } finally {
    delete process.env.TEST_QWEN_KEY;
    await rm(root, { recursive: true, force: true });
  }
});

test("providers: 只有支持视觉的供应商才下发 image_url parts", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(STREAM);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    for (const provider of ["openai", "deepseek"] as const) {
      const client = createProvider({
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:" + port,
        model: "test-model",
        provider,
      });
      for await (const _event of client.complete({
        model: "test-model",
        messages: [
          {
            role: "user",
            content: "看图",
            images: [{ url: "data:image/png;base64,AAAA", detail: "auto" }],
          },
        ],
        tools: [],
      })) {
        // 只关心请求体
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const openaiMessages = bodies[0]?.messages as Array<{ content: unknown }>;
  const parts = openaiMessages?.[0]?.content as Array<{ type: string; image_url?: { url: string } }>;
  assert.ok(Array.isArray(parts));
  assert.equal(parts[0]?.type, "text");
  assert.equal(parts[1]?.type, "image_url");
  assert.match(parts[1]?.image_url?.url ?? "", /^data:image\/png;base64,/);

  const deepseekMessages = bodies[1]?.messages as Array<{ content: string }>;
  assert.equal(typeof deepseekMessages?.[0]?.content, "string");
  assert.match(deepseekMessages![0]!.content, /图片附件已忽略/);
});

test("providers: 支持本机 Ollama 预设且不需要密钥", () => {
  const client = createProvider({
    apiKey: "",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen3",
    provider: "ollama",
  });
  assert.equal(client.id, "ollama");
});
