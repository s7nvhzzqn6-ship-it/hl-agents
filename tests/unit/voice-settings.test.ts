import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from "@hl/contracts";
import { availableVoiceView } from "../../packages/domain-bots/src/voice-view.ts";
import { normalizeVoiceSettings, SettingsStore } from "../../packages/domain-bots/src/settings.ts";

test("voice settings: 默认值与非法字段回退/夹紧", () => {
  assert.deepEqual(normalizeVoiceSettings(undefined), DEFAULT_VOICE_SETTINGS);

  const coerced = normalizeVoiceSettings({
    engine: "unknown",
    language: " zh ",
    vad: { sensitivity: 9, silenceMs: 1, minSpeechMs: 99999 },
    stt: { mode: "bogus", baseUrl: "not-a-url", model: "  ", apiKey: "  key-stt  " },
    tts: { baseUrl: "https://tts.example/v1/", model: "tts-1", voice: "alloy", speed: 99, format: "ogg", sampleRate: 3 },
    realtime: {
      baseUrl: "not-a-url",
      model: "gpt-realtime",
      turnDetection: "bogus",
      silenceDurationMs: -5,
      inputSampleRate: 123,
      outputSampleRate: 1,
      delegateEnabled: "yes",
    },
  });
  assert.equal(coerced.engine, "cascade");
  assert.equal(coerced.language, "zh");
  assert.equal(coerced.vad.sensitivity, 1);
  assert.equal(coerced.vad.silenceMs, 150);
  assert.equal(coerced.vad.minSpeechMs, 2000);
  assert.equal(coerced.stt.mode, "batch");
  assert.equal(coerced.stt.baseUrl, "");
  assert.equal(coerced.stt.model, "");
  assert.equal(coerced.stt.apiKey, "key-stt");
  assert.equal(coerced.tts.baseUrl, "https://tts.example/v1/");
  assert.equal(coerced.tts.speed, 4);
  assert.equal(coerced.tts.format, "pcm");
  assert.equal(coerced.tts.sampleRate, 24000);
  assert.equal(coerced.realtime.baseUrl, "");
  assert.equal(coerced.realtime.turnDetection, "server_vad");
  assert.equal(coerced.realtime.silenceDurationMs, 100);
  assert.equal(coerced.realtime.inputSampleRate, 24000);
  assert.equal(coerced.realtime.outputSampleRate, 24000);
  assert.equal(coerced.realtime.delegateEnabled, true);

  const custom = normalizeVoiceSettings({
    engine: "realtime",
    vad: { sensitivity: 0.7, silenceMs: 900, minSpeechMs: 300 },
    stt: {
      mode: "realtime",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-transcribe",
      apiKey: " sk-1 ",
      language: "en",
      path: "/v1/audio/transcriptions",
      wsUrl: "wss://api.openai.com/v1/realtime",
    },
    tts: {
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-tts",
      voice: "nova",
      speed: 1.234,
      format: "mp3",
      stream: false,
      sampleRate: 16000,
      path: "/v1/audio/speech",
    },
    realtime: {
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-realtime",
      apiKey: "sk-rt",
      voice: "marin",
      turnDetection: "semantic_vad",
      silenceDurationMs: 800,
      inputSampleRate: 24000,
      outputSampleRate: 24000,
      wsPath: "/v1/realtime",
      delegateEnabled: false,
    },
  });
  assert.equal(custom.engine, "realtime");
  assert.equal(custom.stt.mode, "realtime");
  assert.equal(custom.stt.apiKey, "sk-1");
  assert.equal(custom.stt.wsUrl, "wss://api.openai.com/v1/realtime");
  assert.equal(custom.tts.speed, 1.23);
  assert.equal(custom.tts.stream, false);
  assert.equal(custom.realtime.turnDetection, "semantic_vad");
  assert.equal(custom.realtime.delegateEnabled, false);
  assert.equal(custom.realtime.wsPath, "/v1/realtime");

  // 空字符串可清除可选字段，不回落旧值
  const cleared = normalizeVoiceSettings(
    {
      stt: { baseUrl: "https://a.example/v1", model: "m", language: "", path: "", wsUrl: "" },
      tts: { baseUrl: "https://a.example/v1", model: "m", voice: "alloy", path: "" },
      realtime: { baseUrl: "https://a.example/v1", model: "m", wsPath: "" },
    },
    custom,
  );
  assert.equal(cleared.stt.language, "");
  assert.equal("language" in cleared.stt, true);
  assert.equal("path" in cleared.stt, false);
  assert.equal("wsUrl" in cleared.stt, false);
  assert.equal("path" in cleared.tts, false);
  assert.equal("wsPath" in cleared.realtime, false);
});

