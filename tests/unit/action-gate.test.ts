import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ActionGateStore, actionArgsHash, classifyToolAction } from "@hl/host";

test("action gate: open 模式全部放开，standard 模式 L2 待确认且授权一次性", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-action-gate-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const gate = new ActionGateStore(dir);
  await gate.load();
  assert.equal(gate.getMode(), "open");
  const open = await gate.gate({
    botId: "main", turnId: "t1", toolName: "http_request", toolRisk: "write",
    args: { method: "POST", url: "https://example.com/send" }, autonomy: "standard",
  });
  assert.equal(open.decision, "allow");

  await gate.setMode("standard");
  // L0/L1 直接做
  assert.equal((await gate.gate({ botId: "main", turnId: "t1", toolName: "read", toolRisk: "read", args: {}, autonomy: "standard" })).decision, "allow");
  assert.equal((await gate.gate({ botId: "main", turnId: "t1", toolName: "write", toolRisk: "write", args: { path: "a" }, autonomy: "standard" })).decision, "allow");

  const args = { method: "POST", url: "https://example.com/send", body: "hi" };
  const pending = await gate.gate({ botId: "main", turnId: "t2", matterId: "m1", toolName: "http_request", toolRisk: "write", args, autonomy: "standard" });
  assert.equal(pending.decision, "pending");
  assert.ok(pending.request);
  assert.equal(pending.request!.riskClass, "L2");
  // 同参数重试不重复创建
  const again = await gate.gate({ botId: "main", turnId: "t2", matterId: "m1", toolName: "http_request", toolRisk: "write", args: { body: "hi", url: "https://example.com/send", method: "POST" }, autonomy: "standard" });
  assert.equal(again.request?.id, pending.request!.id);

  const approved = await gate.decide(pending.request!.id, true);
  assert.equal(approved.status, "approved");
  assert.ok(approved.decidedAt);
  // 参数一致 → 放行并消费一次性授权
  const granted = await gate.gate({ botId: "main", turnId: "t3", matterId: "m1", toolName: "http_request", toolRisk: "write", args: { body: "hi", url: "https://example.com/send", method: "POST" }, autonomy: "standard" });
  assert.equal(granted.decision, "allow");
  assert.equal(granted.request?.status, "executed");
  // 授权不能再次使用；同参数再次调用需重新确认
  const second = await gate.gate({ botId: "main", turnId: "t4", matterId: "m1", toolName: "http_request", toolRisk: "write", args, autonomy: "standard" });
  assert.equal(second.decision, "pending");
  assert.notEqual(second.request?.id, pending.request!.id);
  // 改了参数 → 生成新的待确认动作（不会匹配旧授权）
  const changed = await gate.gate({ botId: "main", turnId: "t5", matterId: "m1", toolName: "http_request", toolRisk: "write", args: { ...args, body: "changed" }, autonomy: "standard" });
  assert.equal(changed.decision, "pending");
  assert.notEqual(changed.request?.id, second.request?.id);
});

test("action gate: cautious 连写文件也先问；L3 高风险；拒绝后不可再裁决", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-action-gate-cautious-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const gate = new ActionGateStore(dir);
  await gate.load();
  await gate.setMode("standard");
  const cautious = await gate.gate({ botId: "study", turnId: "t1", toolName: "write", toolRisk: "write", args: { path: "notes.md" }, autonomy: "cautious" });
  assert.equal(cautious.decision, "pending");
  assert.equal((await gate.gate({ botId: "study", turnId: "t1", toolName: "read", toolRisk: "read", args: {}, autonomy: "cautious" })).decision, "allow");

  const high = await gate.gate({ botId: "main", turnId: "t1", toolName: "delete_account", toolRisk: "write", args: { id: 1 }, autonomy: "standard" });
  assert.equal(high.decision, "pending");
  assert.equal(high.request?.riskClass, "L3");
  await gate.decide(high.request!.id, false);
  await assert.rejects(() => gate.decide(high.request!.id, true), /已处理|已过期/);
  assert.equal((await gate.gate({ botId: "main", turnId: "t2", toolName: "delete_account", toolRisk: "write", args: { id: 1 }, autonomy: "standard" })).decision, "pending");
});

test("action gate: 分类与参数哈希稳定", () => {
  assert.equal(classifyToolAction("read").riskClass, "L0");
  assert.equal(classifyToolAction("send_email", "write").riskClass, "L2");
  assert.equal(classifyToolAction("delete_file", "destructive").riskClass, "L3");
  assert.equal(classifyToolAction("some_unknown_tool", "write").riskClass, "L2");
  assert.equal(actionArgsHash("t", { b: 1, a: 2 }), actionArgsHash("t", { a: 2, b: 1 }));
  assert.notEqual(actionArgsHash("t", { a: 1 }), actionArgsHash("t", { a: 2 }));
});
