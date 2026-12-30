import { test } from "vitest";
import assert from "node:assert/strict";
import { visibleSettingsTabs, BOT_SETTINGS_TABS } from "../../packages/client-next/src/core/legacy/bot-settings-registry.ts";

test("settings-registry: 无 ui 描述符显示全部 Tab（向后兼容）", () => {
  assert.equal(visibleSettingsTabs(undefined).length, BOT_SETTINGS_TABS.length);
  assert.equal(visibleSettingsTabs({}).length, BOT_SETTINGS_TABS.length);
});

test("settings-registry: settingsTabs 精确裁剪", () => {
  const tabs = visibleSettingsTabs({ kind: "custom", settingsTabs: ["general", "soul"] });
  assert.deepEqual(tabs.map((t) => t.key), ["general", "soul"]);
});

test("settings-registry: code-agent kind 给出精简 Tab 集", () => {
  const tabs = visibleSettingsTabs({ kind: "code-agent" });
  assert.deepEqual(tabs.map((t) => t.key), ["general", "tools", "codeAgent", "soul"]);
});

test("settings-registry: 未知 settingsTabs 项被忽略", () => {
  const tabs = visibleSettingsTabs({ settingsTabs: ["general", "bogus"] });
  assert.deepEqual(tabs.map((t) => t.key), ["general"]);
});