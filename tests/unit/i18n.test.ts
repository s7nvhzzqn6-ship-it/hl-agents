import { test } from "vitest";
import assert from "node:assert/strict";
import { t, getLocale, setLocale, registerDictionary, type Locale } from "../../packages/client-next/src/core/legacy/i18n/index.ts";

test("i18n: 默认 zh-CN，命中字典", () => {
  assert.equal(getLocale(), "zh-CN");
  assert.equal(t("common.confirm"), "确认");
  assert.equal(t("settings.search"), "搜索设置…");
});

test("i18n: 缺失 key 回退到 key 本身", () => {
  assert.equal(t("nonexistent.key"), "nonexistent.key");
});

test("i18n: 注册新语言字典可切换并回退", () => {
  registerDictionary("en-US", { "common.confirm": "Confirm" });
  setLocale("en-US" as Locale);
  assert.equal(getLocale(), "en-US");
  assert.equal(t("common.confirm"), "Confirm");
  assert.equal(t("common.cancel"), "取消");
  setLocale("zh-CN");
  assert.equal(t("common.confirm"), "确认");
});

test("i18n: 未注册语言被忽略", () => {
  setLocale("xx-XX" as Locale);
  assert.equal(getLocale(), "zh-CN");
});