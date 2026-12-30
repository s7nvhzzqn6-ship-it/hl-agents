import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, ImageInput, Provider, ProviderEvent } from "@hl/ai";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";

const USER_IMAGE: ImageInput = { url: "data:image/png;base64,USERAAA" };
const TOOL_IMAGE: ImageInput = { url: "data:image/png;base64,TOOLBBB" };

test("runtime refreshContext: 投影替换消息后仍保留用户附件与工具图片", async () => {
  const requests: CompletionRequest[] = [];
  const provider: Provider = {
    id: "image-refresh",
    async *complete(request): AsyncIterable<ProviderEvent> {
      requests.push(request);
      if (requests.length === 1) {
        yield {
          type: "tool_call",
          call: { id: "call-img", name: "image_tool", arguments: "{}" },
        };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }
      yield { type: "text", delta: "done" };
      yield { type: "done", stopReason: "end" };
    },
  };
  const tools = new ToolRegistry();
  tools.register({
    name: "image_tool",
    description: "returns an image",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "image read", images: [TOOL_IMAGE] };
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
    refreshContext: async (messages) => ({
      messages: messages
        .filter((message) => message.role !== "system")
        .map(({ images: _images, ...message }) => message),
    }),
  });
  for await (const _event of runtime.run("看一下这张图", new AbortController().signal, [USER_IMAGE])) {
    // consume
  }
  assert.equal(requests.length, 2);
  const firstUser = requests[0]!.messages.find(
    (message) => message.role === "user" && message.content === "看一下这张图",
  );
  assert.deepEqual(firstUser?.images, [USER_IMAGE], "第一步请求不能丢用户图片");
  const second = requests[1]!.messages;
  const secondUser = second.find(
    (message) => message.role === "user" && message.content === "看一下这张图",
  );
  assert.deepEqual(secondUser?.images, [USER_IMAGE], "后续步骤用户图片仍可见");
  const toolImage = second.find(
    (message) => message.role === "user" && message.content.startsWith("[tool-image]"),
  );
  assert.deepEqual(toolImage?.images, [TOOL_IMAGE], "工具返回的图片在下一步请求仍可见");
});
