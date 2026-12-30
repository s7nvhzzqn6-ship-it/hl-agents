import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyPendingRestore, createBackup, stageRestore } from "@hl/host";

test("backup: exports web/bots/skills and applies on next start", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-backup-"));
  try {
    const dataDir = path.join(root, "web");
    const botsDir = path.join(root, "bots");
    const skillsDir = path.join(root, "skills");
    await mkdir(path.join(dataDir, "vault"), { recursive: true });
    await mkdir(path.join(botsDir, "main"), { recursive: true });
    await mkdir(path.join(skillsDir, "installed", "demo"), { recursive: true });
    await writeFile(path.join(dataDir, "settings.json"), '{"model":"x"}', "utf8");
    await writeFile(path.join(dataDir, "admin-token"), "do-not-backup", "utf8");
    await writeFile(path.join(botsDir, "main", "SOUL.md"), "# soul", "utf8");
    await writeFile(path.join(skillsDir, "installed", "demo", "SKILL.md"), "# skill", "utf8");

    const bundle = await createBackup({ dataDir, botsDir, skillsDir });
    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.files.some((file) => file.path === "admin-token"), false);

    const target = path.join(root, "target");
    const targetRoots = {
      dataDir: path.join(target, "web"),
      botsDir: path.join(target, "bots"),
      skillsDir: path.join(target, "skills"),
    };
    await stageRestore(bundle, targetRoots);
    assert.equal(await applyPendingRestore(targetRoots), true);
    assert.equal(
      await readFile(path.join(targetRoots.botsDir, "main", "SOUL.md"), "utf8"),
      "# soul",
    );
    assert.equal(
      await readFile(path.join(targetRoots.skillsDir, "installed", "demo", "SKILL.md"), "utf8"),
      "# skill",
    );
    assert.equal(await applyPendingRestore(targetRoots), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("backup: rejects path traversal", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-backup-bad-"));
  try {
    const roots = {
      dataDir: path.join(root, "web"),
      botsDir: path.join(root, "bots"),
      skillsDir: path.join(root, "skills"),
    };
    await assert.rejects(
      stageRestore(
        {
          schemaVersion: 1,
          createdAt: new Date().toISOString(),
          files: [{ root: "web", path: "../escape.txt", data: "" }],
        },
        roots,
      ),
      /escapes root/,
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
