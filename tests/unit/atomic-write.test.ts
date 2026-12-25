import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { atomicWriteJson } from "@hl/harness";

test("atomicWriteJson: 并发读取时写入不因 Windows rename 占用而失败", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-atomic-write-"));
  const file = path.join(dir, "data.json");
  try {
    await atomicWriteJson(file, { n: 0 });
    let stop = false;
    const reader = (async () => {
      while (!stop) {
        const text = await readFile(file, "utf8");
        assert.doesNotThrow(() => JSON.parse(text));
      }
    })();
    for (let i = 1; i <= 200; i += 1) {
      await atomicWriteJson(file, { n: i });
    }
    stop = true;
    await reader;
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { n: 200 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
