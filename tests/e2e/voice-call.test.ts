import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { startWebServer, type RunningWebServer } from "@hl/host";
import type {
  CompletionRequest,
  Provider,
  ProviderEvent,
} from "@hl/ai";
import type {
  ConversationSnapshot,
  VoiceClientMessage,
  VoiceServerMessage,
} from "@hl/contracts";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  check: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 8_000,
  label = "condition",
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value as T;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await sleep(20);
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HttpRequestCapture {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json?: Record<string, unknown>;
}

/** 假 STT/TTS HTTP 服务：STT 返回固定文本，TTS 支持 SSE 流式分块（可暂停）。 */
class FakeVoiceHttp {
  port = 0;
  requests: HttpRequestCapture[] = [];
  sttText = "语音转写结果";
  ttsChunks: Buffer[] = [Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6, 7, 8])];
  holdTts = false;
  private pendingTts: Array<() => void> = [];

  private readonly server: http.Server;

  private constructor(server: http.Server) {
    this.server = server;
  }

  static async start(): Promise<FakeVoiceHttp> {
    const server = http.createServer();
    const upstream = new FakeVoiceHttp(server);
    server.on("request", (req, res) => upstream.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    upstream.port = typeof address === "object" && address ? address.port : 0;
    return upstream;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  releaseTts(): void {
    const pending = this.pendingTts.splice(0);
    for (const release of pending) release();
  }

  sttRequests(): HttpRequestCapture[] {
    return this.requests.filter((request) => request.path.endsWith("/audio/transcriptions"));
  }

  ttsRequests(): HttpRequestCapture[] {
    return this.requests.filter((request) => request.path.endsWith("/audio/speech"));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://localhost");
      let json: Record<string, unknown> | undefined;
      if (String(req.headers["content-type"] ?? "").includes("application/json")) {
        try {
          const parsed: unknown = JSON.parse(body.toString("utf8"));
          if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
        } catch {
          json = undefined;
        }
      }
      this.requests.push({ path: url.pathname, headers: req.headers, body, ...(json ? { json } : {}) });
      try {
        if (url.pathname.endsWith("/audio/transcriptions")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ text: this.sttText }));
          return;
        }
        if (url.pathname.endsWith("/audio/speech")) {
          this.handleSpeech(res, json);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      } catch {
        res.destroy();
      }
    });
  }

  private handleSpeech(res: http.ServerResponse, json?: Record<string, unknown>): void {
    if (json?.stream_format === "sse") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const writeChunk = (chunk: Buffer): void => {
        if (res.destroyed || res.writableEnded) return;
        res.write(
          `data: ${JSON.stringify({
            type: "speech.audio.delta",
            audio: chunk.toString("base64"),
          })}\n\n`,
        );
      };
      const finish = (): void => {
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ type: "speech.audio.done" })}\n\n`);
        res.end();
      };
      const [first, ...rest] = this.ttsChunks;
      if (first) writeChunk(first);
      const writeRest = (): void => {
        for (const chunk of rest) writeChunk(chunk);
        finish();
      };
      if (this.holdTts) {
        let done = false;
        this.pendingTts.push(() => {
          if (done) return;
          done = true;
          writeRest();
        });
      } else {
        writeRest();
      }
      return;
    }
    res.writeHead(200, { "content-type": "audio/pcm" });
    res.end(Buffer.concat(this.ttsChunks));
  }

  async close(): Promise<void> {
    this.holdTts = false;
    this.releaseTts();
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function startRefusingHttp(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface RealtimeConnection {
  ws: WebSocket;
  requestUrl: string;
  received: Array<Record<string, unknown>>;
}

/** 假 Realtime 上游 WS：记录 Host 下发事件，测试按脚本注入服务端事件。 */
class FakeRealtimeServer {
  port = 0;
  connections: RealtimeConnection[] = [];
  private wss!: WebSocketServer;

  static async start(): Promise<FakeRealtimeServer> {
    const fake = new FakeRealtimeServer();
    fake.wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => {
      fake.wss.once("listening", () => resolve());
      fake.wss.once("error", reject);
    });
    const address = fake.wss.address();
    fake.port = typeof address === "object" && address ? address.port : 0;
    fake.wss.on("connection", (ws, req) => {
      const conn: RealtimeConnection = { ws, requestUrl: req.url ?? "", received: [] };
      fake.connections.push(conn);
      ws.on("message", (raw, isBinary) => {
        if (isBinary) return;
        try {
          const parsed: unknown = JSON.parse(raw.toString());
          if (parsed && typeof parsed === "object") conn.received.push(parsed as Record<string, unknown>);
        } catch {
          // 忽略非 JSON 文本帧
        }
      });
      ws.on("error", () => undefined);
    });
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  send(event: Record<string, unknown>): void {
    const conn = this.connections[this.connections.length - 1];
    if (!conn) throw new Error("no realtime upstream connection");
    conn.ws.send(JSON.stringify(event));
  }

  async close(): Promise<void> {
    for (const conn of this.connections) conn.ws.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

interface HostHarness {
  dir: string;
  dataDir: string;
  server: RunningWebServer;
  cookie: string;
  botId: string;
  base: string;
  call: (route: string, method?: string, body?: unknown) => Promise<{ status: number; json: any }>;
  cleanup: () => Promise<void>;
}

async function startHost(
  t: test.TestContext,
  provider: Provider,
  voice?: unknown,
): Promise<HostHarness> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-voice-e2e-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const dataDir = path.join(dir, "data");
  const server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 4,
      maxToolCalls: 4,
      maxContextChars: 200_000,
      configPath: null,
    },
    provider,
    allowBash: false,
    dataDir,
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await server.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
      () => undefined,
    );
  };
  t.after(cleanup);

  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const base = server.url.replace(/\/$/, "");
  const call = async (route: string, method = "GET", body?: unknown) => {
    const res = await fetch(base + route, {
      method,
      headers: { cookie, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const bots = (await call("/api/bots")).json as Array<{ id: string }>;
  const botId = bots[0]?.id ?? "main";
  if (voice !== undefined) {
    const saved = await call("/api/settings", "PATCH", { voice });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  }
  return { dir, dataDir, server, cookie, botId, base, call, cleanup };
}

function cascadeVoicePatch(
  upstreamUrl: string,
  options: { sttMode?: "batch" | "realtime"; wsUrl?: string } = {},
): unknown {
  return {
    engine: "cascade",
    stt: {
      mode: options.sttMode ?? "batch",
      baseUrl: `${upstreamUrl}/v1`,
      model: "whisper-test",
      ...(options.wsUrl ? { wsUrl: options.wsUrl } : {}),
    },
    tts: {
      baseUrl: `${upstreamUrl}/v1`,
      model: "tts-test",
      voice: "alloy",
      format: "pcm",
      stream: true,
      sampleRate: 24000,
    },
    vad: { sensitivity: 0.5, silenceMs: 300, minSpeechMs: 100 },
  };
}

function realtimeVoicePatch(upstreamUrl: string): unknown {
  return {
    engine: "realtime",
    realtime: {
      baseUrl: `${upstreamUrl}/v1`,
      model: "fake-realtime",
      voice: "alloy",
      turnDetection: "server_vad",
      silenceDurationMs: 300,
      inputSampleRate: 24000,
      outputSampleRate: 24000,
      delegateEnabled: true,
    },
  };
}

interface VoiceClientEvent {
  kind: "message" | "audio";
  message?: VoiceServerMessage;
  data?: Buffer;
}

interface VoiceHarness {
  ws: WebSocket;
  messages: VoiceServerMessage[];
  audio: Buffer[];
  events: VoiceClientEvent[];
  closed: { code: number; reason: string } | null;
  send: (message: VoiceClientMessage) => void;
  sendAudio: (data: Uint8Array | Buffer) => void;
  close: () => void;
}

function voiceCallUrl(base: string, botId: string): string {
  return `${base.replace(/^http/i, "ws")}/api/voice/call/ws?botId=${encodeURIComponent(botId)}`;
}

async function openVoiceCall(
  url: string,
  options: { cookie?: string; origin?: string } = {},
): Promise<VoiceHarness> {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.origin) headers.origin = options.origin;
  return await new Promise<VoiceHarness>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let opened = false;
    const harness: VoiceHarness = {
      ws,
      messages: [],
      audio: [],
      events: [],
      closed: null,
      send: (message) => ws.send(JSON.stringify(message)),
      sendAudio: (data) => ws.send(data, { binary: true }),
      close: () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      },
    };
    ws.on("open", () => {
      opened = true;
      resolve(harness);
    });
    ws.on("error", (error) => {
      if (!opened) reject(error);
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      if (!opened) reject(new Error(`WS_HTTP_${res.statusCode}`));
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buffer = Buffer.from(data as Buffer);
        harness.audio.push(buffer);
        harness.events.push({ kind: "audio", data: buffer });
        return;
      }
      try {
        const message = JSON.parse(data.toString()) as VoiceServerMessage;
        harness.messages.push(message);
        harness.events.push({ kind: "message", message });
      } catch {
        // 忽略非 JSON 文本帧
      }
    });
    ws.on("close", (code, reason) => {
      harness.closed = { code, reason: reason.toString() };
    });
  });
}

async function expectOpenFailure(
  url: string,
  options: { cookie?: string; origin?: string } = {},
): Promise<string> {
  let harness: VoiceHarness | null = null;
  try {
    harness = await openVoiceCall(url, options);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  harness.close();
  assert.fail("expected WebSocket handshake to fail");
}

type MessageOf<T extends VoiceServerMessage["type"]> = Extract<VoiceServerMessage, { type: T }>;

async function waitMessage<T extends VoiceServerMessage["type"]>(
  harness: VoiceHarness,
  type: T,
  predicate: (message: MessageOf<T>) => boolean = () => true,
  label: string = type,
  timeoutMs = 8_000,
): Promise<MessageOf<T>> {
  return await waitFor(
    () =>
      harness.messages.find(
        (message): message is MessageOf<T> =>
          message.type === type && predicate(message as MessageOf<T>),
      ),
    timeoutMs,
    label,
  );
}

async function waitClosed(harness: VoiceHarness, timeoutMs = 8_000): Promise<{ code: number; reason: string }> {
  return await waitFor(() => harness.closed, timeoutMs, "websocket closed");
}

function lastUserContent(request?: CompletionRequest): string {
  const message = [...(request?.messages ?? [])]
    .reverse()
    .find((entry) => entry.role === "user");
  if (typeof message?.content !== "string") return "";
  const marker = "\n\n用户问题：\n";
  const index = message.content.lastIndexOf(marker);
  return index >= 0 ? message.content.slice(index + marker.length) : message.content;
}

function systemText(request?: CompletionRequest): string {
  const first = request?.messages[0];
  return first?.role === "system" ? String(first.content) : "";
}

function auxiliaryResponse(system: string): ProviderEvent[] | null {
  if (system.includes("fact proposals")) {
    return [
      { type: "text", delta: '{"facts":[]}' },
      { type: "done", stopReason: "end" },
    ];
  }
  if (system.includes("跨 Bot 委托")) {
    return [
      { type: "text", delta: "委托结论：已完成" },
      { type: "done", stopReason: "end" },
    ];
  }
  return null;
}

/** 正常用户输入：先吐一句完整回复产生 TTS，再等待被打断。 */
class HangingProvider implements Provider {
  readonly id = "voice-hanging";
  calls = 0;

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemText(request);
    if (system) {
      const aux = auxiliaryResponse(system);
      if (aux) {
        for (const event of aux) yield event;
        return;
      }
    }
    const user = lastUserContent(request);
    if (!user) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    this.calls += 1;
    yield { type: "text", delta: "这是一段足够长的正在生成的回答内容。" };
    const signal = request?.signal;
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 10_000);
      timer.unref?.();
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    if (signal?.aborted) throw new Error("aborted");
    throw new Error("provider wait timeout");
  }
}

/** 委托任务：可被测试显式放行，也记录是否被取消。 */
class DelegationProvider implements Provider {
  readonly id = "voice-delegation";
  started: string[] = [];
  aborted: string[] = [];
  private readonly gates = new Map<string, ReturnType<typeof deferred<string>>>();

  private gateFor(task: string) {
    let gate = this.gates.get(task);
    if (!gate) {
      gate = deferred<string>();
      this.gates.set(task, gate);
    }
    return gate;
  }

  release(task: string): void {
    this.gateFor(task).resolve("release");
  }

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemText(request);
    if (system) {
      const aux = auxiliaryResponse(system);
      if (aux) {
        for (const event of aux) yield event;
        return;
      }
    }
    const user = lastUserContent(request);
    if (user === "后台任务" || user === "挂断取消任务") {
      this.started.push(user);
      const gate = this.gateFor(user);
      const signal = request?.signal;
      const onAbort = (): void => {
        this.aborted.push(user);
        gate.resolve("aborted");
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      const outcome = await gate.promise;
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted || outcome === "aborted") throw new Error("aborted");
      yield { type: "text", delta: "后台任务完成" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    yield { type: "text", delta: "普通回复" };
    yield { type: "done", stopReason: "end" };
  }
}

test("voice WS：cookie/Origin/Bot 校验、CALL_BUSY 与挂断释放", async (t) => {
  const host = await startHost(t, new FakeProvider([]));
  try {
    const url = voiceCallUrl(host.base, host.botId);

    const noCookie = await expectOpenFailure(url, { origin: host.base });
    assert.match(noCookie, /401|Unexpected server response/i);

    const badOrigin = await expectOpenFailure(url, {
      cookie: host.cookie,
      origin: "http://evil.example",
    });
    assert.match(badOrigin, /403|Unexpected server response/i);

    const badBot = await expectOpenFailure(
      voiceCallUrl(host.base, "../x"),
      { cookie: host.cookie, origin: host.base },
    );
    assert.match(badBot, /404|Unexpected server response/i);

    const first = await openVoiceCall(url, { cookie: host.cookie, origin: host.base });
    const second = await openVoiceCall(url, { cookie: host.cookie, origin: host.base });
    await waitMessage(second, "error", (message) => message.code === "CALL_BUSY", "call busy");
    await waitMessage(second, "ended", (message) => message.reason === "call_busy", "call busy ended");
    const secondClosed = await waitClosed(second);
    assert.equal(secondClosed.code, 1008);

    first.close();
    await waitClosed(first);
    await sleep(100);

    const third = await openVoiceCall(url, { cookie: host.cookie, origin: host.base });
    third.send({ type: "start" });
    await waitMessage(
      third,
      "error",
      (message) => message.code === "VOICE_NOT_CONFIGURED",
      "not configured",
    );
    await waitMessage(third, "ended", (message) => message.reason === "not_configured");
    await waitClosed(third);
  } finally {
    await host.cleanup();
  }
});

test("级联语音：批量 STT → 流式 TTS SSE → 语音 Turn 落盘与挂断", async (t) => {
  const upstream = await FakeVoiceHttp.start();
  upstream.sttText = "请检查一下服务状态";
  upstream.holdTts = true;
  const provider = new FakeProvider([
    [
      { type: "text", delta: "你好，" },
      { type: "text", delta: "语音通话已经连接。" },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const host = await startHost(t, provider, cascadeVoicePatch(upstream.url));
  try {
    const call = await openVoiceCall(voiceCallUrl(host.base, host.botId), {
      cookie: host.cookie,
      origin: host.base,
    });
    call.send({ type: "start" });
    const ready = await waitMessage(call, "ready", () => true, "ready");
    assert.equal(ready.engine, "cascade");
    assert.equal(ready.inputSampleRate, 24000);
    assert.equal(ready.outputSampleRate, 24000);
    assert.equal(ready.bot.id, host.botId);
    await waitMessage(call, "state", (message) => message.state === "listening", "listening");

    call.sendAudio(Buffer.alloc(2400, 1));
    call.send({ type: "utterance_end" });
    const userFinal = await waitMessage(
      call,
      "transcript",
      (message) => message.role === "user" && message.final === upstream.sttText,
      "user final transcript",
    );
    assert.equal(userFinal.final, upstream.sttText);

    await waitMessage(call, "state", (message) => message.state === "speaking", "speaking");
    await waitFor(() => call.audio.length >= 1, 8_000, "first TTS audio chunk");
    assert.deepEqual([...call.audio[0]!], [...upstream.ttsChunks[0]!]);
    // TTS 第二块被上游暂停：应已流式下发首块，但尚未结束本轮播报
    assert.equal(call.audio.some((chunk) => chunk.equals(upstream.ttsChunks[1]!)), false);
    assert.equal(
      call.messages.some((message) => message.type === "speech_end"),
      false,
    );
    assert.equal(
      call.messages.some(
        (message) => message.type === "transcript" && message.role === "assistant" && message.final,
      ),
      false,
    );

    upstream.releaseTts();
    const speechEnd = await waitMessage(call, "speech_end", () => true, "speech end");
    assert.equal(speechEnd.epoch, 0);
    const assistantFinal = await waitMessage(
      call,
      "transcript",
      (message) => message.role === "assistant" && Boolean(message.final),
      "assistant final transcript",
    );
    assert.equal(assistantFinal.final, "你好，语音通话已经连接。");
    await waitFor(() => call.audio.length >= 2, 8_000, "second TTS audio chunk");

    const combined = Buffer.concat(call.audio);
    assert.deepEqual([...combined], [...Buffer.concat(upstream.ttsChunks)]);
    const firstAudioIndex = call.events.findIndex((event) => event.kind === "audio");
    const finalTranscriptIndex = call.events.findIndex(
      (event) =>
        event.kind === "message" &&
        event.message?.type === "transcript" &&
        event.message.role === "assistant" &&
        Boolean(event.message.final),
    );
    const speechEndIndex = call.events.findIndex(
      (event) => event.kind === "message" && event.message?.type === "speech_end",
    );
    assert.ok(firstAudioIndex >= 0 && firstAudioIndex < finalTranscriptIndex);
    assert.ok(finalTranscriptIndex < speechEndIndex);

    const sttRequests = upstream.sttRequests();
    assert.equal(sttRequests.length, 1);
    assert.match(String(sttRequests[0]!.headers["content-type"]), /multipart\/form-data/);
    assert.ok(sttRequests[0]!.body.includes(Buffer.from("RIFF")));
    const ttsRequests = upstream.ttsRequests();
    assert.equal(ttsRequests.length, 1);
    assert.equal(ttsRequests[0]!.json?.stream_format, "sse");
    assert.equal(ttsRequests[0]!.json?.input, "你好，语音通话已经连接。");

    const snapshot = await waitFor(async () => {
      const conv = (await host.call(`/api/bots/${host.botId}/conversation`)).json as ConversationSnapshot;
      const turn = conv.turns.find((entry) => entry.channel === "voice");
      return turn && turn.status === "done" ? conv : null;
    }, 8_000, "voice turn persisted");
    const voiceTurn = snapshot.turns.find((entry) => entry.channel === "voice")!;
    assert.equal(voiceTurn.voiceCallId, ready.callId);
    assert.equal(voiceTurn.user.content, upstream.sttText);
    assert.equal(voiceTurn.assistant?.content, "你好，语音通话已经连接。");

    // 设置页试听/试识别接口复用宿主保存的配置
    upstream.holdTts = false;
    const ttsTest = await host.call("/api/voice/test/tts", "POST", { text: "测试语音" });
    assert.equal(ttsTest.status, 200);
    assert.equal(ttsTest.json.mime, "audio/pcm");
    assert.deepEqual(
      [...Buffer.from(ttsTest.json.audioBase64 as string, "base64")],
      [...Buffer.concat(upstream.ttsChunks)],
    );
    const sttTest = await host.call("/api/voice/test/stt", "POST", {
      audioBase64: Buffer.from("RIFF0000WAVE").toString("base64"),
      mime: "audio/wav",
    });
    assert.equal(sttTest.status, 200);
    assert.equal(sttTest.json.text, upstream.sttText);

    call.send({ type: "end" });
    await waitMessage(call, "ended", (message) => message.reason === "user_hangup", "hangup ended");
    await waitClosed(call);
    await sleep(100);

    // 挂断后同一 Bot 可以立即再次发起通话
    const again = await openVoiceCall(voiceCallUrl(host.base, host.botId), {
      cookie: host.cookie,
      origin: host.base,
    });
    again.send({ type: "start" });
    await waitMessage(again, "ready", () => true, "second ready");
    await waitMessage(again, "state", (message) => message.state === "listening", "second listening");
    again.send({ type: "end" });
    await waitClosed(again);
  } finally {
    await host.cleanup();
    await upstream.close();
  }
});

test("级联语音：流式 STT 连接失败时回退批量 STT", async (t) => {
  const upstream = await FakeVoiceHttp.start();
  upstream.sttText = "批量转写成功";
  const refusing = await startRefusingHttp();
  const provider = new FakeProvider([
    [
      { type: "text", delta: "回退成功。" },
      { type: "done", stopReason: "end" },
    ],
  ]);
  const host = await startHost(
    t,
    provider,
    cascadeVoicePatch(upstream.url, {
      sttMode: "realtime",
      wsUrl: `ws://127.0.0.1:${new URL(refusing.url).port}/realtime`,
    }),
  );
  try {
    const call = await openVoiceCall(voiceCallUrl(host.base, host.botId), {
      cookie: host.cookie,
      origin: host.base,
    });
    call.send({ type: "start" });
    await waitMessage(call, "ready", (message) => message.engine === "cascade", "ready");
    await waitMessage(call, "state", (message) => message.state === "listening", "listening");

    call.sendAudio(Buffer.alloc(2400, 3));
    call.send({ type: "utterance_end" });
    const userFinal = await waitMessage(
      call,
      "transcript",
      (message) => message.role === "user" && message.final === upstream.sttText,
      "fallback batch transcript",
    );
    assert.equal(userFinal.final, upstream.sttText);
    const assistantFinal = await waitMessage(
      call,
      "transcript",
      (message) => message.role === "assistant" && message.final === "回退成功。",
      "assistant final",
    );
    assert.equal(assistantFinal.final, "回退成功。");
    await waitMessage(call, "speech_end", () => true, "speech end");
    assert.equal(upstream.sttRequests().length, 1);
    call.send({ type: "end" });
    await waitClosed(call);
  } finally {
    await host.cleanup();
    await upstream.close();
    await refusing.close();
  }
});

