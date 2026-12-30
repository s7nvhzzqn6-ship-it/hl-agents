import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ClaudeProvider } from "@hl/ai";

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

test("ClaudeProvider: reasoningEffort=off 下发 thinking disabled，未指定保持默认", async () => {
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
    const provider = new ClaudeProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "claude-sonnet-4-5-20250929",
      provider: "claude",
    });

    for await (const _event of provider.complete({
      model: "claude-sonnet-4-5-20250929",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      reasoningEffort: "off",
    })) {
      // consume
    }
    for await (const _event of provider.complete({
      model: "claude-sonnet-4-5-20250929",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    })) {
      // consume
    }

    assert.deepEqual(bodies[0]?.thinking, { type: "disabled" });
    assert.equal(bodies[1]?.thinking, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
