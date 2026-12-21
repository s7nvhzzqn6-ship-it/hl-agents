import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_COMPUTER_SETTINGS } from "@hl/contracts";
import { normalizeComputerSettings, SettingsStore } from "../../packages/host/src/settings.ts";

test("computer settings: 默认禁用且非法字段回退到默认值", () => {
  assert.deepEqual(normalizeComputerSettings(undefined), DEFAULT_COMPUTER_SETTINGS);
  assert.equal(DEFAULT_COMPUTER_SETTINGS.mode, "disabled");

  const fallback = normalizeComputerSettings({
    mode: "root",
    toolMode: "few",
    aiCanChangeMode: "yes",
    approveObserve: 1,
    showTakeoverBanner: 1,
    defaultScale: 99,
    typingIntervalMs: -5,
    inputSpeed: 99,
    scrollUnits: 0,
    takeoverMinutes: 99999,
    cdpPort: 100000,
    stopHotkey: "   ",
    takeoverMessage: "   ",
  });
  assert.equal(fallback.mode, "disabled");
  assert.equal(fallback.toolMode, "all");
  assert.equal(fallback.aiCanChangeMode, false);
  assert.equal(fallback.approveObserve, false);
  assert.equal(fallback.showTakeoverBanner, false);
  assert.equal(fallback.defaultScale, 1);
  assert.equal(fallback.typingIntervalMs, 0);
  assert.equal(fallback.inputSpeed, 5);
  assert.equal(normalizeComputerSettings({ inputSpeed: 1.234 }).inputSpeed, 1.23);
  assert.equal(DEFAULT_COMPUTER_SETTINGS.inputSpeed, 2);
  assert.equal(fallback.scrollUnits, 1);
  assert.equal(fallback.takeoverMinutes, 1440);
  assert.equal(fallback.cdpPort, 65535);
  assert.equal(fallback.stopHotkey, "ctrl+alt+esc");
  assert.equal(fallback.takeoverMessage, "HL Agents 正在操控你的电脑");

  const custom = normalizeComputerSettings({
    mode: "manual",
    aiCanChangeMode: true,
    toolMode: "lite",
    defaultScale: 0.5,
    typingIntervalMs: 30,
    inputSpeed: 1.2,
    scrollUnits: 4,
    stopHotkey: " Ctrl+Alt+Q ",
    takeoverMinutes: 0,
    takeoverMessage: " 请勿操作 ",
    approveObserve: true,
    showTakeoverBanner: true,
    cdpPort: 9222,
  });
  // 极简模式：非禁用一律折叠为 auto，隐藏字段钉死默认值；数值参数照常保留
  assert.deepEqual(custom, {
    mode: "auto",
    aiCanChangeMode: false,
    defaultScale: 0.5,
    typingIntervalMs: 30,
    inputSpeed: 1.2,
    scrollUnits: 4,
    stopHotkey: "ctrl+alt+q",
    takeoverMinutes: 0,
    takeoverMessage: "请勿操作",
    approveObserve: false,
    showTakeoverBanner: false,
    cdpPort: 9222,
    toolMode: "all",
  });

  // 关闭开关后保持禁用；所有非禁用档位都折叠为 auto
  assert.equal(normalizeComputerSettings({ mode: "disabled" }).mode, "disabled");
  for (const legacy of ["readonly", "dry-run", "guide", "background", "manual", "auto"]) {
    assert.equal(normalizeComputerSettings({ mode: legacy }).mode, "auto");
  }
});

test("computer settings: SettingsStore 持久化并兼容没有 computer 字段的旧配置", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-settings-"));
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
    assert.deepEqual(initial.computer, DEFAULT_COMPUTER_SETTINGS);

    await store.save({
      ...initial,
      computer: { ...initial.computer, mode: "manual", stopHotkey: "ctrl+alt+q" },
    });
    const saved = await store.load(fallback);
    // 老配置里的 manual 被极简化折叠为 auto；数值参数仍正常持久化
    assert.equal(saved.computer.mode, "auto");
    assert.equal(saved.computer.stopHotkey, "ctrl+alt+q");

    // 旧版本 settings.json 没有 computer 字段：加载后回到默认禁用
    const raw = JSON.parse(await readFile(path.join(dir, "settings.json"), "utf8")) as Record<
      string,
      unknown
    >;
    delete raw.computer;
    await writeFile(path.join(dir, "settings.json"), JSON.stringify(raw), "utf8");
    const migrated = await store.load(fallback);
    assert.deepEqual(migrated.computer, DEFAULT_COMPUTER_SETTINGS);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