test("级联语音：barge-in 干净中断且无迟到音频；手动 interrupt 不触发新用户回合", async (t) => {
  const upstream = await FakeVoiceHttp.start();
  upstream.sttText = "第一句提问";
  upstream.holdTts = true;
  const provider = new HangingProvider();
  const host = await startHost(t, provider, cascadeVoicePatch(upstream.url));
  try {
    const call = await openVoiceCall(voiceCallUrl(host.base, host.botId), {
      cookie: host.cookie,
      origin: host.base,
    });
    call.send({ type: "start" });
    await waitMessage(call, "ready", () => true, "ready");
    await waitMessage(call, "state", (message) => message.state === "listening", "listening");

    call.sendAudio(Buffer.alloc(4800, 1));
    call.send({ type: "utterance_end" });
    await waitMessage(
      call,
      "transcript",
      (message) => message.role === "user" && message.final === "第一句提问",
      "first user final",
    );
    await sleep(1200);
    await waitFor(() => call.audio.length >= 1, 8_000, "first audio before barge-in");
    await waitMessage(call, "state", (message) => message.state === "speaking", "speaking");

    call.send({ type: "barge_in", playedMs: 100, epoch: 0 });
    const speechEnd1 = await waitMessage(
      call,
      "speech_end",
      (message) => message.epoch === 1,
      "barge-in speech end",
    );
    assert.equal(speechEnd1.epoch, 1);
    assert.ok(
      call.messages.some((message) => message.type === "state" && message.state === "interrupted"),
    );

    const firstTurn = await waitFor(async () => {
      const conv = (await host.call(`/api/bots/${host.botId}/conversation`)).json as ConversationSnapshot;
      const turn = conv.turns.find((entry) => entry.channel === "voice");
      if (!turn || turn.status === "running") return null;
      const raw = JSON.parse(
        await readFile(path.join(host.dataDir, "bots", host.botId, "conversation.json"), "utf8"),
      ) as { turns: Array<{ id: string; status: string }> };
      const saved = raw.turns.find((entry) => entry.id === turn.id);
      return saved?.status === "interrupted" ? turn : null;
    }, 8_000, "first turn interrupted");
    assert.equal(firstTurn.status, "interrupted");
    assert.equal(firstTurn.assistant?.content, "这是一段足够长的正在生成的回答内容。");
    assert.equal(firstTurn.assistant?.deliveryStatus, "delivered");
    assert.equal(firstTurn.errorCode, undefined);
    const rawAfterBarge = JSON.parse(
      await readFile(path.join(host.dataDir, "bots", host.botId, "conversation.json"), "utf8"),
    ) as { messages: Array<{ role: string; content: string }> };
    const messagesAfterBarge = rawAfterBarge.messages.filter((message) => message.role !== "system");
    assert.deepEqual(messagesAfterBarge, [
      { role: "user", content: "第一句提问" },
      { role: "assistant", content: "这是一段足够长的正在生成的回答内容。" },
    ]);
    assert.equal(JSON.stringify(rawAfterBarge.messages).includes("[上一轮未完成]"), false);

    // 释放旧 TTS 请求也不能再吐迟到音频
    const audioCount = call.audio.length;
    upstream.releaseTts();
    await sleep(250);
    assert.equal(call.audio.length, audioCount);
    assert.equal(
      call.messages.some(
        (message) =>
          message.type === "transcript" &&
          message.role === "assistant" &&
          Boolean(message.final),
      ),
      false,
    );

    // 第二轮：手动打断按钮只停播报/生成，不把这次操作当输入
    upstream.sttText = "第二句提问";
    upstream.holdTts = true;
    call.sendAudio(Buffer.alloc(2400, 2));
    call.send({ type: "utterance_end" });
    await waitMessage(
      call,
      "transcript",
      (message) => message.role === "user" && message.final === "第二句提问",
      "second user final",
    );
    await waitFor(
      () =>
        call.messages.filter(
          (message) => message.type === "state" && message.state === "thinking",
        ).length >= 2,
      8_000,
      "second thinking",
    );
    call.send({ type: "interrupt" });
    const speechEnd2 = await waitMessage(
      call,
      "speech_end",
      (message) => message.epoch === 2,
      "manual interrupt speech end",
    );
    assert.equal(speechEnd2.epoch, 2);
    assert.equal(
      call.messages.filter((message) => message.type === "state" && message.state === "interrupted")
        .length >= 2,
      true,
    );

    const twoTurns = await waitFor(async () => {
      const conv = (await host.call(`/api/bots/${host.botId}/conversation`)).json as ConversationSnapshot;
      const turns = conv.turns.filter((entry) => entry.channel === "voice");
      if (turns.length < 2) return null;
      if (turns.some((entry) => entry.status === "running")) return null;
      return turns;
    }, 8_000, "second turn interrupted");
    assert.equal(twoTurns.length, 2);
    assert.equal(twoTurns[1]!.status, "interrupted");
    assert.equal(twoTurns[1]!.user.content, "第二句提问");
    assert.equal(twoTurns[1]!.assistant?.content, "这是一段足够长的正在生成的回答内容。");

    // 手动打断后没有产生额外 STT 请求/用户转写/新 Turn
    await sleep(250);
    const sttCount = upstream.sttRequests().length;
    const userFinals = call.messages.filter(
      (message) => message.type === "transcript" && message.role === "user" && Boolean(message.final),
    );
    assert.equal(sttCount, 2);
    assert.equal(userFinals.length, 2);
    const finalSnapshot = (await host.call(`/api/bots/${host.botId}/conversation`))
      .json as ConversationSnapshot;
    assert.equal(finalSnapshot.turns.filter((entry) => entry.channel === "voice").length, 2);

    upstream.releaseTts();
    call.send({ type: "end" });
    await waitClosed(call);
  } finally {
    await host.cleanup();
    await upstream.close();
  }
});

