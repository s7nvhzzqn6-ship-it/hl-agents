import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadOrCreateInstanceId } from "../../packages/host/src/instance-id.ts";

test("instance-id: 同一 dataDir 复用稳定 UUID", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-instance-"));
  try {
    const a = await loadOrCreateInstanceId(dir);
    const b = await loadOrCreateInstanceId(dir);
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("instance-id: 不同 dataDir 不同 id", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-instance-"));
  try {
    const a = await loadOrCreateInstanceId(path.join(dir, "a"));
    const b = await loadOrCreateInstanceId(path.join(dir, "b"));
    assert.notEqual(a, b);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
