import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve("scripts/restore-gateway-backup.mjs");

test("restore-gateway-backup: 校验 sha256 后恢复，并保留恢复前副本", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-restore-"));
  try {
    const dataDir = path.join(dir, "data");
    const backupId = "2026-01-01T00-00-00-000Z";
    const backupDir = path.join(dataDir, "backups", backupId);
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(dataDir, "gateway-social.json"), JSON.stringify({ old: true }), "utf8");
    const restoredData = Buffer.from(JSON.stringify({ friendships: [{ id: "f1" }] }), "utf8");
    await writeFile(path.join(backupDir, "gateway-social.json"), restoredData);
    await writeFile(
      path.join(backupDir, "manifest.json"),
      JSON.stringify({
        id: backupId,
        createdAt: "2026-01-01T00:00:00.000Z",
        reason: "manual",
        files: ["gateway-social.json"],
        entries: [
          {
            name: "gateway-social.json",
            size: restoredData.length,
            sha256: createHash("sha256").update(restoredData).digest("hex"),
          },
        ],
      }),
      "utf8",
    );

    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, "--data-dir", dataDir, "--backup", "latest"], {
      cwd: process.cwd(),
    });
    assert.match(stdout, /已从备份/);
    const restored = JSON.parse(await readFile(path.join(dataDir, "gateway-social.json"), "utf8"));
    assert.equal(restored.friendships[0].id, "f1");
    const entries = await readdir(dataDir);
    const safety = entries.find((name) => name.startsWith("pre-restore-"));
    assert.ok(safety);
    const previous = JSON.parse(await readFile(path.join(dataDir, safety, "gateway-social.json"), "utf8"));
    assert.equal(previous.old, true);

    // 篡改备份后应拒绝恢复
    const wrong = Buffer.from(JSON.stringify({ friendships: [] }), "utf8");
    await writeFile(path.join(backupDir, "gateway-social.json"), wrong);
    await assert.rejects(
      () => execFileAsync(process.execPath, [SCRIPT, "--data-dir", dataDir, "--backup", backupId], { cwd: process.cwd() }),
      /备份文件校验失败/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore-gateway-backup: latest 跳过缺少 manifest 的不完整备份目录", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gw-restore-latest-"));
  try {
    const dataDir = path.join(dir, "data");
    const validId = "2026-01-01T00-00-00-000Z";
    const validDir = path.join(dataDir, "backups", validId);
    await mkdir(validDir, { recursive: true });
    const restoredData = Buffer.from(JSON.stringify({ ok: true }), "utf8");
    await writeFile(path.join(validDir, "gateway-social.json"), restoredData);
    await writeFile(
      path.join(validDir, "manifest.json"),
      JSON.stringify({
        id: validId,
        createdAt: "2026-01-01T00:00:00.000Z",
        reason: "manual",
        files: ["gateway-social.json"],
        entries: [
          {
            name: "gateway-social.json",
            size: restoredData.length,
            sha256: createHash("sha256").update(restoredData).digest("hex"),
          },
        ],
      }),
      "utf8",
    );
    // 更新的目录是备份中断留下的空目录（没有 manifest）
    await mkdir(path.join(dataDir, "backups", "2026-01-02T00-00-00-000Z"), { recursive: true });

    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, "--data-dir", dataDir, "--backup", "latest"], {
      cwd: process.cwd(),
    });
    assert.match(stdout, new RegExp(`已从备份 ${validId}`));
    const restored = JSON.parse(await readFile(path.join(dataDir, "gateway-social.json"), "utf8"));
    assert.equal(restored.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
