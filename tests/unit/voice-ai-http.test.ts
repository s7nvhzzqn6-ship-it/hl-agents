import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  synthesizeAudio,
  synthesizeStream,
  transcribeAudio,
  VoiceHttpError,
} from "@hl/ai";

interface CapturedRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json?: Record<string, unknown>;
}

interface FakeVoiceServer {
  url: string;
  requests: CapturedRequest[];
  mode: { kind: "normal" } | { kind: "reject-sse" } | { kind: "reject-streaming" };
  releaseSse: () => void;
  resetSseGate: () => void;
  close: () => Promise<void>;
}

function pcmBytes(values: number[]): Buffer {
  return Buffer.from(Uint8Array.from(values));
}

async function startFakeVoiceServer(): Promise<FakeVoiceServer> {
  const requests: CapturedRequest[] = [];
  let sseGate = Promise.resolve();
  let releaseSse = (): void => {};
  const resetSseGate = (): void => {
    sseGate = new Promise<void>((resolve) => {
      releaseSse = resolve;
    });
  };
  resetSseGate();
  const mode: FakeVoiceServer["mode"] = { kind: "normal" };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const contentType = req.headers["content-type"] ?? "";
      const captured: CapturedRequest = {
        url: url.pathname,
        headers: req.headers,
        body: body.toString("utf8"),
      };
      if (contentType.includes("application/json")) {
        try {
          captured.json = JSON.parse(captured.body) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
      requests.push(captured);

      if (url.pathname === "/audio/transcriptions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "  你好世界  " }));
        return;
      }
      if (url.pathname === "/audio/speech") {
        const payload = captured.json ?? {};
        if (payload.stream_format === "sse") {
          if ((mode.kind as string) === "reject-streaming" || (mode.kind as string) === "reject-sse") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "stream_format sse is not supported" } }));
            return;
          }
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write(
            `data: ${JSON.stringify({
              type: "speech.audio.delta",
              audio: pcmBytes([1, 2]).toString("base64"),
            })}\n\n`,
          );
          void sseGate.then(() => {
            res.write(
              `data: ${JSON.stringify({
                type: "speech.audio.delta",
                audio: pcmBytes([3, 4]).toString("base64"),
              })}\n\n`,
            );
            res.write(`data: ${JSON.stringify({ type: "speech.audio.done" })}\n\n`);
            res.end();
          });
          return;
        }
        if (payload.stream_format === "audio") {
          if ((mode.kind as string) === "reject-streaming") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "stream_format audio is not supported" } }));
            return;
          }
          res.writeHead(200, { "content-type": "audio/pcm" });
          res.write(pcmBytes([5, 6]));
          void sseGate.then(() => {
            res.write(pcmBytes([7, 8]));
            res.end();
          });
          return;
        }
        res.writeHead(200, { "content-type": "audio/pcm" });
        res.end(pcmBytes([9, 10, 11]));
        return;
      }
      if (url.pathname === "/error") {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("x".repeat(1000));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    mode,
    releaseSse: () => releaseSse(),
    resetSseGate,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("voice http: transcribeAudio 发送 multipart 与鉴权头", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    const text = await transcribeAudio({
      baseUrl: upstream.url,
      apiKey: "stt-key",
      model: "whisper-1",
      audio: Uint8Array.from([1, 2, 3]),
      filename: "utterance.wav",
      mime: "audio/wav",
      language: "zh",
      prompt: "上下文",
    });
    assert.equal(text, "你好世界");
    const request = upstream.requests[0]!;
    assert.equal(request.url, "/audio/transcriptions");
    assert.equal(request.headers.authorization, "Bearer stt-key");
    assert.ok(String(request.headers["content-type"]).startsWith("multipart/form-data"));
    assert.ok(request.body.includes('name="model"'));
    assert.ok(request.body.includes("whisper-1"));
    assert.ok(request.body.includes('name="language"'));
    assert.ok(request.body.includes("zh"));
    assert.ok(request.body.includes('name="prompt"'));
    assert.ok(request.body.includes("上下文"));
    assert.ok(request.body.includes('filename="utterance.wav"'));
  } finally {
    await upstream.close();
  }
});

test("voice http: transcribeAudio 空 apiKey 不带鉴权头；上游错误安全截断", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    await transcribeAudio({
      baseUrl: upstream.url + "/",
      apiKey: "",
      model: "whisper-1",
      audio: Uint8Array.from([1]),
    });
    assert.equal(upstream.requests[0]!.headers.authorization, undefined);

    const upstreamError = await fetch(upstream.url + "/error");
    assert.equal(upstreamError.status, 401);
    await assert.rejects(
      () =>
        transcribeAudio({
          baseUrl: upstream.url,
          model: "whisper-1",
          audio: Uint8Array.from([1]),
          path: "/error",
        }),
      (error: unknown) => {
        assert.ok(error instanceof VoiceHttpError);
        assert.equal(error.status, 401);
        assert.equal(error.retryable, false);
        assert.ok(error.message.length <= 301);
        return true;
      },
    );
    await assert.rejects(
      () => transcribeAudio({ baseUrl: "", model: "m", audio: Uint8Array.from([1]) }),
      /baseUrl/,
    );
  } finally {
    await upstream.close();
  }
});

