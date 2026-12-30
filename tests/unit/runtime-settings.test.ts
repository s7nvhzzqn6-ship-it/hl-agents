import assert from "node:assert/strict";
import { test } from "vitest";
import {
  applyRuntimeEnvSettings,
  defaultRuntimeSettings,
  normalizeRuntimeSettings,
  runtimeSettingsView,
} from "@hl/domain-bots";

const emptyEnv = {} as NodeJS.ProcessEnv;

test("runtime settings: 无环境变量时使用安全默认值", () => {
  const defaults = defaultRuntimeSettings(emptyEnv);
  assert.equal(defaults.bashEnabled, true);
  assert.equal(defaults.wslDistro, "");
  assert.equal(defaults.wslKeepAlive, true);
  assert.equal(defaults.bashPath, "");
  assert.equal(defaults.ocrEnabled, true);
  assert.equal(defaults.ocrPython, "");
  assert.equal(defaults.headlessBrowser, false);
  assert.equal(defaults.searchBaseUrl, "");
  assert.equal(defaults.searchAllowPrivate, false);
  assert.equal(defaults.embeddingEnabled, false);
  assert.equal(defaults.selfImprovementEnabled, true);
  assert.equal(defaults.selfImprovementIntervalMs, 5 * 60 * 1000);
  assert.equal(defaults.turnRetention, 100);
  assert.equal(defaults.embeddingApiKey, undefined);
});

test("runtime settings: 旧环境变量作为默认值", () => {
  const env = {
    HL_DESKTOP_BASH: "0",
    HL_WSL_DISTRO: "Debian",
    HL_WSL_KEEPALIVE: "0",
    HL_BASH_PATH: "C:\\Git\\bin\\bash.exe",
    HL_OCR_DISABLED: "1",
    HL_OCR_PYTHON: "py-ocr",
    HL_HEADLESS_BROWSER: "true",
    HL_HEADLESS_BROWSER_PROFILE: "/tmp/hl-profile",
    HL_SEARCH_BASE_URL: "http://127.0.0.1:8888",
    HL_SEARCH_ALLOW_PRIVATE: "1",
    HL_EMBEDDING_BASE_URL: "https://embed.example.com/v1",
    HL_EMBEDDING_MODEL: "embed-1",
    HL_EMBEDDING_API_KEY: "secret-embed",
    HL_SELF_IMPROVEMENT_INTERVAL_MS: "0",
    HL_TURN_RETENTION: "42",
  } as NodeJS.ProcessEnv;
  const values = defaultRuntimeSettings(env);
  assert.equal(values.bashEnabled, false);
  assert.equal(values.wslDistro, "Debian");
  assert.equal(values.wslKeepAlive, false);
  assert.equal(values.bashPath, "C:\\Git\\bin\\bash.exe");
  assert.equal(values.ocrEnabled, false);
  assert.equal(values.ocrPython, "py-ocr");
  assert.equal(values.headlessBrowser, true);
  assert.equal(values.headlessBrowserProfile, "/tmp/hl-profile");
  assert.equal(values.searchBaseUrl, "http://127.0.0.1:8888");
  assert.equal(values.searchAllowPrivate, true);
  assert.equal(values.embeddingEnabled, true);
  assert.equal(values.embeddingBaseUrl, "https://embed.example.com/v1");
  assert.equal(values.embeddingModel, "embed-1");
  assert.equal(values.embeddingApiKey, "secret-embed");
  assert.equal(values.selfImprovementEnabled, false);
  assert.equal(values.selfImprovementIntervalMs, 5 * 60 * 1000);
  assert.equal(values.turnRetention, 42);
});

