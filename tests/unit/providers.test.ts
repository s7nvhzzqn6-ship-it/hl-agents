import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  buildToolNameAliases,
  ClaudeProvider,
  createProvider,
  DeepSeekProvider,
  GoogleProvider,
  KimiProvider,
  MiMoProvider,
  OpenCodeGoProvider,
  OpenAIProvider,
  QwenProvider,
} from "@hl/ai";
import type { ProviderEvent } from "@hl/ai";
import { loadConfig } from "@hl/harness";
import { normalizeModelEntries } from "@hl/host";
import {
  providerDefaultVideoTransport,
  providerSupportsImages,
  providerSupportsVideo,
  type ModelProvider,
} from "@hl/contracts";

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
      { name: "opencode-go", provider: "opencode-go", model: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/inference/go/openai/v1" },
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
    ["qwen", "opencode-go", "kimi", "mimo", "claude", "google", "deepseek"],
  );
});

test("providers: 模型条目保留图片输入开关", () => {
  const entries = normalizeModelEntries(
    [
      {
        name: "gateway",
        provider: "deepseek",
        model: "deepseek-flash",
        baseUrl: "http://10.0.0.1:4000",
        supportsImages: true,
      },
      {
        name: "legacy",
        provider: "deepseek",
        model: "deepseek-chat",
        baseUrl: "http://10.0.0.1:4000",
      },
    ],
    [],
    { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  );
  assert.equal(entries[0]?.supportsImages, true);
  assert.equal(entries[1]?.supportsImages, undefined);
});

test("providers: 模型条目保留视频能力配置，默认能力与传输方式按供应商判断", () => {
  const entries = normalizeModelEntries(
    [
      {
        name: "gemini",
        provider: "google",
        model: "gemini-2.5-flash",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        supportsVideo: true,
        videoTransport: "gemini-files",
        videoMaxBytes: 30 * 1024 * 1024,
      },
      {
        name: "qwen-video",
        provider: "qwen",
        model: "qwen3-vl-plus",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        supportsVideo: true,
      },
      {
        name: "invalid-transport",
        provider: "deepseek",
        model: "deepseek-chat",
        baseUrl: "https://api.deepseek.com",
        videoTransport: "bogus",
      },
    ],
    [],
    { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  );
  assert.equal(entries[0]?.supportsVideo, true);
  assert.equal(entries[0]?.videoTransport, "gemini-files");
  assert.equal(entries[0]?.videoMaxBytes, 30 * 1024 * 1024);
  assert.equal(entries[1]?.supportsVideo, true);
  assert.equal(entries[1]?.videoTransport, undefined);
  assert.equal(entries[2]?.videoTransport, undefined);

  assert.equal(providerSupportsVideo("google", "gemini-2.5-flash"), true);
  assert.equal(providerSupportsVideo("qwen", "qwen3-vl-plus"), true);
  assert.equal(providerSupportsVideo("qwen", "qwen4-max"), false);
  assert.equal(providerSupportsVideo("deepseek", "deepseek-flash"), false);
  assert.equal(providerDefaultVideoTransport("google"), "gemini-files");
  assert.equal(providerDefaultVideoTransport("qwen"), "openai-video-url");
});

test("providers: 图片输入的默认能力按供应商与模型判断", () => {
  assert.equal(providerSupportsImages("openai"), true);
  assert.equal(providerSupportsImages("claude"), true);
  assert.equal(providerSupportsImages("deepseek", "deepseek-flash"), true);
  assert.equal(providerSupportsImages("deepseek", "deepseek-v4-flash"), true);
  assert.equal(providerSupportsImages("deepseek", "deepseek-chat"), false);
  assert.equal(providerSupportsImages("qwen", "qwen4-max"), false);
  assert.equal(providerSupportsImages("opencode-go", "deepseek-v4.1-flash"), true);
  assert.equal(providerSupportsImages("opencode-go", "deepseek-v4-pro"), false);
  assert.equal(providerSupportsImages("opencode-go", "glm-5.3-flash"), true);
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

test("providers: opencode-go 自动附带稳定的 x-opencode-session 与 User-Agent，并透传 reasoning_effort", async () => {
  const capturedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    capturedHeaders.push(request.headers);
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
    const client = createProvider({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:" + port,
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
      sessionId: "ses_fixed_session",
    });
    for (const effort of ["high", "off"] as const) {
      for await (const _event of client.complete({
        model: "deepseek-v4.1-flash",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        reasoningEffort: effort,
      })) {
        // 只检查请求头与请求体
      }
    }
    assert.equal(capturedHeaders[0]?.["x-opencode-session"], "ses_fixed_session");
    assert.equal(capturedHeaders[1]?.["x-opencode-session"], "ses_fixed_session");
    assert.equal(capturedHeaders[0]?.["user-agent"], "hl-agents/1.0");
    assert.equal(capturedHeaders[0]?.authorization, "Bearer test-key");
    assert.equal(bodies[0]?.reasoning_effort, "high");
    assert.equal(bodies[1]?.reasoning_effort, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 未显式传入 sessionId 时，同一 provider 实例内保持同一个会话标识；自定义 headers 优先
  const customHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const server2 = createServer((request, response) => {
    customHeaders.push(request.headers);
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(STREAM);
    });
  });
  await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));
  const port2 = (server2.address() as AddressInfo).port;
  try {
    const custom = createProvider({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:" + port2,
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
      headers: { "x-opencode-session": "ses_custom", "user-agent": "my-agent/2.0" },
    });
    for await (const _event of custom.complete({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    })) {
      // 只检查请求头
    }
    assert.equal(customHeaders[0]?.["x-opencode-session"], "ses_custom");
    assert.equal(customHeaders[0]?.["user-agent"], "my-agent/2.0");
  } finally {
    await new Promise<void>((resolve) => server2.close(() => resolve()));
  }
});

test("providers: 工厂为每种供应商返回独立适配器", () => {
  const config = { apiKey: "k", baseUrl: "http://localhost", model: "m" };
  const cases = [
    ["deepseek", DeepSeekProvider],
    ["openai", OpenAIProvider],
    ["qwen", QwenProvider],
    ["kimi", KimiProvider],
    ["mimo", MiMoProvider],
    ["opencode-go", OpenCodeGoProvider],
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

test("providers: 本地配置支持 OpenCode Go 并应用默认端点与 key 环境变量", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-provider-opencode-go-"));
  const file = path.join(root, "config.yaml");
  await writeFile(
    file,
    `provider:\n  kind: opencode-go\n  api_key_env: TEST_OPENCODE_GO_KEY\nworkspace: ${JSON.stringify(root)}\n`,
    "utf8",
  );
  process.env.TEST_OPENCODE_GO_KEY = "test-opencode-go-key";
  try {
    const config = await loadConfig({ path: file });
    assert.equal(config.provider, "opencode-go");
    assert.equal(config.apiKey, "test-opencode-go-key");
    assert.equal(config.baseUrl, "https://opencode.ai/inference/go/openai/v1");
    assert.equal(config.model, "deepseek-v4.1-flash");
  } finally {
    delete process.env.TEST_OPENCODE_GO_KEY;
    await rm(root, { recursive: true, force: true });
  }
});

test("providers: 只有支持视觉的模型条目才下发 image_url parts", async () => {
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
    const cases = [
      { provider: "openai" as const, supportsImages: undefined },
      { provider: "deepseek" as const, supportsImages: undefined },
      { provider: "deepseek" as const, supportsImages: true },
    ];
    for (const item of cases) {
      const client = createProvider({
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:" + port,
        model: "test-model",
        provider: item.provider,
        ...(item.supportsImages === undefined ? {} : { supportsImages: item.supportsImages }),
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

  // DeepSeek 默认不下发图片，提示用户去模型设置开启
  const deepseekMessages = bodies[1]?.messages as Array<{ content: string }>;
  assert.equal(typeof deepseekMessages?.[0]?.content, "string");
  assert.match(deepseekMessages![0]!.content, /图片附件未发送/);
  assert.match(deepseekMessages![0]!.content, /设置 → 模型/);

  // 模型条目显式开启后，DeepSeek 也走多模态 parts
  const deepseekVision = bodies[2]?.messages as Array<{ content: unknown }>;
  const visionParts = deepseekVision?.[0]?.content as Array<{ type: string }>;
  assert.ok(Array.isArray(visionParts));
  assert.equal(visionParts[0]?.type, "text");
  assert.equal(visionParts[1]?.type, "image_url");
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

test("providers: 备用 key 只接受 vault 引用，拒绝明文", () => {
  const entries = normalizeModelEntries(
    [
      {
        name: "with-vault-ref",
        provider: "deepseek",
        model: "deepseek-flash",
        baseUrl: "https://api.deepseek.com",
        fallbackApiKeyRef: "vault://cred-123",
      },
      {
        name: "with-plain-secret",
        provider: "deepseek",
        model: "deepseek-flash",
        baseUrl: "https://api.deepseek.com",
        fallbackApiKeyRef: "sk-plain-secret-should-be-dropped",
      },
    ],
    [],
    { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  );
  assert.equal(entries.find((e) => e.name === "with-vault-ref")?.fallbackApiKeyRef, "vault://cred-123");
  assert.equal(
    entries.find((e) => e.name === "with-plain-secret")?.fallbackApiKeyRef,
    undefined,
    "明文密钥不得作为备用 key 落盘",
  );
});

test("providers: 工具名别名保证合法且不冲突，合法名保持原样", () => {
  const aliases = buildToolNameAliases(["bash", "a_b", "a.b", "mcp.dsh_cua.click", "a-b"]);
  assert.equal(aliases.outbound("bash"), "bash");
  assert.equal(aliases.outbound("a_b"), "a_b");
  assert.equal(aliases.outbound("a-b"), "a-b");
  assert.equal(aliases.outbound("a.b"), "a_b_2");
  assert.equal(aliases.outbound("mcp.dsh_cua.click"), "mcp_dsh_cua_click");
  for (const name of ["bash", "a_b", "a.b", "mcp.dsh_cua.click", "a-b"]) {
    assert.match(aliases.outbound(name), /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(aliases.inbound(aliases.outbound(name)), name);
  }
  assert.equal(aliases.inbound("bash"), "bash");
});

test("providers: MCP 点号工具名清洗后下发，模型回传时还原原名", async () => {
  let body: Record<string, unknown> = {};
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const tools = body.tools as Array<{ function: { name: string } }>;
      for (const tool of tools) {
        assert.match(tool.function.name, /^[a-zA-Z0-9_-]{1,64}$/);
      }
      const history = body.messages as Array<{
        role: string;
        tool_calls?: Array<{ function: { name: string } }>;
      }>;
      const historyName = history.flatMap((m) => m.tool_calls ?? [])[0]?.function.name;
      assert.equal(historyName, "mcp_dsh_cua_click");

      const safeName = tools.find((tool) => tool.function.name === "mcp_dsh_cua_click")?.function.name;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"' + safeName + '","arguments":"{\\"x\\":"}}]},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
          "data: [DONE]\n\n",
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const client = createProvider({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:" + port,
      model: "test-model",
      provider: "deepseek",
    });
    const events: ProviderEvent[] = [];
    for await (const event of client.complete({
      model: "test-model",
      messages: [
        { role: "user", content: "点一下" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "old", name: "mcp.dsh_cua.click", arguments: "{}" }],
        },
        { role: "tool", content: "ok", toolCallId: "old" },
      ],
      tools: [
        { name: "bash", description: "", inputSchema: { type: "object" } },
        { name: "mcp.dsh_cua.click", description: "", inputSchema: { type: "object" } },
        { name: "mcp.dsh_cua.screenshot", description: "", inputSchema: { type: "object" } },
      ],
    })) {
      events.push(event);
    }
    const toolCall = events.find((event) => event.type === "tool_call");
    assert.equal(toolCall?.type, "tool_call");
    assert.equal(toolCall?.call.name, "mcp.dsh_cua.click");
    assert.equal(toolCall?.call.arguments, '{"x":1}');
    const tools = body.tools as Array<{ function: { name: string } }>;
    assert.deepEqual(
      tools.map((tool) => tool.function.name),
      ["bash", "mcp_dsh_cua_click", "mcp_dsh_cua_screenshot"],
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