test("实时语音：音频桥接、打断 cancel/truncate、委托不被 barge-in 取消、挂断清理", async (t) => {
  const upstream = await FakeRealtimeServer.start();
  const provider = new DelegationProvider();
  const host = await startHost(t, provider, realtimeVoicePatch(upstream.url));
  try {
    const call = await openVoiceCall(voiceCallUrl(host.base, host.botId), {
      cookie: host.cookie,
      origin: host.base,
    });
    call.send({ type: "start" });
    const ready = await waitMessage(call, "ready", () => true, "realtime ready");
    assert.equal(ready.engine, "realtime");
    await waitMessage(call, "state", (message) => message.state === "listening", "listening");
    const conn = await waitFor(() => upstream.connections[0], 8_000, "upstream realtime ws");
    assert.match(conn.requestUrl, /\/v1\/realtime\?model=fake-realtime$/);
    const sessionUpdate = await waitFor(
      () =>
        conn.received.find((message) => message.type === "session.update") as
          | Record<string, any>
          | undefined,
      8_000,
      "session.update",
    );
    assert.equal(sessionUpdate.session?.voice, "alloy");
    assert.ok(Array.isArray(sessionUpdate.session?.tools));
    assert.equal(sessionUpdate.session.tools[0]?.name, "delegate_to_bot");
    assert.match(String(sessionUpdate.session?.instructions), /实时语音通话/);

    // 上行音频帧转发为 input_audio_buffer.append（base64 PCM）
    const inputPcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    call.sendAudio(inputPcm);
    await waitFor(
      () =>
        conn.received.some(
          (message) =>
            message.type === "input_audio_buffer.append" &&
            message.audio === inputPcm.toString("base64"),
        ),
      8_000,
      "input audio forwarded",
    );

    // 上游用户转写 + 响应音频/字幕
    upstream.send({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "user-item-1",
      transcript: "帮我查一下",
    });
    await waitMessage(
      call,
      "transcript",
      (message) => message.role === "user" && message.final === "帮我查一下",
      "user transcript",
    );
    upstream.send({ type: "response.created", response: { id: "resp-1" } });
    await waitMessage(call, "state", (message) => message.state === "thinking", "thinking");
    upstream.send({
      type: "response.output_audio_transcript.delta",
      response_id: "resp-1",
      item_id: "item-a",
      delta: "我先说半句",
    });
    await waitMessage(
      call,
      "transcript",
      (message) => message.role === "assistant" && message.delta === "我先说半句",
      "assistant delta",
    );
    const firstAudio = Buffer.from([9, 8, 7, 6]);
    upstream.send({
      type: "response.output_audio.delta",
      response_id: "resp-1",
      item_id: "item-a",
      content_index: 0,
      delta: firstAudio.toString("base64"),
    });
    await waitFor(() => call.audio.some((chunk) => chunk.equals(firstAudio)), 8_000, "realtime audio");
    await waitMessage(call, "state", (message) => message.state === "speaking", "speaking");
    const audioJson = await waitMessage(
      call,
      "audio",
      (message) => message.id === "item-a" && !message.final,
      "audio meta",
    );
    assert.equal(audioJson.mime, "audio/pcm");
    assert.equal(audioJson.sampleRate, 24000);

    // 本地 barge-in：向上游发 response.cancel + conversation.item.truncate
    call.send({ type: "barge_in", playedMs: 120, epoch: 0 });
    await waitFor(
      () =>
        conn.received.some(
          (message) => message.type === "response.cancel" && message.response_id === "resp-1",
        ),
      8_000,
      "response.cancel",
    );
    const truncate = await waitFor(
      () => conn.received.find((message) => message.type === "conversation.item.truncate"),
      8_000,
      "conversation.item.truncate",
    );
    assert.equal(truncate.item_id, "item-a");
    assert.equal(truncate.content_index, 0);
    assert.equal(truncate.audio_end_ms, 120);
    await waitMessage(
      call,
      "speech_end",
      (message) => message.epoch === 1,
      "realtime barge speech end",
    );

    // 已取消 response 的迟到音频必须被丢弃
    const lateAudio = Buffer.from([0xaa, 0xbb]);
    upstream.send({
      type: "response.output_audio.delta",
      response_id: "resp-1",
      item_id: "item-a",
      content_index: 0,
      delta: lateAudio.toString("base64"),
    });
    await sleep(150);
    assert.equal(call.audio.some((chunk) => chunk.equals(lateAudio)), false);

    upstream.send({ type: "response.done", response: { id: "resp-1", status: "cancelled" } });
    await waitMessage(
      call,
      "transcript",
      (message) =>
        message.role === "assistant" &&
        message.final === "我先说半句" &&
        message.interrupted === true,
      "interrupted assistant final",
    );
    const recorded = await waitFor(async () => {
      const conv = (await host.call(`/api/bots/${host.botId}/conversation`))
        .json as ConversationSnapshot;
      const turn = conv.turns.find((entry) => entry.channel === "voice");
      return turn && turn.status === "interrupted" ? turn : null;
    }, 8_000, "realtime exchange persisted");
    assert.equal(recorded.voiceCallId, ready.callId);
    assert.equal(recorded.user.content, "帮我查一下");
    assert.equal(recorded.assistant?.content, "我先说半句");
    assert.equal(recorded.assistant?.deliveryStatus, "delivered");

    // delegate_to_bot 后台任务：barge-in 不取消，正常完成后回填函数结果
    upstream.send({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        call_id: "call-1",
        name: "delegate_to_bot",
        arguments: JSON.stringify({ task: "后台任务" }),
      },
    });
    await waitMessage(
      call,
      "tool",
      (message) => message.name === "delegate_to_bot" && message.status === "running",
      "delegation running",
    );
    await waitFor(() => provider.started.includes("后台任务"), 8_000, "delegation turn started");
    const audioBeforeDelegationBarge = call.audio.length;
    call.send({ type: "barge_in", playedMs: 0 });
    await sleep(200);
    assert.equal(provider.aborted.includes("后台任务"), false);
    assert.equal(call.audio.length, audioBeforeDelegationBarge);
    provider.release("后台任务");
    await waitMessage(
      call,
      "tool",
      (message) => message.name === "delegate_to_bot" && message.status === "done",
      "delegation done",
    );
    const functionOutput = await waitFor(
      () =>
        conn.received.find(
          (message) =>
            message.type === "conversation.item.create" &&
            (message.item as Record<string, unknown> | undefined)?.type === "function_call_output" &&
            (message.item as Record<string, unknown> | undefined)?.call_id === "call-1",
        ),
      8_000,
      "function call output",
    );
    assert.match(
      String((functionOutput.item as Record<string, unknown>).output),
      /后台任务完成/,
    );
    await waitFor(
      () => conn.received.some((message) => message.type === "response.create"),
      8_000,
      "response.create after tool output",
    );
    await sleep(50);

    // 第二个委托任务在挂断时被干净中断
    upstream.send({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        call_id: "call-2",
        name: "delegate_to_bot",
        arguments: JSON.stringify({ task: "挂断取消任务" }),
      },
    });
    await waitFor(() => provider.started.includes("挂断取消任务"), 8_000, "second delegation started");
    call.send({ type: "end" });
    await waitMessage(call, "ended", (message) => message.reason === "user_hangup", "hangup");
    await waitClosed(call);
    await waitFor(
      () => provider.aborted.includes("挂断取消任务"),
      8_000,
      "delegation aborted on hangup",
    );
    const savedDelegation = await waitFor(async () => {
      const raw = JSON.parse(
        await readFile(path.join(host.dataDir, "bots", host.botId, "conversation.json"), "utf8"),
      ) as { turns: Array<{ status: string; user?: { content: string }; channel?: string }> };
      const turn = raw.turns.find(
        (entry) => entry.user?.content === "挂断取消任务" && entry.status === "interrupted",
      );
      return turn ?? null;
    }, 8_000, "delegation turn interrupted on disk");
    assert.equal(savedDelegation.channel, "voice");
  } finally {
    await host.cleanup();
    await upstream.close();
  }
});
