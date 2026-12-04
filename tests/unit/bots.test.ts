import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BotRegistry } from "@hl/host";

test("bots: group persists across reload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-"));
  try {
    const registry = new BotRegistry(root);
    await registry.upsert({ id: "main", name: "主助手" });
    const worker = await registry.upsert({
      id: "health",
      name: "健康助手",
      group: "生活",
    });
    assert.equal(worker.group, "生活");

    await registry.setGroup("health", "健康");
    const reloaded = await new BotRegistry(root).get("health");
    assert.equal(reloaded?.name, "健康助手");
    assert.equal(reloaded?.group, "健康");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bots: legacy sub and specialist fields are ignored", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-"));
  try {
    await mkdir(path.join(root, "health"), { recursive: true });
    await writeFile(
      path.join(root, "health", "bot.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "health",
        name: "健康助手",
        kind: "sub",
        parentId: "main",
        roleId: "specialist",
        status: "active",
        specialist: { domain: "health", capabilities: ["预约"] },
      }),
      "utf8",
    );

    const legacy = await new BotRegistry(root).get("health");
    assert.equal(legacy?.name, "健康助手");
    assert.equal(legacy?.group, undefined);
    assert.ok(!("kind" in (legacy ?? {})));
    assert.ok(!("specialist" in (legacy ?? {})));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
