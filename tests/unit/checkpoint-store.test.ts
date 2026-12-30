import { test } from "vitest";
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { CheckpointStore } from "../../packages/harness/src/checkpoint/store.ts";
import { LocalWorkspaceFs } from "../../packages/harness/src/remote/local.ts";

async function tmp(): Promise<{ root: string; ws: string; data: string }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "hl-cp-"));
  const ws = path.join(root, "workspace");
  const data = path.join(root, "data");
  await fsp.mkdir(ws, { recursive: true });
  await fsp.mkdir(data, { recursive: true });
  return { root, ws, data };
}
function store(ws: string, data: string): CheckpointStore {
  return new CheckpointStore({ dataDir: data, fs: new LocalWorkspaceFs(), workspaceRoot: ws });
}
const BOT = "main";

test("checkpoint: 快照与恢复往返（本地工作区）", async () => {
  const { root, ws, data } = await tmp();
  try {
    await fsp.writeFile(path.join(ws, "a.txt"), "hello", "utf8");
    await fsp.mkdir(path.join(ws, "sub"));
    await fsp.writeFile(path.join(ws, "sub", "b.txt"), "world", "utf8");
    const s = store(ws, data);
    const cp = await s.create(BOT, 3);
    assert.equal(cp.fileCount, 2);
    assert.equal(cp.turnIndex, 3);
    assert.equal(cp.remote, false);
    assert.equal((await s.list(BOT)).length, 1);
    await fsp.writeFile(path.join(ws, "a.txt"), "changed", "utf8");
    await fsp.rm(path.join(ws, "sub", "b.txt"));
    const result = await s.restore(BOT, cp.id);
    assert.equal(result.ok, true);
    assert.equal(result.restoredFiles, 2);
    assert.equal(await fsp.readFile(path.join(ws, "a.txt"), "utf8"), "hello");
    assert.equal(await fsp.readFile(path.join(ws, "sub", "b.txt"), "utf8"), "world");
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

test("checkpoint: 敏感文件被跳过、普通文件内容脱敏", async () => {
  const { root, ws, data } = await tmp();
  try {
    await fsp.writeFile(path.join(ws, ".env"), "API_KEY=sk-abcdefghijklmnopqrstuvwxyz", "utf8");
    await fsp.writeFile(path.join(ws, "notes.txt"), "key sk-abcdefghijklmnopqrstuvwxyz end", "utf8");
    await fsp.mkdir(path.join(ws, "vault"));
    await fsp.writeFile(path.join(ws, "vault", "secret.txt"), "top secret", "utf8");
    const s = store(ws, data);
    const cp = await s.create(BOT, 1);
    assert.equal(cp.fileCount, 1);
    const restored = await s.restore(BOT, cp.id);
    assert.equal(restored.ok, true);
    const content = await fsp.readFile(path.join(ws, "notes.txt"), "utf8");
    assert.ok(!content.includes("sk-abcdefghijklmnopqrstuvwxyz"));
    assert.ok(content.includes("[REDACTED]"));
    assert.equal(await fsp.readFile(path.join(ws, ".env"), "utf8"), "API_KEY=sk-abcdefghijklmnopqrstuvwxyz");
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

test("checkpoint: 旧版本/损坏 manifest 被 normalize 跳过", async () => {
  const { root, ws, data } = await tmp();
  try {
    const s = store(ws, data);
    const cp = await s.create(BOT, 1, "manual");
    const manifestPath = path.join(data, "checkpoints", BOT, cp.id, "manifest.json");
    const parsed = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    parsed.schemaVersion = 99;
    await fsp.writeFile(manifestPath, JSON.stringify(parsed), "utf8");
    assert.equal((await s.list(BOT)).length, 0);
    const result = await s.restore(BOT, cp.id);
    assert.equal(result.ok, false);
    assert.equal(result.turnIndex, -1);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

test("checkpoint: 恢复不删除快照后新增的文件", async () => {
  const { root, ws, data } = await tmp();
  try {
    await fsp.writeFile(path.join(ws, "a.txt"), "v1", "utf8");
    const s = store(ws, data);
    const cp = await s.create(BOT, 1);
    await fsp.writeFile(path.join(ws, "new.txt"), "new", "utf8");
    await s.restore(BOT, cp.id);
    assert.equal(await fsp.readFile(path.join(ws, "new.txt"), "utf8"), "new");
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});