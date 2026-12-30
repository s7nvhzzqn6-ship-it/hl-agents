import { test } from "vitest";
import assert from "node:assert/strict";
import { InputArbiter, USER_INPUT_TAG, type UserInputEvent } from "@hl/harness";

function ev(kind: UserInputEvent["kind"], tagged = false, escape = false, t = 0): UserInputEvent {
  return { kind, tagged, escape, t };
}

test("输入仲裁：Agent 自己打 tag 的事件被忽略", () => {
  const a = new InputArbiter();
  assert.equal(a.observe(ev("key_down", true, true, 0), true), "ignore");
  assert.equal(a.observe(ev("key_down", true, true, 0.2), true), "ignore");
  assert.equal(a.isKilled(), false);
  assert.equal(a.consumeInterrupt(), false);
});

test("输入仲裁：用户按键/点击/滚轮在 Agent 忙时打断", () => {
  for (const kind of ["key_down", "mouse_down", "scroll"] as const) {
    const a = new InputArbiter();
    assert.equal(a.observe(ev(kind, false, false, 1), true), "interrupt");
    assert.equal(a.consumeInterrupt(), true);
    assert.equal(a.consumeInterrupt(), false);
  }
});

test("输入仲裁：250ms 内三次鼠标移动算用户接管", () => {
  const a = new InputArbiter();
  assert.equal(a.observe(ev("mouse_move", false, false, 0), true), "ignore");
  assert.equal(a.observe(ev("mouse_move", false, false, 0.1), true), "ignore");
  assert.equal(a.observe(ev("mouse_move", false, false, 0.2), true), "interrupt");
  assert.equal(a.consumeInterrupt(), true);
  const slow = new InputArbiter();
  slow.observe(ev("mouse_move", false, false, 0), true);
  slow.observe(ev("mouse_move", false, false, 0.4), true);
  slow.observe(ev("mouse_move", false, false, 0.8), true);
  assert.equal(slow.consumeInterrupt(), false);
});

test("输入仲裁：Esc 两次硬停", () => {
  const a = new InputArbiter();
  assert.equal(a.observe(ev("key_down", false, true, 0), true), "interrupt");
  assert.equal(a.observe(ev("key_down", false, true, 0.4), true), "kill");
  assert.equal(a.isKilled(), true);
  assert.equal(a.consumeInterrupt(), true);
});

test("输入仲裁：Agent 空闲时用户输入不打断", () => {
  const a = new InputArbiter();
  assert.equal(a.observe(ev("key_down", false, false, 0), false), "ignore");
  assert.equal(a.observe(ev("mouse_down", false, false, 0.1), false), "ignore");
  assert.equal(a.consumeInterrupt(), false);
  assert.ok(USER_INPUT_TAG > 0);
});