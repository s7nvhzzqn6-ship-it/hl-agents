import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { JsonPersistQueue, loadJsonState } from "../../packages/gateway/src/storage.ts";

test("loadJsonState: 损坏文件隔离并从最近备份恢复", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-storage-"));
  try {
    const file = path.join(dir, "gateway-social.json");
    await writeFile(file, "{bad json", "utf8");
    const backupDir = path.join(dir, "backups", "2026-01-01T00-00-00-000Z");
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(backupDir, "gateway-social.json"), JSON.stringify({ friendships: [{ id: "f1" }] }), "utf8");

    const loaded = await loadJsonState<{ friendships: Array<{ id: string }> }>(
      file,
      (raw) =>
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as { friendships: Array<{ id: string }> })
          : null,
    );
    assert.equal(loaded.source, "backup");
    assert.equal(loaded.data?.friendships[0]?.id, "f1");
    assert.ok(loaded.quarantinePath);
    const entries = await readdir(dir);
    assert.ok(entries.some((name) => name.startsWith("gateway-social.json.corrupt-")));
    const restored = JSON.parse(await readFile(file, "utf8")) as { friendships: Array<{ id: string }> };
    assert.equal(restored.friendships[0]?.id, "f1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadJsonState: 无可用备份时拒绝以空数据继续运行", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-storage-"));
  try {
    const file = path.join(dir, "gateway-hosts.json");
    await writeFile(file, "not-json", "utf8");
    await assert.rejects(
      () => loadJsonState(file, (raw) => (raw && typeof raw === "object" ? raw : null)),
      /没有可用备份/,
    );
    const entries = await readdir(dir);
    assert.ok(entries.some((name) => name.startsWith("gateway-hosts.json.corrupt-")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("JsonPersistQueue: 并发写入串行且保留最后一次快照", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-queue-"));
  try {
    const file = path.join(dir, "state.json");
    const queue = new JsonPersistQueue(file);
    const state = { n: 0 };
    const p1 = queue.persist(state);
    state.n = 1;
    const p2 = queue.persist(state);
    state.n = 2;
    const p3 = queue.persist(state);
    await Promise.all([p1, p2, p3]);
    const raw = JSON.parse(await readFile(file, "utf8")) as { n: number };
    assert.equal(raw.n, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
