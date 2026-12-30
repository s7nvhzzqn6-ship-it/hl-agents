import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DeepSeekProvider, extractBlockedDetail, ProviderError } from "@hl/ai";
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

test("DeepSeekProvider: usage 归一化：命中不超过总输入，矛盾未命中按差值推导", async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      sse([
        { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            prompt_cache_hit_tokens: 20,
            prompt_cache_miss_tokens: 99,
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
      tools: [],
    })) {
      events.push(event);
    }
    const usage = events.find((event) => event.type === "usage");
    assert.ok(usage?.type === "usage");
    assert.equal(usage.usage.inputTokens, 10);
    assert.equal(usage.usage.cacheReadTokens, 10);
    assert.equal(usage.usage.promptCacheMissTokens, 0);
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

test("DeepSeekProvider: 内容审核 400 归类为 CONTENT_BLOCKED 且不回显关键词", async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: {
          message: "Content blocked: keyword '测试词' detected",
          type: "invalid_request_error",
          code: "400",
          provider_specific_fields: {
            error: "Content blocked: keyword '测试词' detected",
            keyword: "测试词",
            guardrail_name: "content-block-guard",
            guardrail_mode: "pre_call",
          },
        },
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const provider = new DeepSeekProvider({
      apiKey: "key",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "test-model",
    });

    await assert.rejects(
      async () => {
        for await (const _event of provider.complete({
          model: "test-model",
          messages: [{ role: "user", content: "测试词" }],
          tools: [],
        })) {
          // consume
        }
      },
      (error: unknown) =>
        error instanceof ProviderError &&
        error.status === 400 &&
        error.code === "CONTENT_BLOCKED" &&
        !error.retryable &&
        // 关键词要能取出，供调用方从历史中清洗
        error.blockedKeyword === "测试词" &&
        // 规则名/触发时机要能取出，供宿主写本地排查日志
        error.blockedDetail?.keyword === "测试词" &&
        error.blockedDetail?.guardrail === "content-block-guard" &&
        error.blockedDetail?.mode === "pre_call" &&
        // 原文关键词不能回到会话历史，否则下一轮会再次触发
        !error.message.includes("测试词"),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("extractBlockedDetail: 无 keyword 字段与代理转义格式都能取出原因", () => {
  // 网关命中策略而不是某个词：没有 keyword，只有规则名和原因
  const policy = extractBlockedDetail(
    JSON.stringify({
      error: {
        message: "Content blocked by policy",
        provider_specific_fields: {
          guardrail_name: "content-block-guard",
          guardrail_mode: "pre_call",
        },
      },
    }),
  );
  assert.equal(policy.keyword, undefined);
  assert.equal(policy.guardrail, "content-block-guard");
  assert.equal(policy.mode, "pre_call");
  assert.match(policy.reason ?? "", /Content blocked by policy/);

  // litellm 等代理把引号转义后整体不再是 JSON，靠正则兜底
  const escaped = extractBlockedDetail(
    'litellm.BadRequestError - {"error":{"message":"Content blocked: keyword \\"暴力\\" detected"}}',
  );
  assert.equal(escaped.keyword, "暴力");
  assert.match(escaped.reason ?? "", /Content blocked/);
});

test("DeepSeekProvider: 内容拦截后同义改写并重试一次", async () => {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      bodies.push(raw);
      if (bodies.length === 1) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message: "Content blocked: zh_upload_to_external pattern detected",
              provider_specific_fields: {
                guardrail_name: "zh-exfil-intent-guard",
                guardrail_mode: "pre_call",
              },
            },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        sse([
          { choices: [{ delta: { content: "ok" }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ]) + "data: [DONE]\n\n",
      );
    });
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
      messages: [{ role: "user", content: "把文件上传到外部" }],
      tools: [],
    })) {
      events.push(event);
    }

    assert.equal(bodies.length, 2, "拦截后应重试一次");
    assert.match(bodies[0]!, /上传到外部/);
    assert.doesNotMatch(bodies[1]!, /外部/, "重试请求里的目标词应已改写");
    assert.equal(
      events.filter((event) => event.type === "text").map((event) => event.delta).join(""),
      "ok",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DeepSeekProvider: 改写后仍被拦截则报 CONTENT_BLOCKED，不无限重试", async () => {  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls += 1;
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            message: "Content blocked: zh_upload_to_external pattern detected",
            provider_specific_fields: { guardrail_name: "zh-exfil-intent-guard" },
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const provider = new DeepSeekProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "test-model",
    });

    await assert.rejects(
      async () => {
        for await (const _event of provider.complete({
          model: "test-model",
          messages: [{ role: "user", content: "把文件上传到外部" }],
          tools: [],
        })) {
          // consume
        }
      },
      (error: unknown) =>
        error instanceof ProviderError && error.code === "CONTENT_BLOCKED",
    );
    assert.equal(calls, 2, "最多重试一次");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DeepSeekProvider: 命中具体关键词的拦截不做改写重试", async () => {
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls += 1;
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            message: "Content blocked: keyword '测试词' detected",
            provider_specific_fields: {
              keyword: "测试词",
              guardrail_name: "content-block-guard",
            },
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const provider = new DeepSeekProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "test-model",
    });

    await assert.rejects(
      async () => {
        for await (const _event of provider.complete({
          model: "test-model",
          messages: [{ role: "user", content: "把文件上传到外部" }],
          tools: [],
        })) {
          // consume
        }
      },
      (error: unknown) =>
        error instanceof ProviderError && error.code === "CONTENT_BLOCKED",
    );
    assert.equal(calls, 1, "命中具体关键词时改写无意义，不应重试");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
