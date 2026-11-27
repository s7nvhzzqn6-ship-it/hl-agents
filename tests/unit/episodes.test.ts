import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EpisodeStore } from "@hl/host";

test("episodes: append keeps occurredAt order and is idempotent by evidence", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-episodes-"));
  try {
    const store = new EpisodeStore(root);
    assert.deepEqual(await store.list("main"), []);

    await store.append("main", {
      topic: "项目 A",
      body: "先做方案",
      occurredAt: "2026-11-27T02:00:00.000Z",
      evidenceIds: ["msg-2"],
    });
    const first = await store.append("main", {
      topic: "项目 A",
      body: "周三改成做原型",
      occurredAt: "2026-11-27T01:00:00.000Z",
      evidenceIds: ["msg-1"],
    });
    assert.ok(first);

    const duplicate = await store.append("main", {
      body: "重复写入",
      occurredAt: "2026-11-27T03:00:00.000Z",
      evidenceIds: ["msg-1"],
    });
    assert.equal(duplicate, null);

    const list = await store.list("main");
    assert.deepEqual(list.map((episode) => episode.body), ["周三改成做原型", "先做方案"]);
    assert.equal(list[0]?.occurredAt, "2026-11-27T01:00:00.000Z");

    const file = store.filePath("main");
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    assert.equal(lines.length, 2);

    await writeFile(file, (await readFile(file, "utf8")) + "{bad\n", "utf8");
    assert.equal((await store.list("main")).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