test("runtime settings: 已保存配置优先于环境变量，空字符串可显式恢复自动", () => {
  const fallback = defaultRuntimeSettings({
    HL_WSL_DISTRO: "Debian",
    HL_WSL_KEEPALIVE: "0",
    HL_OCR_DISABLED: "1",
    HL_SEARCH_BASE_URL: "http://env.example.com",
    HL_EMBEDDING_API_KEY: "env-key",
    HL_TURN_RETENTION: "42",
  } as NodeJS.ProcessEnv);
  const normalized = normalizeRuntimeSettings(
    {
      wslDistro: "",
      wslKeepAlive: true,
      ocrEnabled: true,
      searchBaseUrl: "",
      embeddingApiKey: "",
      turnRetention: 120,
    },
    fallback,
  );
  assert.equal(normalized.wslDistro, "");
  assert.equal(normalized.wslKeepAlive, true);
  assert.equal(normalized.ocrEnabled, true);
  assert.equal(normalized.searchBaseUrl, "");
  // 显式空串保留为“已清除”标记，不再从环境变量回落
  assert.equal(normalized.embeddingApiKey, "");
  assert.equal(normalized.turnRetention, 120);
  // 未保存字段继续沿用环境变量默认值
  assert.equal(normalized.selfImprovementIntervalMs, 5 * 60 * 1000);
});

test("runtime settings: 视图隐藏密钥明文并标记已配置状态", () => {
  const runtime = defaultRuntimeSettings({
    HL_EMBEDDING_API_KEY: "top-secret",
  } as NodeJS.ProcessEnv);
  const runtimeView = runtimeSettingsView(runtime, true);
  assert.equal(runtimeView.hasEmbeddingApiKey, true);
  assert.equal(runtimeView.bashAvailable, true);
  assert.equal("embeddingApiKey" in runtimeView, false);
  assert.equal(JSON.stringify(runtimeView).includes("top-secret"), false);

  // 显式空串（用户清除）覆盖环境变量兜底，不再显示已配置
  const cleared = normalizeRuntimeSettings(
    { embeddingApiKey: "" },
    defaultRuntimeSettings({ HL_EMBEDDING_API_KEY: "env-secret" } as NodeJS.ProcessEnv),
  );
  assert.equal(cleared.embeddingApiKey, "");
  assert.equal(runtimeSettingsView(cleared, true).hasEmbeddingApiKey, false);
  const noKeyView = runtimeSettingsView(defaultRuntimeSettings(emptyEnv), false);
  assert.equal(noKeyView.hasEmbeddingApiKey, false);
  assert.equal(noKeyView.bashAvailable, false);
  // 显式清除后不再回退环境变量（见下方专项用例）
});

test("runtime settings: 环境变量同步写入/清除旧 harness 读取键", () => {
  const env: NodeJS.ProcessEnv = { KEEP: "1" };
  applyRuntimeEnvSettings(
    {
      ...defaultRuntimeSettings(emptyEnv),
      wslDistro: "Debian",
      wslKeepAlive: false,
      bashPath: "C:\\Git\\bin\\bash.exe",
      ocrEnabled: false,
      ocrPython: "py-ocr",
    },
    env,
  );
  assert.equal(env.KEEP, "1");
  assert.equal(env.HL_WSL_DISTRO, "Debian");
  assert.equal(env.HL_WSL_KEEPALIVE, "0");
  assert.equal(env.HL_BASH_PATH, "C:\\Git\\bin\\bash.exe");
  assert.equal(env.HL_OCR_DISABLED, "1");
  assert.equal(env.HL_OCR_PYTHON, "py-ocr");

  applyRuntimeEnvSettings(
    {
      ...defaultRuntimeSettings(emptyEnv),
      wslDistro: "",
      wslKeepAlive: true,
      bashPath: "",
      ocrEnabled: true,
      ocrPython: "",
    },
    env,
  );
  assert.equal(env.HL_WSL_DISTRO, undefined);
  assert.equal(env.HL_WSL_KEEPALIVE, undefined);
  assert.equal(env.HL_BASH_PATH, undefined);
  assert.equal(env.HL_OCR_DISABLED, undefined);
  assert.equal(env.HL_OCR_PYTHON, undefined);
});
