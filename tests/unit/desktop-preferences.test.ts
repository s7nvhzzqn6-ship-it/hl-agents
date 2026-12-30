import assert from "node:assert/strict";
import { test } from "vitest";
import {
  defaultDesktopPreferences,
  mergeDesktopPreferencesPatch,
  normalizeDesktopPreferences,
  proxyValidationError,
} from "../../apps/desktop/src/preferences.ts";

test("desktop preferences: 默认开启截屏自动隐藏、直连浏览器并显示桌面形象", () => {
  const defaults = defaultDesktopPreferences({} as NodeJS.ProcessEnv);
  assert.deepEqual(defaults, {
    hideFromCapture: true,
    browserProxy: "direct",
    browserProxyBypass: "",
    avatarEnabled: true,
    avatarAlwaysOnTop: true,
    avatarClickThrough: false,
    avatarSize: "md",
  });
});

test("desktop preferences: 旧环境变量作为未保存配置时的默认值", () => {
  const env = {
    HL_DESKTOP_ALLOW_CAPTURE: "1",
    HL_BROWSER_PROXY: "http://127.0.0.1:7890",
    HL_BROWSER_PROXY_BYPASS: "*.internal",
  } as NodeJS.ProcessEnv;
  const defaults = defaultDesktopPreferences(env);
  assert.equal(defaults.hideFromCapture, false);
  assert.equal(defaults.browserProxy, "http://127.0.0.1:7890");
  assert.equal(defaults.browserProxyBypass, "*.internal");
  // 持久化配置覆盖环境变量
  const normalized = normalizeDesktopPreferences(
    { hideFromCapture: true, browserProxy: "system", browserProxyBypass: "" },
    env,
  );
  assert.deepEqual(normalized, {
    hideFromCapture: true,
    browserProxy: "system",
    browserProxyBypass: "",
    avatarEnabled: true,
    avatarAlwaysOnTop: true,
    avatarClickThrough: false,
    avatarSize: "md",
  });
});

test("desktop preferences: 桌面形象配置校验与非法值回退", () => {
  const current = defaultDesktopPreferences({} as NodeJS.ProcessEnv);
  const merged = mergeDesktopPreferencesPatch(current, {
    avatarEnabled: false,
    avatarAlwaysOnTop: false,
    avatarClickThrough: true,
    avatarSize: "lg",
  });
  assert.equal(merged.ok, true);
  if (merged.ok) {
    assert.equal(merged.preferences.avatarEnabled, false);
    assert.equal(merged.preferences.avatarAlwaysOnTop, false);
    assert.equal(merged.preferences.avatarClickThrough, true);
    assert.equal(merged.preferences.avatarSize, "lg");
  }
  assert.equal(mergeDesktopPreferencesPatch(current, { avatarEnabled: "no" }).ok, false);
  assert.equal(mergeDesktopPreferencesPatch(current, { avatarSize: "huge" }).ok, false);
  const normalized = normalizeDesktopPreferences({ avatarSize: "huge" }, {} as NodeJS.ProcessEnv);
  assert.equal(normalized.avatarSize, "md");
});

test("desktop preferences: 非法持久化代理值回退，patch 严格校验", () => {
  assert.ok(proxyValidationError("http://127.0.0.1:7890") === null);
  assert.ok(proxyValidationError("socks5://127.0.0.1:1080") === null);
  assert.ok(proxyValidationError("http=127.0.0.1:7890;https=127.0.0.1:7890") === null);
  assert.ok(proxyValidationError("ftp://127.0.0.1:21"));
  assert.equal(
    normalizeDesktopPreferences({ browserProxy: "ftp://bad" }, {} as NodeJS.ProcessEnv).browserProxy,
    "direct",
  );

  const current = defaultDesktopPreferences({} as NodeJS.ProcessEnv);
  const merged = mergeDesktopPreferencesPatch(current, { hideFromCapture: false });
  assert.equal(merged.ok, true);
  if (merged.ok) assert.equal(merged.preferences.hideFromCapture, false);

  const invalidType = mergeDesktopPreferencesPatch(current, { hideFromCapture: "no" });
  assert.equal(invalidType.ok, false);
  const unknownKey = mergeDesktopPreferencesPatch(current, { other: true });
  assert.equal(unknownKey.ok, false);
  const invalidProxy = mergeDesktopPreferencesPatch(current, { browserProxy: "ftp://bad" });
  assert.equal(invalidProxy.ok, false);
  const emptyProxy = mergeDesktopPreferencesPatch(current, { browserProxy: "   " });
  assert.equal(emptyProxy.ok, true);
  if (emptyProxy.ok) assert.equal(emptyProxy.preferences.browserProxy, "direct");
});
