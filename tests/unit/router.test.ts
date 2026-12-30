import { test } from "vitest";
import assert from "node:assert/strict";
import { parseHash, serializeRoute, EMPTY_ROUTE, type RouteView } from "../../packages/client-next/src/core/legacy/router-core.ts";

test("router: 空视图序列化为 #/ 且可往返", () => {
  assert.equal(serializeRoute(EMPTY_ROUTE), "#/");
  assert.equal(parseHash("#/").page, null);
  assert.equal(parseHash("").dialog, null);
});

test("router: 能力页视图往返", () => {
  const view: RouteView = { page: "knowledge", dialog: null, panel: null, dialogTab: undefined, dialogArg: undefined, panelTab: undefined };
  const hash = serializeRoute(view);
  assert.equal(hash, "#?p=knowledge");
  assert.deepEqual(parseHash(hash), view);
});

test("router: 弹窗带参数往返（botSettings tab）", () => {
  const view: RouteView = {
    page: null,
    dialog: "botSettings",
    dialogArg: "worker-1",
    dialogTab: "learning",
    panel: null,
    panelTab: undefined,
  };
  assert.deepEqual(parseHash(serializeRoute(view)), view);
});

test("router: 面板带内部标签往返", () => {
  const view: RouteView = {
    page: null,
    dialog: null,
    dialogArg: undefined,
    dialogTab: undefined,
    panel: "workspace",
    panelTab: "desktop",
  };
  assert.deepEqual(parseHash(serializeRoute(view)), view);
});

test("router: 页 + 弹窗 + 面板组合往返", () => {
  const view: RouteView = {
    page: "memory",
    dialog: "settings",
    dialogArg: "general",
    dialogTab: undefined,
    panel: "artifact",
    panelTab: undefined,
  };
  assert.deepEqual(parseHash(serializeRoute(view)), view);
});

test("router: 非法 dialog/panel 值被忽略", () => {
  const parsed = parseHash("#?p=knowledge&d=bogus&pn=nope");
  assert.equal(parsed.dialog, null);
  assert.equal(parsed.panel, null);
  assert.equal(parsed.page, "knowledge");
});

test("router: 省略 # 前缀也能解析", () => {
  assert.equal(parseHash("?p=mcp").page, "mcp");
});