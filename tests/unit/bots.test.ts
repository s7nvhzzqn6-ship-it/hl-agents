import { test } from "vitest";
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

test("bots: status 可通过 setStatus 更新并持久化，upsert 不覆盖", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-status-"));
  try {
    const registry = new BotRegistry(root);
    await registry.upsert({ id: "worker", name: "工作者" });
    assert.equal((await registry.get("worker"))?.status, "active");

    await registry.setStatus("worker", "retired");
    const reloaded = await new BotRegistry(root).get("worker");
    assert.equal(reloaded?.status, "retired");

    // 改名等常规 upsert 不应把归档状态冲掉
    await registry.upsert({ id: "worker", name: "新名字" });
    assert.equal((await registry.get("worker"))?.status, "retired");
    assert.equal((await registry.get("worker"))?.name, "新名字");

    await registry.setStatus("worker", "active");
    assert.equal((await registry.get("worker"))?.status, "active");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bots: remove 删除整个 Bot 目录，且拒绝非法 id", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-remove-"));
  try {
    const registry = new BotRegistry(root);
    await registry.upsert({ id: "temp", name: "临时" });
    await registry.writeSoul("temp", "# 人格");
    assert.equal((await registry.get("temp"))?.status, "active");

    assert.equal(await registry.remove("temp"), true);
    assert.equal(await registry.get("temp"), null);
    // 重复删除幂等
    assert.equal(await registry.remove("temp"), false);
    // 路径穿越 id 被拒绝
    await assert.rejects(() => registry.remove("../main"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bots: specialties 规范化、持久化并且可清空", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-specialties-"));
  try {
    const registry = new BotRegistry(root);
    const created = await registry.upsert({
      id: "dev",
      name: "开发助手",
      purpose: "编码与调试",
      specialties: [" 代码调试 ", "资料检索", "代码调试", "", "a".repeat(40)],
    });
    assert.deepEqual(created.specialties, [
      "代码调试",
      "资料检索",
      "a".repeat(24),
    ]);

    const reloaded = await new BotRegistry(root).get("dev");
    assert.deepEqual(reloaded?.specialties, created.specialties);

    // 常规 upsert（改名）不应丢失专长
    await registry.upsert({ id: "dev", name: "开发" });
    assert.deepEqual((await registry.get("dev"))?.specialties, created.specialties);

    // setSpecialties 覆盖并去重、上限 8 个
    const replaced = await registry.setSpecialties("dev", [
      "A1", "a1", "B2", "C3", "D4", "E5", "F6", "G7", "H8", "I9",
    ]);
    assert.deepEqual(replaced.specialties, ["A1", "B2", "C3", "D4", "E5", "F6", "G7", "H8"]);

    // 传空数组清空标签，且持久化后不残留旧值
    await registry.setSpecialties("dev", []);
    const cleared = await new BotRegistry(root).get("dev");
    assert.equal(cleared?.specialties, undefined);
    assert.equal(cleared?.purpose, "编码与调试");

    // 非数组拒绝
    await assert.rejects(
      () => registry.setSpecialties("dev", "代码" as unknown as string[]),
      /specialties must be an array of strings/,
    );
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
