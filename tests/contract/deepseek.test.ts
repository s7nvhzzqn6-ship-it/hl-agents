import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DeepSeekProvider, ProviderError } from "@hl/ai";
import type { ProviderEvent, ToolCall } from "@hl/ai";

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

test("DeepSeekProvider: parses text, thinking, tool calls and usage", async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      sse([
        { choices: [{ delta: { reasoning_content: "think" }, finish_reason: null }] },
        { choices: [{ delta: { content: "hello" }, finish_reason: null }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: { name: "write", arguments: "{\"path\":\"a.txt\"," },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: "\"content\":\"hi\"}" } }],
              },
            },
          ],
        },
        {
          choices: [{ delta: {}, finish_reason: "tool_calls" }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            prompt_cache_hit_tokens: 7,
            prompt_cache_miss_tokens: 3,
          },
        },
      ]),
    );
    response.end("data: [DONE]\n\n");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const provider = new DeepSeekProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "test-model",
    });

    const events: ProviderEvent[] = [];
    for await (const event of provider.complete({
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "write", description: "write", inputSchema: { type: "object" } }],
    })) {
      events.push(event);
    }

    const thinking = events.find((event) => event.type === "thinking");
    const text = events.find((event) => event.type === "text");
    const call = events.find((event) => event.type === "tool_call") as
      | { type: "tool_call"; call: ToolCall }
      | undefined;
    const usage = events.find((event) => event.type === "usage");
    const done = events.find((event) => event.type === "done");

    assert.equal(thinking?.type === "thinking" ? thinking.delta : "", "think");
    assert.equal(text?.type === "text" ? text.delta : "", "hello");
    assert.ok(call);
    assert.equal(call.call.name, "write");
    assert.deepEqual(JSON.parse(call.call.arguments), { path: "a.txt", content: "hi" });
    assert.equal(usage?.type === "usage" ? usage.usage.inputTokens : 0, 10);
    assert.equal(usage?.type === "usage" ? usage.usage.cacheReadTokens : undefined, 7);
    assert.equal(usage?.type === "usage" ? usage.usage.promptCacheMissTokens : undefined, 3);
    assert.equal(done?.type === "done" ? done.stopReason : "", "tool_use");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DeepSeekProvider: reasoning effort maps to thinking and reasoning_effort", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        sse([
          { choices: [{ delta: { content: "ok" }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ]),
      );
      response.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const provider = new DeepSeekProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "test-model",
      provider: "deepseek",
    });

    for (const effort of ["high", "off"] as const) {
      for await (const _event of provider.complete({
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        reasoningEffort: effort,
      })) {
        // consume
      }
    }

    assert.deepEqual(bodies[0]?.thinking, { type: "enabled" });
    assert.equal(bodies[0]?.reasoning_effort, "high");
    assert.deepEqual(bodies[1]?.thinking, { type: "disabled" });
    assert.equal(bodies[1]?.reasoning_effort, undefined);

    // 未指定时不额外下发思考参数，保持模型默认
    for await (const _event of provider.complete({
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    })) {
      // consume
    }
    assert.equal(bodies[2]?.thinking, undefined);
    assert.equal(bodies[2]?.reasoning_effort, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DeepSeekProvider: 401 is fatal, not retryable", async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "bad key" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const provider = new DeepSeekProvider({
      apiKey: "bad",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "test-model",
    });

    await assert.rejects(
      async () => {
        for await (const _event of provider.complete({
          model: "test-model",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
        })) {
          // consume
        }
      },
      (error: unknown) => error instanceof ProviderError && error.status === 401 && !error.retryable,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
