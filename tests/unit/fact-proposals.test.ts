import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FactProposalStore } from "@hl/host";

function input(over: Partial<Parameters<FactProposalStore["enqueue"]>[0]> = {}) {
  return {
    taskId: "task-1",
    proposerId: "health",
    targetBotId: "main",
    key: "user.health.allergy",
    value: "青霉素过敏",
    evidence: "用户明确说过",
    confidence: "high" as const,
    ...over,
  };
}

async function tempStore(): Promise<{ dir: string; store: FactProposalStore }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-proposals-"));
  return { dir, store: new FactProposalStore(dir) };
}

test("fact proposals: enqueue is idempotent per task/key/value", async () => {
  const { dir, store } = await tempStore();
  try {
    const first = await store.enqueue(input());
    assert.equal(first.created, true);
    assert.equal(first.record.status, "pending");
    assert.match(first.record.id, /^prop-/);

    const duplicate = await store.enqueue(input());
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.record.id, first.record.id);

    const anotherTask = await store.enqueue(input({ taskId: "task-2" }));
    assert.equal(anotherTask.created, true);
    assert.notEqual(anotherTask.record.id, first.record.id);

    const reloaded = await new FactProposalStore(dir).list({ status: "pending" });
    assert.equal(reloaded.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fact proposals: accept and reject are terminal transitions", async () => {
  const { dir, store } = await tempStore();
  try {
    const first = await store.enqueue(input());
    const accepted = await store.accept(first.record.id, {
      factId: "fact-1",
      note: "用户已确认",
    });
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.factId, "fact-1");
    assert.equal(accepted.reviewNote, "用户已确认");
    assert.ok(accepted.reviewedAt);

    await assert.rejects(
      () => store.accept(first.record.id, { factId: "fact-2" }),
      /FACT_PROPOSAL_NOT_PENDING/,
    );

    const second = await store.enqueue(input({ key: "user.health.blood_type", value: "A" }));
    const rejected = await store.reject(second.record.id, "证据不足");
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.reviewNote, "证据不足");
    assert.equal((await store.list({ status: "pending" })).length, 0);
    assert.equal((await store.pendingCount()), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fact proposals: rejects invalid keys and missing proposals", async () => {
  const { dir, store } = await tempStore();
  try {
    await assert.rejects(
      () => store.enqueue(input({ key: "not a key" })),
      /invalid fact key/,
    );
    assert.equal(await store.get("prop-missing"), null);
    await assert.rejects(() => store.get("bad id"), /invalid proposal id/);
    await assert.rejects(
      () => store.reject("prop-missing"),
      /FACT_PROPOSAL_NOT_FOUND/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
