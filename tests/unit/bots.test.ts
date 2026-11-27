import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BotRegistry } from "@hl/host";

test("bots: specialist profile persists and communication flags stay false", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-"));
  try {
    const registry = new BotRegistry(root);
    await registry.upsert({ id: "main", name: "主助手" });
    const sub = await registry.upsert({
      id: "health",
      name: "健康助手",
      kind: "sub",
      parentId: "main",
      purpose: "预约、体检与用药提醒",
      specialist: {
        domain: "health",
        capabilities: ["预约挂号", "体检安排"],
        tools: [{ name: "bash", purpose: "调用医院 CLI", sideEffects: "external" }],
        memoryScope: {
          readKeys: ["user.health", "user.profile"],
          writeKeys: ["user.health"],
          privateNotes: true,
        },
        mayWriteSharedFacts: false,
        mayContactUser: false,
        mayContactSpecialists: false,
      },
    });
    assert.equal(sub.kind, "sub");
    assert.equal(sub.parentId, "main");
    assert.equal(sub.specialist?.domain, "health");
    assert.deepEqual(sub.specialist?.capabilities, ["预约挂号", "体检安排"]);
    assert.deepEqual(sub.specialist?.memoryScope, {
      readKeys: ["user.health", "user.profile"],
      writeKeys: ["user.health"],
      privateNotes: true,
    });
    assert.equal(sub.specialist?.mayContactUser, false);
    assert.equal(sub.specialist?.mayContactSpecialists, false);

    const reloaded = await new BotRegistry(root).get("health");
    assert.deepEqual(reloaded?.specialist, sub.specialist);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bots: main ignores specialist block and raw escalation flags are normalized", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-"));
  try {
    await mkdir(path.join(root, "main"), { recursive: true });
    await writeFile(
      path.join(root, "main", "bot.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "main",
        name: "主助手",
        kind: "main",
        roleId: "principal",
        status: "active",
        specialist: { domain: "health", capabilities: ["越权"] },
      }),
      "utf8",
    );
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
        specialist: {
          domain: "health",
          capabilities: ["预约", "预约", 42],
          tools: [{ name: "bash", purpose: "x", sideEffects: "nonsense" }],
          memoryScope: {
            readKeys: ["user.health"],
            writeKeys: ["user.health", "user.calendar"],
            privateNotes: false,
          },
          mayWriteSharedFacts: true,
          mayContactUser: true,
          mayContactSpecialists: true,
        },
      }),
      "utf8",
    );

    const registry = new BotRegistry(root);
    const main = await registry.get("main");
    assert.equal(main?.specialist, undefined);

    const health = await registry.get("health");
    assert.deepEqual(health?.specialist, {
      domain: "health",
      capabilities: ["预约"],
      tools: [{ name: "bash", purpose: "x", sideEffects: "read" }],
      memoryScope: {
        readKeys: ["user.health"],
        writeKeys: ["user.health"],
        privateNotes: false,
      },
      mayWriteSharedFacts: true,
      mayContactUser: false,
      mayContactSpecialists: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bots: sub without specialist gets safe defaults", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-bots-"));
  try {
    const registry = new BotRegistry(root);
    const sub = await registry.upsert({ id: "misc", name: "杂务", kind: "sub", parentId: "main" });
    assert.deepEqual(sub.specialist, {
      domain: "general",
      capabilities: [],
      tools: [],
      memoryScope: { readKeys: [], writeKeys: [], privateNotes: true },
      mayWriteSharedFacts: false,
      mayContactUser: false,
      mayContactSpecialists: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
