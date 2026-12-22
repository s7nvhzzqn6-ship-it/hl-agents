import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer, type RunningWebServer } from "@hl/host";
import type {
  CompletionRequest,
  Provider,
  ProviderEvent,
} from "@hl/ai";
import type {
  ConversationSnapshot,
  ServerEvent,
  SettingsView,
} from "@hl/contracts";

interface Harness {
  server: RunningWebServer;
  dir: string;
  dataDir: string;
  cookie: string;
  botId: string;
  call: (route: string, method?: string, body?: unknown) => Promise<{ status: number; json: any }>;
}

/** 用户输入含「等待」时先吐半句再等待中止信号；其余请求（含后台摘要）直接完成。 */
class WaitingProvider implements Provider {
  readonly id = "waiting";
  entered = 0;

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = request?.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("跨 Bot 委托")) {
      yield { type: "text", delta: "委托结论：已完成" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const user = [...(request?.messages ?? [])]
      .reverse()
      .find((message) => message.role === "user")?.content;
    if (typeof user === "string" && user.includes("等待")) {
      yield { type: "text", delta: "已生成一半" };
      const signal = request?.signal;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        this.entered += 1;
        const timer = setTimeout(resolve, 5_000);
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
      return;
    }
    yield { type: "text", delta: "普通回复" };
    yield { type: "done", stopReason: "end" };
  }
}

