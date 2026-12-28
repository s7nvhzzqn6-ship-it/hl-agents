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
    // Windows 的 rename 替换目标时可能短暂出现 ENOENT/EBUSY；读方按真实使用方式重试，
    // 但任何成功读到的内容都必须是完整 JSON（不能读到半截文件）。
    const reader = (async () => {
      while (!stop) {
        try {
          const text = await readFile(file, "utf8");
          assert.doesNotThrow(() => JSON.parse(text));
          await new Promise((resolve) => setTimeout(resolve, 1));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== "ENOENT" && code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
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