test("voice settings: fallback 中旧密钥不会被带回到新配置", () => {
  const fallback: VoiceSettings = {
    ...DEFAULT_VOICE_SETTINGS,
    stt: { ...DEFAULT_VOICE_SETTINGS.stt, baseUrl: "https://a.example/v1", apiKey: "old-stt" },
    tts: { ...DEFAULT_VOICE_SETTINGS.tts, baseUrl: "https://a.example/v1", apiKey: "old-tts" },
    realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, baseUrl: "https://a.example/v1", apiKey: "old-rt" },
  };
  const next = normalizeVoiceSettings(
    {
      stt: { baseUrl: "https://b.example/v1", model: "m" },
      tts: { baseUrl: "https://b.example/v1", model: "m", voice: "alloy" },
      realtime: { baseUrl: "https://b.example/v1", model: "m" },
    },
    fallback,
  );
  assert.equal(next.stt.apiKey, undefined);
  assert.equal(next.tts.apiKey, undefined);
  assert.equal(next.realtime.apiKey, undefined);
});

test("voice view: 只暴露 hasApiKey/ready 不泄漏密钥", () => {
  const settings: VoiceSettings = {
    ...DEFAULT_VOICE_SETTINGS,
    stt: { mode: "batch", baseUrl: "http://127.0.0.1:8000/v1", model: "whisper-1" },
    tts: { baseUrl: "https://api.example.com/v1", model: "tts-1", voice: "alloy", speed: 1, format: "pcm", stream: true },
    realtime: {
      protocol: "openai-realtime",
      baseUrl: "https://rt.example.com/v1",
      model: "gpt-realtime",
      apiKey: "rt-secret",
      voice: "alloy",
      turnDetection: "server_vad",
      silenceDurationMs: 500,
      inputSampleRate: 24000,
      outputSampleRate: 24000,
      delegateEnabled: true,
    },
  };
  const view = availableVoiceView(settings);
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes("rt-secret"), false);
  assert.equal("apiKey" in view.stt, false);
  assert.equal("apiKey" in view.tts, false);
  assert.equal("apiKey" in view.realtime, false);

  // 本机地址无需 key 即可用；远程地址必须有 key
  assert.equal(view.stt.ready, true);
  assert.equal(view.stt.hasApiKey, false);
  assert.equal(view.tts.ready, false);
  assert.equal(view.tts.hasApiKey, false);
  assert.equal(view.realtime.ready, true);
  assert.equal(view.realtime.hasApiKey, true);
});

test("voice settings: SettingsStore 持久化并兼容旧配置", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-voice-settings-"));
  const fallback = {
    provider: "deepseek" as const,
    model: "m",
    baseUrl: "http://fake",
    maxSteps: 8,
    maxToolCalls: 20,
    workspace: dir,
  };
  try {
    const store = new SettingsStore(dir);
    const initial = await store.load(fallback);
    assert.deepEqual(initial.voice, DEFAULT_VOICE_SETTINGS);

    const voice: VoiceSettings = {
      ...DEFAULT_VOICE_SETTINGS,
      engine: "realtime",
      language: "en",
      stt: { mode: "realtime", baseUrl: "https://stt.example/v1", model: "stt-model", apiKey: "stt-key", language: "" },
      tts: {
        baseUrl: "https://tts.example/v1",
        model: "tts-model",
        apiKey: "tts-key",
        voice: "nova",
        speed: 1.5,
        format: "mp3",
        stream: false,
        sampleRate: 16000,
      },
      realtime: {
        protocol: "openai-realtime",
        baseUrl: "https://rt.example/v1",
        model: "rt-model",
        apiKey: "rt-key",
        voice: "marin",
        turnDetection: "semantic_vad",
        silenceDurationMs: 800,
        inputSampleRate: 24000,
        outputSampleRate: 24000,
        wsPath: "/v1/realtime",
        delegateEnabled: false,
      },
    };
    await store.save({ ...initial, voice });
    const reloaded = await store.load(fallback);
    assert.deepEqual(reloaded.voice, voice);

    // 旧版本 settings.json 没有 voice 字段：加载后回到默认值
    const raw = JSON.parse(await readFile(path.join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
    delete raw.voice;
    await writeFile(path.join(dir, "settings.json"), JSON.stringify(raw), "utf8");
    const migrated = await store.load(fallback);
    assert.deepEqual(migrated.voice, DEFAULT_VOICE_SETTINGS);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
