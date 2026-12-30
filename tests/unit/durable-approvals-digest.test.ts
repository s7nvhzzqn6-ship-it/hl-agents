import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ApprovalCenterStore, DigestSettingsStore } from "@hl/host";

test("approval center：工作流审批持久化、重启后仍待处理、裁决幂等、可超时", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-approval-center-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new ApprovalCenterStore(dir);
  await store.load();
  const record = await store.ensureWorkflow({
    id: "wfa-1", runId: "run-1", stepId: "review", botId: "automation",
    title: "确认发布", context: "{}", timeoutMs: 60_000,
  });
  assert.equal(record.status, "pending");
  // 幂等：同 id 再次 ensure 返回同一条
  const again = await store.ensureWorkflow({
    id: "wfa-1", runId: "run-1", stepId: "review", botId: "automation",
    title: "确认发布", context: "{}", timeoutMs: 60_000,
  });
  assert.equal(again.createdAt, record.createdAt);
  assert.equal(store.listPending().length, 1);

  // 重启后记录仍在
  const reloaded = new ApprovalCenterStore(dir);
  await reloaded.load();
  assert.equal(reloaded.listPending().length, 1);
  assert.equal(reloaded.get("wfa-1")?.workflowRunId, "run-1");
  const decided = await reloaded.decide("wfa-1", true);
  assert.equal(decided.status, "approved");
  assert.equal(reloaded.listPending().length, 0);
  // 重复裁决不改变结果
  const againDecided = await reloaded.decide("wfa-1", false);
  assert.equal(againDecided.status, "approved");

  // 超时：expireDue 将待处理标为 expired
  await reloaded.ensureWorkflow({
    id: "wfa-2", runId: "run-2", stepId: "review", botId: "automation",
    title: "确认", context: "{}", timeoutMs: 1,
  });
  const expired = await reloaded.expireDue(Date.now() + 10_000);
  assert.ok(expired.some((entry) => entry.id === "wfa-2" && entry.status === "expired"));
  assert.equal(reloaded.listPending(Date.now() + 10_000).length, 0);
});

test("digest settings：按 owner 隔离、默认值、写入缓存与发送日期", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-digest-settings-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new DigestSettingsStore(dir);
  await store.load();
  assert.deepEqual(store.get("owner"), { digestTime: "09:00", quietStart: "22:00", quietEnd: "08:00", narrative: false });
  await store.update("owner", { digestTime: "08:30", narrative: true });
  await store.update("user-a", { digestTime: "10:00" });
  assert.equal(store.get("owner").digestTime, "08:30");
  assert.equal(store.get("owner").narrative, true);
  assert.equal(store.get("user-a").digestTime, "10:00");
  assert.equal(store.get("user-a").narrative, false);
  // 非法时间忽略，保留原值
  await store.update("owner", { digestTime: "25:99" });
  assert.equal(store.get("owner").digestTime, "08:30");
  await store.markSent("owner", "2026-12-29", "今天有 1 件事等你决定。", true);
  const reloaded = new DigestSettingsStore(dir);
  await reloaded.load();
  assert.equal(reloaded.getState("owner").lastSentDate, "2026-12-29");
  assert.equal(reloaded.getState("owner").digestCache?.summary, "今天有 1 件事等你决定。");
  assert.equal(reloaded.getState("user-a").lastSentDate, undefined);
  assert.deepEqual(reloaded.ownerKeys().sort(), ["owner", "user-a"]);
});