async function setup(t: test.TestContext): Promise<Harness> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-voice-host-"));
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
    provider: new WaitingProvider(),
    allowBash: false,
    dataDir,
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const call = async (route: string, method = "GET", body?: unknown) => {
    const res = await fetch(server.url + route, {
      method,
      headers: { cookie, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const bots = (await call("/api/bots")).json as Array<{ id: string }>;
  const botId = bots[0]!.id;
  return { server, dir, dataDir, cookie, botId, call };
}

async function waitFor<T>(
  check: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 8_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function readConversationFile(
  dataDir: string,
  botId: string,
): Promise<{ messages: Array<{ role: string; content: string }>; status?: string }> {
  const raw = JSON.parse(
    await readFile(path.join(dataDir, "bots", botId, "conversation.json"), "utf8"),
  ) as { messages: Array<{ role: string; content: string }>; status?: string };
  return raw;
}

test("voice settings PATCH：密钥仅宿主保存，空白保留，clearApiKey/null 清除", async (t) => {
  const h = await setup(t);
  const baseline = await h.call("/api/settings");
  assert.equal(baseline.status, 200);
  const view = baseline.json as SettingsView;
  assert.equal(view.voice.engine, "cascade");
  assert.equal(view.voice.stt.hasApiKey, false);
  assert.equal(view.voice.stt.ready, false);
  assert.equal(JSON.stringify(view.voice).includes("apiKey"), false);

  const saved = await h.call("/api/settings", "PATCH", {
    voice: {
      engine: "cascade",
      stt: { baseUrl: "https://stt.example/v1", model: "whisper-1", apiKey: "key-stt" },
      tts: { baseUrl: "https://tts.example/v1", model: "tts-1", voice: "alloy", apiKey: "key-tts" },
      realtime: {
        baseUrl: "https://rt.example/v1",
        model: "gpt-realtime",
        apiKey: "key-rt",
      },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.voice.stt.hasApiKey, true);
  assert.equal(saved.json.voice.stt.ready, true);
  assert.equal(saved.json.voice.tts.hasApiKey, true);
  assert.equal(saved.json.voice.tts.ready, true);
  assert.equal(saved.json.voice.realtime.hasApiKey, true);
  assert.equal(saved.json.voice.realtime.ready, true);
  const responseText = JSON.stringify(saved.json.voice);
  for (const secret of ["key-stt", "key-tts", "key-rt"]) {
    assert.equal(responseText.includes(secret), false);
  }
  // 密钥只落在宿主 settings.json
  const persisted = JSON.parse(
    await readFile(path.join(h.dataDir, "settings.json"), "utf8"),
  ) as { voice: { stt: { apiKey?: string }; tts: { apiKey?: string }; realtime: { apiKey?: string } } };
  assert.equal(persisted.voice.stt.apiKey, "key-stt");
  assert.equal(persisted.voice.tts.apiKey, "key-tts");
  assert.equal(persisted.voice.realtime.apiKey, "key-rt");

  // 留空 / 省略 apiKey 保留旧值
  const blank = await h.call("/api/settings", "PATCH", {
    voice: {
      stt: { apiKey: "" },
      tts: { apiKey: "   " },
      realtime: { apiKey: "" },
    },
  });
  assert.equal(blank.status, 200);
  assert.equal(blank.json.voice.stt.hasApiKey, true);
  assert.equal(blank.json.voice.tts.hasApiKey, true);
  assert.equal(blank.json.voice.realtime.hasApiKey, true);

  // clearApiKey / null 清除对应密钥
  const cleared = await h.call("/api/settings", "PATCH", {
    voice: {
      stt: { clearApiKey: true },
      tts: { apiKey: null },
    },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.voice.stt.hasApiKey, false);
  assert.equal(cleared.json.voice.stt.ready, false);
  assert.equal(cleared.json.voice.tts.hasApiKey, false);
  assert.equal(cleared.json.voice.tts.ready, false);
  assert.equal(cleared.json.voice.realtime.hasApiKey, true);

  const clearedAll = await h.call("/api/settings", "PATCH", {
    voice: {
      realtime: { clearApiKey: true },
      stt: { baseUrl: "" },
      tts: { model: "tts-2" },
    },
  });
  assert.equal(clearedAll.status, 200);
  assert.equal(clearedAll.json.voice.realtime.hasApiKey, false);
  assert.equal(clearedAll.json.voice.stt.baseUrl, "");
  assert.equal(clearedAll.json.voice.tts.model, "tts-2");

  const persistedAfter = JSON.parse(
    await readFile(path.join(h.dataDir, "settings.json"), "utf8"),
  ) as { voice: { stt: { apiKey?: string }; tts: { apiKey?: string }; realtime: { apiKey?: string } } };
  assert.equal(persistedAfter.voice.stt.apiKey, undefined);
  assert.equal(persistedAfter.voice.tts.apiKey, undefined);
  assert.equal(persistedAfter.voice.realtime.apiKey, undefined);
});

test("干净中断：保留部分回复为 interrupted，不写失败摘要、不污染上下文", async (t) => {
  const h = await setup(t);
  const provider = (h.server.manager as unknown as { provider?: WaitingProvider }).provider;
  void provider;
  const events: ServerEvent[] = [];
  const unsubscribe = await h.server.manager.subscribe(h.botId, undefined, (event) => {
    events.push(event);
  });
  t.after(() => unsubscribe());

  const started = await h.call(`/api/bots/${h.botId}/turns`, "POST", {
    input: "等待打断",
    clientTurnId: "ct-interrupt",
  });
  assert.equal(started.status, 202);
  const turnId = started.json.turnId as string;

  // 等 provider 已产出半句并挂起
  await waitFor(async () => {
    const conv = (await h.call(`/api/bots/${h.botId}/conversation`)).json as ConversationSnapshot;
    const active = conv.activeTurn;
    return active?.id === turnId && (active.assistant?.content ?? "").includes("已生成一半");
  });

  const interruptedId = await h.server.manager.interruptTurn(h.botId);
  assert.equal(interruptedId, turnId);
  await waitFor(() =>
    events.some(
      (event) =>
        event.type === "turn.end" &&
        event.turnId === turnId &&
        event.status === "interrupted",
    ),
  );

  const snapshot = (await h.call(`/api/bots/${h.botId}/conversation`))
    .json as ConversationSnapshot;
  const turn = snapshot.turns.find((entry) => entry.id === turnId)!;
  assert.equal(turn.status, "interrupted");
  assert.equal(turn.assistant?.content, "已生成一半");
  assert.equal(turn.assistant?.deliveryStatus, "delivered");
  assert.equal(turn.errorCode, undefined);
  assert.equal(turn.retryable, undefined);
  assert.equal(snapshot.conversation.status, "idle");

  const record = await readConversationFile(h.dataDir, h.botId);
  const lastMessages = record.messages.filter((message) => message.role !== "system");
  assert.deepEqual(lastMessages, [
    { role: "user", content: "等待打断" },
    { role: "assistant", content: "已生成一半" },
  ]);
  assert.equal(JSON.stringify(record.messages).includes("[上一轮未完成]"), false);
  assert.equal(record.status, "idle");

  assert.ok(
    events.some(
      (event) =>
        event.type === "turn.end" &&
        event.turnId === turnId &&
        event.status === "interrupted",
    ),
  );

  // 下一轮可以正常继续，证明没有残留 activeTurn 或排队锁
  const next = await h.call(`/api/bots/${h.botId}/turns`, "POST", {
    input: "下一轮",
    clientTurnId: "ct-after-interrupt",
  });
  assert.equal(next.status, 202);
  await waitFor(async () => {
    const conv = (await h.call(`/api/bots/${h.botId}/conversation`)).json as ConversationSnapshot;
    const done = conv.turns.find((entry) => entry.id === next.json.turnId);
    return done?.status === "done" ? done : null;
  });
});

test("取消回归：普通 cancel 仍为 aborted 并写入失败摘要", async (t) => {
  const h = await setup(t);
  const started = await h.call(`/api/bots/${h.botId}/turns`, "POST", {
    input: "等待中止",
    clientTurnId: "ct-cancel",
  });
  assert.equal(started.status, 202);
  const turnId = started.json.turnId as string;

  await waitFor(async () => {
    const conv = (await h.call(`/api/bots/${h.botId}/conversation`)).json as ConversationSnapshot;
    return (
      conv.activeTurn?.id === turnId &&
      (conv.activeTurn.assistant?.content ?? "").includes("已生成一半")
    );
  });

  const cancelled = await h.server.manager.cancel(h.botId);
  assert.equal(cancelled, turnId);
  await waitFor(async () => {
    const conv = (await h.call(`/api/bots/${h.botId}/conversation`)).json as ConversationSnapshot;
    const turn = conv.turns.find((entry) => entry.id === turnId);
    if (!turn || turn.status === "running") return null;
    // 等失败收尾落盘完成，避免读到中断前的旧文件
    const record = await readConversationFile(h.dataDir, h.botId);
    return record.status === "interrupted" ? conv : null;
  });
  const snapshot = (await h.call(`/api/bots/${h.botId}/conversation`))
    .json as ConversationSnapshot;
  const turn = snapshot.turns.find((entry) => entry.id === turnId)!;
  assert.equal(turn.status, "aborted");
  assert.ok(turn.errorCode);
  assert.equal(turn.assistant?.deliveryStatus, "failed");

  const record = await readConversationFile(h.dataDir, h.botId);
  const last = record.messages[record.messages.length - 1]!;
  assert.equal(last.role, "assistant");
  assert.ok(last.content.includes("[上一轮未完成]"));
  assert.ok(last.content.includes("已生成一半"));
});

test("recordVoiceExchange：落盘语音 Turn、广播 channel=voice 并可继续对话", async (t) => {
  const h = await setup(t);
  const events: ServerEvent[] = [];
  const unsubscribe = await h.server.manager.subscribe(h.botId, undefined, (event) => {
    events.push(event);
  });
  t.after(() => unsubscribe());

  const startedAt = Date.now() - 1500;
  const endedAt = Date.now();
  const turnId = await h.server.manager.recordVoiceExchange({
    botId: h.botId,
    callId: "call-unit-1",
    userText: "  语音提问  ",
    assistantText: "  语音回答  ",
    startedAt,
    endedAt,
    turnId: "turn-voice-unit-1",
  });
  assert.equal(turnId, "turn-voice-unit-1");

  let snapshot = (await h.call(`/api/bots/${h.botId}/conversation`)).json as ConversationSnapshot;
  let turn = snapshot.turns.find((entry) => entry.id === turnId)!;
  assert.equal(turn.channel, "voice");
  assert.equal(turn.voiceCallId, "call-unit-1");
  assert.equal(turn.status, "done");
  assert.equal(turn.user.content, "语音提问");
  assert.equal(turn.assistant?.content, "语音回答");
  assert.equal(turn.assistant?.deliveryStatus, "delivered");

  let record = await readConversationFile(h.dataDir, h.botId);
  let messages = record.messages.filter((message) => message.role !== "system");
  assert.deepEqual(messages, [
    { role: "user", content: "语音提问" },
    { role: "assistant", content: "语音回答" },
  ]);

  assert.ok(
    events.some(
      (event) =>
        event.type === "turn.start" &&
        event.turnId === turnId &&
        event.channel === "voice" &&
        event.voiceCallId === "call-unit-1",
    ),
  );
  assert.ok(
    events.some(
      (event) => event.type === "run" && event.turnId === turnId && event.event.type === "text",
    ),
  );
  assert.ok(
    events.some(
      (event) => event.type === "turn.end" && event.turnId === turnId && event.status === "done",
    ),
  );

  // 被打断且无助手文本：interrupted + deliveryStatus=failed
  const interruptedId = await h.server.manager.recordVoiceExchange({
    botId: h.botId,
    callId: "call-unit-1",
    userText: "第二句",
    assistantText: "",
    interrupted: true,
  });
  snapshot = (await h.call(`/api/bots/${h.botId}/conversation`)).json as ConversationSnapshot;
  turn = snapshot.turns.find((entry) => entry.id === interruptedId)!;
  assert.equal(turn.status, "interrupted");
  assert.equal(turn.assistant?.deliveryStatus, "failed");
  record = await readConversationFile(h.dataDir, h.botId);
  messages = record.messages.filter((message) => message.role !== "system");
  assert.deepEqual(messages, [
    { role: "user", content: "语音提问" },
    { role: "assistant", content: "语音回答" },
    { role: "user", content: "第二句" },
  ]);

  // 下一轮普通对话仍能正常开始（语音 Turn 不留运行态）
  const next = await h.call(`/api/bots/${h.botId}/turns`, "POST", {
    input: "下一轮",
    clientTurnId: "ct-after-voice",
  });
  assert.equal(next.status, 202);
});
