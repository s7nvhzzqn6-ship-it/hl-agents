import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FactStore } from "@hl/host";

test("facts: retire revokes an active fact without deleting audit history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-facts-retire-"));
  try {
    const store = new FactStore(root);
    const recorded = await store.record("main", {
      key: "user.job",
      body: "做产品",
      source: "user_explicit",
      evidenceIds: ["msg-1"],
    });
    const retired = await store.retire("main", recorded.fact.id);
    assert.ok(retired);
    assert.equal(retired.status, "superseded");
    assert.ok(retired.validTo);
    assert.deepEqual(await store.active("main"), []);
    assert.equal((await store.list("main")).length, 1);
    assert.equal(await store.retire("main", recorded.fact.id), null);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
