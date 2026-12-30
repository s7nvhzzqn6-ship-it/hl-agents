import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PrivateNotesStore } from "@hl/host";

test("private notes: 写入隔离、名称校验、密钥拦截与删除", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-notes-"));
  try {
    const store = new PrivateNotesStore(root);
    const written = await store.write("health", "playbook.md", "步骤 1\n步骤 2");
    assert.equal(written.name, "playbook.md");
    assert.ok(written.size > 0);
    assert.equal(await store.read("health", "playbook.md"), "步骤 1\n步骤 2");

    assert.deepEqual(await store.list("health"), [written]);
    assert.deepEqual(await store.list("other"), [], "笔记按 Bot 隔离");
    assert.equal(await store.read("other", "playbook.md"), null);

    await assert.rejects(
      () => store.write("health", "../escape.md", "x"),
      /invalid note name/,
    );
    await assert.rejects(() => store.write("health", "..", "x"), /invalid note name/);
    await assert.rejects(() => store.write("../health", "a.md", "x"), /invalid bot id/);
    await assert.rejects(() => store.write("health", "empty.md", "   "), /empty/);
    await assert.rejects(
      () => store.write("health", "big.md", "x".repeat(32 * 1024 + 1)),
      /exceeds/,
    );
    await assert.rejects(
      () => store.write("health", "secret.md", "密码：hunter2"),
      /password secret/,
    );

    assert.equal(await store.remove("health", "playbook.md"), true);
    assert.equal(await store.remove("health", "playbook.md"), false);
    assert.deepEqual(await store.list("health"), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