test("voice http: synthesizeStream 优先 SSE 并逐块产出", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    upstream.resetSseGate();
    const signal = new AbortController().signal;
    const iterator = synthesizeStream(
      {
        baseUrl: upstream.url,
        apiKey: "tts-key",
        model: "tts-1",
        input: "第一句。",
        voice: "alloy",
        format: "pcm",
        speed: 1.25,
        sampleRate: 24000,
      },
      signal,
    );
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.deepEqual([...first.value!.data], [1, 2]);
    assert.equal(first.value!.final, false);
    assert.equal(first.value!.mode, "sse");
    assert.equal(first.value!.mime, "audio/pcm");
    assert.equal(first.value!.sampleRate, 24000);
    // 第一块在第二块写入前就已到达，说明是真正的流式转发
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0]!.json?.stream_format, "sse");
    assert.equal(upstream.requests[0]!.json?.response_format, "pcm");
    assert.equal(upstream.requests[0]!.json?.speed, 1.25);
    assert.equal(upstream.requests[0]!.headers.authorization, "Bearer tts-key");

    upstream.releaseSse();
    const second = await iterator.next();
    assert.deepEqual([...second.value!.data], [3, 4]);
    const final = await iterator.next();
    assert.equal(final.value!.final, true);
    assert.equal(final.value!.data.length, 0);
    assert.equal((await iterator.next()).done, true);
  } finally {
    await upstream.close();
  }
});

test("voice http: synthesizeStream 回退到 chunked 响应体与整段响应", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    // 1) SSE 端点返回 400 → 自动尝试 stream_format=audio 并逐块直通
    upstream.resetSseGate();
    upstream.mode.kind = "reject-sse";
    const iterator = synthesizeStream({
      baseUrl: upstream.url,
      model: "tts-1",
      input: "你好",
      voice: "alloy",
      format: "pcm",
    });
    const first = await iterator.next();
    assert.equal(first.value!.mode, "audio-stream");
    assert.deepEqual([...first.value!.data], [5, 6]);
    upstream.releaseSse();
    const second = await iterator.next();
    assert.deepEqual([...second.value!.data], [7, 8]);
    const final = await iterator.next();
    assert.equal(final.value!.mode, "audio-stream");
    assert.equal(final.value!.final, true);
    assert.equal((await iterator.next()).done, true);
    // 第一次 SSE 被拒后回退到 stream_format=audio
    const speechRequests = upstream.requests.filter((request) => request.url === "/audio/speech");
    assert.equal(speechRequests[0]!.json?.stream_format, "sse");
    assert.equal(speechRequests[1]!.json?.stream_format, "audio");
  } finally {
    await upstream.close();
  }
});

test("voice http: synthesizeStream 两次流式请求都失败时回退整段响应", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    upstream.mode.kind = "reject-streaming";
    const fullChunks = [];
    for await (const chunk of synthesizeStream({
      baseUrl: upstream.url,
      model: "tts-1",
      input: "整段",
      voice: "alloy",
      format: "mp3",
    })) {
      fullChunks.push(chunk);
    }
    assert.equal(fullChunks.length, 1);
    assert.equal(fullChunks[0]!.mode, "full");
    assert.equal(fullChunks[0]!.final, true);
    assert.deepEqual([...fullChunks[0]!.data], [9, 10, 11]);
    // 请求顺序：SSE → audio → 普通整段
    const speechRequests = upstream.requests.filter((request) => request.url === "/audio/speech");
    assert.equal(speechRequests.length, 3);
    assert.equal(speechRequests[0]!.json?.stream_format, "sse");
    assert.equal(speechRequests[1]!.json?.stream_format, "audio");
    assert.equal(speechRequests[2]!.json?.stream_format, undefined);
  } finally {
    await upstream.close();
  }
});

test("voice http: stream 开关关闭时直接请求整段响应", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    const fullChunks = [];
    for await (const chunk of synthesizeStream({
      baseUrl: upstream.url,
      model: "tts-1",
      input: "整段",
      voice: "alloy",
      format: "mp3",
      stream: false,
    })) {
      fullChunks.push(chunk);
    }
    assert.equal(fullChunks.length, 1);
    assert.equal(fullChunks[0]!.mode, "full");
    assert.equal(fullChunks[0]!.final, true);
    assert.deepEqual([...fullChunks[0]!.data], [9, 10, 11]);
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0]!.json?.stream_format, undefined);
  } finally {
    await upstream.close();
  }
});

test("voice http: synthesizeAudio 返回整段音频与 mime", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    const result = await synthesizeAudio({
      baseUrl: upstream.url,
      model: "tts-1",
      input: "你好",
      voice: "alloy",
      format: "pcm",
    });
    assert.equal(result.format, "pcm");
    assert.equal(result.mime, "audio/pcm");
    assert.deepEqual([...result.audio], [9, 10, 11]);
    const request = upstream.requests[0]!;
    assert.equal(request.json?.input, "你好");
    assert.equal(request.json?.voice, "alloy");
    assert.equal(request.json?.response_format, "pcm");
    assert.equal("speed" in (request.json ?? {}), false);
  } finally {
    await upstream.close();
  }
});

test("voice http: 取消时停止流式迭代", async () => {
  const upstream = await startFakeVoiceServer();
  try {
    upstream.resetSseGate();
    const controller = new AbortController();
    const chunks: number[][] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of synthesizeStream(
          {
            baseUrl: upstream.url,
            model: "tts-1",
            input: "长文本",
            voice: "alloy",
            format: "pcm",
          },
          controller.signal,
        )) {
          chunks.push([...chunk.data]);
          controller.abort();
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "AbortError");
        return true;
      },
    );
    assert.deepEqual(chunks, [[1, 2]]);
    upstream.releaseSse();
  } finally {
    await upstream.close();
  }
});
