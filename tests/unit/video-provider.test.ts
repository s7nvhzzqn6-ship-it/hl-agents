import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { createProvider, ProviderError, type ProviderEvent } from "@hl/ai";

const STREAM = [
  'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
].join("");

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test("providers: OpenAI compatible video_url sends inline video part and honors supportsVideo", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-video-provider-openai-"));
  const videoPath = path.join(dir, "clip.mp4");
  const bytes = Buffer.from("fake-mp4-video-bytes");
  await writeFile(videoPath, bytes);
  let captured: Record<string, unknown> = {};
  const server = createServer(async (req, res) => {
    captured = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(STREAM);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const provider = createProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "qwen-vl-video",
      provider: "qwen",
      supportsImages: true,
      supportsVideo: true,
      videoTransport: "openai-video-url",
    });
    const events: ProviderEvent[] = [];
    for await (const event of provider.complete({
      model: "qwen-vl-video",
      messages: [
        {
          role: "user",
          content: "请描述视频",
          videos: [{ path: videoPath, mime: "video/mp4", name: "clip.mp4", artifactId: "v1", fps: 2 }],
        },
      ],
      tools: [],
    })) {
      events.push(event);
    }
    assert.equal(events.some((event) => event.type === "done"), true);
    const messages = captured.messages as Array<{ role: string; content: unknown }>;
    assert.equal(messages[0]?.role, "user");
    const parts = messages[0]?.content as Array<Record<string, unknown>>;
    assert.equal(parts[0]?.type, "text");
    const videoPart = parts.find((part) => part.type === "video_url");
    assert.ok(videoPart, "expected video_url content part");
    const videoUrl = videoPart.video_url as { url: string; fps?: number };
    assert.equal(
      videoUrl.url,
      `data:video/mp4;base64,${bytes.toString("base64")}`,
    );
    assert.equal(videoUrl.fps, 2);

    // 未开启 video 时不能静默丢弃：降级为文字提示，不发送 video_url
    const noVideoProvider = createProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "qwen-vl-video",
      provider: "qwen",
      supportsImages: true,
      supportsVideo: false,
    });
    for await (const _event of noVideoProvider.complete({
      model: "qwen-vl-video",
      messages: [
        {
          role: "user",
          content: "请描述视频",
          videos: [{ path: videoPath, mime: "video/mp4", name: "clip.mp4" }],
        },
      ],
      tools: [],
    })) {
      // consume
    }
    const plain = captured.messages as Array<{ content: unknown }>;
    assert.equal(typeof plain[0]?.content, "string");
    assert.match(String(plain[0]?.content), /视频附件未发送/);

    // 超出内联大小上限时明确报错
    const tinyProvider = createProvider({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "qwen-vl-video",
      provider: "qwen",
      supportsImages: true,
      supportsVideo: true,
      videoTransport: "openai-video-url",
      videoMaxInlineBytes: 4,
    });
    let caught: unknown;
    try {
      for await (const _event of tinyProvider.complete({
        model: "qwen-vl-video",
        messages: [
          {
            role: "user",
            content: "看视频",
            videos: [{ path: videoPath, mime: "video/mp4", name: "clip.mp4" }],
          },
        ],
        tools: [],
      })) {
        // consume
      }
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ProviderError);
    assert.equal(caught.code, "VIDEO_TOO_LARGE");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("providers: Gemini native video adapter uploads Files API once, sends file_data and parses SSE", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-video-provider-gemini-"));
  const videoPath = path.join(dir, "clip.mp4");
  const bytes = Buffer.from("fake-gemini-video-bytes");
  await writeFile(videoPath, bytes);
  const requests: Array<{ method: string; path: string; headers: Record<string, unknown>; body: Buffer }> = [];
  let base = "";
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readBody(req);
    requests.push({ method: req.method ?? "", path: url.pathname, headers: req.headers, body });
    if (req.method === "POST" && url.pathname === "/upload/v1beta/files") {
      res.writeHead(200, {
        "content-type": "application/json",
        "x-goog-upload-url": `${base}/upload-session/1`,
      });
      res.end(JSON.stringify({}));
      return;
    }
    if (req.method === "PUT" && url.pathname === "/upload-session/1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          file: {
            name: "files/abc123",
            uri: "https://files.example/abc123",
            state: "ACTIVE",
            mimeType: "video/mp4",
          },
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1beta/models/gemini-test:streamGenerateContent") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        [
          'data: {"candidates":[{"content":{"parts":[{"text":"视频里有一只猫"}]},"finishReason":"STOP"}]}\n\n',
          'data: {"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":8}}\n\n',
        ].join(""),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  try {
    const provider = createProvider({
      apiKey: "gemini-key",
      baseUrl: `${base}/v1beta/openai`,
      model: "gemini-test",
      provider: "google",
      supportsImages: true,
      supportsVideo: true,
    });
    const runOnce = async (): Promise<ProviderEvent[]> => {
      const events: ProviderEvent[] = [];
      for await (const event of provider.complete({
        model: "gemini-test",
        messages: [
          { role: "system", content: "你是视频助手" },
          {
            role: "user",
            content: "请描述视频",
            videos: [{ path: videoPath, mime: "video/mp4", name: "clip.mp4", artifactId: "clip-1" }],
          },
        ],
        tools: [],
      })) {
        events.push(event);
      }
      return events;
    };
    const events = await runOnce();
    assert.deepEqual(
      events.filter((event) => event.type === "text").map((event) => (event as { delta: string }).delta),
      ["视频里有一只猫"],
    );
    const usage = events.find((event) => event.type === "usage") as { usage: { inputTokens: number; outputTokens: number } } | undefined;
    assert.equal(usage?.usage.inputTokens, 120);
    assert.equal(usage?.usage.outputTokens, 8);

    const uploadStart = requests.find((entry) => entry.method === "POST" && entry.path === "/upload/v1beta/files");
    assert.ok(uploadStart);
    assert.equal(uploadStart.headers["x-goog-api-key"], "gemini-key");
    assert.equal(uploadStart.headers["x-goog-upload-command"], "start");
    assert.equal(Number(uploadStart.headers["x-goog-upload-header-content-length"]), bytes.length);
    const uploadPut = requests.find((entry) => entry.method === "PUT" && entry.path === "/upload-session/1");
    assert.ok(uploadPut);
    assert.deepEqual(uploadPut.body, bytes);

    const generate = requests.find(
      (entry) => entry.method === "POST" && entry.path === "/v1beta/models/gemini-test:streamGenerateContent",
    );
    assert.ok(generate);
    assert.equal(generate.headers["x-goog-api-key"], "gemini-key");
    const payload = JSON.parse(generate.body.toString("utf8")) as {
      systemInstruction?: { parts: Array<{ text: string }> };
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    assert.equal(payload.systemInstruction?.parts[0]?.text, "你是视频助手");
    const parts = payload.contents[0]?.parts ?? [];
    assert.equal(parts[0]?.text, "请描述视频");
    assert.deepEqual(parts[1]?.file_data, {
      mime_type: "video/mp4",
      file_uri: "https://files.example/abc123",
    });

    // 相同视频再次请求：命中 provider 文件缓存，不重复上传
    const uploadsBefore = requests.filter((entry) => entry.path === "/upload/v1beta/files").length;
    await runOnce();
    const uploadsAfter = requests.filter((entry) => entry.path === "/upload/v1beta/files").length;
    assert.equal(uploadsBefore, 1);
    assert.equal(uploadsAfter, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
