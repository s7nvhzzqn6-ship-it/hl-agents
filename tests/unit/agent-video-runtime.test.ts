import { test } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import type { CompletionRequest, Provider, ProviderEvent, VideoInput } from "@hl/ai";
import { AgentRuntime, ToolRegistry, type RunEvent, type Tool } from "@hl/agent-core";

class RecordingProvider implements Provider {
  readonly id = "record";
  readonly requests: CompletionRequest[] = [];
  private readonly responder: (request: CompletionRequest, index: number) => ProviderEvent[];

  constructor(responder: (request: CompletionRequest, index: number) => ProviderEvent[]) {
    this.responder = responder;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const index = this.requests.length;
    this.requests.push(request);
    for (const event of this.responder(request, index)) yield event;
  }
}

const videoA: VideoInput = { artifactId: "a", path: "C:/tmp/a.mp4", mime: "video/mp4", name: "a.mp4" };
const videoB: VideoInput = { artifactId: "b", path: "C:/tmp/b.mp4", mime: "video/mp4", name: "b.mp4" };

test("runtime video: user videos enter message, tool video deferred to next request, snapshot strips video refs", async () => {
  const provider = new RecordingProvider((request, index) => {
    if (index === 0) {
      return [
        {
          type: "tool_call",
          call: { id: "c1", name: "video_open", arguments: JSON.stringify({ path: "a.mp4" }) },
        },
        { type: "done", stopReason: "tool_use" },
      ];
    }
    return [
      { type: "text", delta: "I can see the video." },
      { type: "done", stopReason: "end" },
    ];
  });
  const tools = new ToolRegistry();
  const openTool: Tool = {
    name: "video_open",
    description: "attach video",
    inputSchema: { type: "object" },
    risk: "read",
    idempotent: true,
    async run() {
      return { ok: true, content: "video attached", videos: [videoB] };
    },
  };
  tools.register(openTool);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools,
    systemPrompt: "base-system",
    workspace: os.tmpdir(),
    maxSteps: 8,
    maxToolCalls: 8,
  });
  const events: RunEvent[] = [];
  for await (const event of runtime.run("看看这个视频", new AbortController().signal, undefined, {
    mode: "task",
    videos: [videoA],
  })) {
    events.push(event);
  }
  assert.equal(provider.requests.length, 2);
  const firstUser = provider.requests[0]!.messages.find((message) => message.role === "user");
  assert.equal(firstUser?.videos?.[0]?.artifactId, "a");
  const secondRequest = provider.requests[1]!;
  const deferred = secondRequest.messages.find(
    (message) => message.role === "user" && message.content.startsWith("[tool-video]"),
  );
  assert.ok(deferred, "tool result video should be deferred as a user message");
  assert.equal(deferred.videos?.[0]?.artifactId, "b");
  assert.equal(
    secondRequest.messages.some((message) => message.role === "tool" && message.toolCallId === "c1"),
    true,
  );

  const snapshot = runtime.snapshotMessages();
  assert.equal(snapshot.some((message) => Boolean(message.videos?.length)), false);
  assert.equal(snapshot.some((message) => message.content.startsWith("[tool-video]")), false);
});

test("runtime video: history keeps only the latest video message and notes older ones", async () => {
  const provider = new RecordingProvider((_request, index) => [
    { type: "text", delta: `reply-${index}` },
    { type: "done", stopReason: "end" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools: new ToolRegistry(),
    systemPrompt: "base-system",
    workspace: os.tmpdir(),
    maxSteps: 4,
    maxToolCalls: 4,
    maxRequestVideos: 1,
  });
  for await (const _event of runtime.run("first", new AbortController().signal, undefined, {
    mode: "task",
    videos: [videoA],
  })) {
    // consume
  }
  for await (const _event of runtime.run("second", new AbortController().signal, undefined, {
    mode: "task",
    videos: [videoB],
  })) {
    // consume
  }
  const secondRequest = provider.requests[1]!;
  const withVideo = secondRequest.messages.filter((message) => Boolean(message.videos?.length));
  assert.equal(withVideo.length, 1);
  assert.equal(withVideo[0]?.videos?.[0]?.artifactId, "b");
  const oldUser = secondRequest.messages.find(
    (message) => message.role === "user" && message.content.startsWith("first"),
  );
  assert.ok(oldUser);
  assert.match(oldUser.content, /较早的视频输入已省略/);
  assert.equal(oldUser.videos, undefined);
});
