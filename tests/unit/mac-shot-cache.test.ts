import { test } from "vitest";
import assert from "node:assert/strict";
import { parseShotMeta } from "@hl/harness";

test("parseShotMeta: 解析完整元信息", () => {
  const raw = JSON.stringify({
    width: 1280, height: 800, fullWidth: 2880, fullHeight: 1800,
    at: 1700000000.123,
  });
  const meta = parseShotMeta(raw);
  assert.ok(meta);
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 800);
  assert.equal(meta.fullWidth, 2880);
  assert.equal(meta.fullHeight, 1800);
  assert.equal(meta.at, 1700000000.123);
});

test("parseShotMeta: 缺少 fullWidth/fullHeight 时回退到 width/height", () => {
  const meta = parseShotMeta(JSON.stringify({ width: 800, height: 600, at: 1 }));
  assert.ok(meta);
  assert.equal(meta.fullWidth, 800);
  assert.equal(meta.fullHeight, 600);
});

test("parseShotMeta: 无效 JSON 返回 null", () => {
  assert.equal(parseShotMeta("not json"), null);
  assert.equal(parseShotMeta(""), null);
});

test("parseShotMeta: 宽高非法返回 null", () => {
  assert.equal(parseShotMeta(JSON.stringify({ width: 0, height: 100 })), null);
  assert.equal(parseShotMeta(JSON.stringify({ width: -5, height: 100 })), null);
  assert.equal(parseShotMeta(JSON.stringify({ width: "abc", height: 100 })), null);
});

test("parseShotMeta: scale 语义 —— 缩放后坐标可换算回原始屏幕", () => {
  // 模拟 1280x800 缓存图来自 2880x1800 全屏。
  // AI 读到图片上 (640, 400) 的点，scale = 1280/2880，
  // 换算回屏幕坐标 = 640 / (1280/2880) = 1440（屏幕正中），必须与 fullWidth/2 一致。
  const meta = parseShotMeta(JSON.stringify({
    width: 1280, height: 800, fullWidth: 2880, fullHeight: 1800, at: 1,
  }));
  assert.ok(meta);
  const scale = Math.min(1, meta.width / meta.fullWidth);
  assert.ok(Math.abs(scale - 1280 / 2880) < 1e-9);
  const screenX = (meta.width / 2) / scale;
  assert.equal(screenX, meta.fullWidth / 2);
});

test("parseShotMeta: 未缩放时 scale 为 1", () => {
  const meta = parseShotMeta(JSON.stringify({
    width: 1440, height: 900, fullWidth: 1440, fullHeight: 900, at: 1,
  }));
  assert.ok(meta);
  assert.equal(Math.min(1, meta.width / meta.fullWidth), 1);
});
