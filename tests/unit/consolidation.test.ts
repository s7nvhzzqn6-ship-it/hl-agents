import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConsolidationStore } from "@hl/host";

test("consolidation queue: keeps order, removes only processed items, ignores corrupt lines", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-consolidation-"));
  try {
    const store = new ConsolidationStore(root);
    assert.deepEqual(await store.list("main"), []);

    const first = await store.enqueue("main", {
      type: "turn",
      payload: { userContent: "先做方案", userMessageId: "msg-1" },
    });
    const second = await store.enqueue("main", {
      type: "remember",
      payload: { userText: "记住我做产品", userMessageId: "msg-2" },
    });

    let items = await store.list("main");
    assert.deepEqual(items.map((item) => item.type), ["turn", "remember"]);
    assert.equal(items[0]?.id, first.id);
    assert.equal(items[1]?.id, second.id);

    await store.remove("main", [first.id]);
    items = await store.list("main");
    assert.deepEqual(items.map((item) => item.id), [second.id]);

    const third = await store.enqueue("main", {
      type: "turn",
      payload: { userContent: "后来做原型", userMessageId: "msg-3" },
    });
    await store.remove("main", [second.id]);
    items = await store.list("main");
    assert.deepEqual(items.map((item) => item.id), [third.id]);

    const file = store.filePath("main");
    assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 1);
    await writeFile(file, (await readFile(file, "utf8")) + "{bad\n", "utf8");
    assert.equal((await store.list("main")).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
