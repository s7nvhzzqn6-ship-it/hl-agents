import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EpisodeStore, isDailyEpisode, journalDateOf, normalizeJournalDate, recordDailyEpisode } from "../../packages/domain-memory/src/episodes.ts";

test("episodes: 每日记录按日期归档、同内容幂等且同一天允许多条", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-journal-"));
  try {
    const store = new EpisodeStore(root);
    assert.equal(normalizeJournalDate("2026-12-25", new Date("2026-12-25T10:00:00Z")), "2026-12-25");
    assert.equal(normalizeJournalDate(undefined, new Date(2026, 11, 25, 10)), "2026-12-25");
    assert.throws(() => normalizeJournalDate("2026-02-31"), /不是有效日期/);
    assert.throws(() => normalizeJournalDate("2026/12/25"), /YYYY-MM-DD/);

    const first = await recordDailyEpisode(store, "main", {
      date: "2026-12-25",
      title: "完成周报",
      text: "今天完成了周报，整理了预算。",
    });
    assert.equal(first.created, true);
    assert.equal(first.date, "2026-12-25");
    assert.equal(first.episode?.topic, "daily:2026-12-25");
    assert.match(first.episode?.body ?? "", /\*\*完成周报\*\*/);
    assert.match(first.episode?.evidenceIds[0] ?? "", /^daily-record:2026-12-25:/);
    assert.equal(isDailyEpisode(first.episode!), true);
    assert.equal(journalDateOf(first.episode!), "2026-12-25");

    const duplicate = await recordDailyEpisode(store, "main", {
      date: "2026-12-25",
      title: "完成周报",
      text: "今天完成了周报，整理了预算。",
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.episode?.id, first.episode?.id);
    assert.equal((await store.list("main")).length, 1);

    const second = await recordDailyEpisode(store, "main", {
      date: "2026-12-25",
      text: "晚上散步 30 分钟。",
    });
    assert.equal(second.created, true);
    assert.notEqual(second.episode?.id, first.episode?.id);
    assert.equal((await store.list("main")).length, 2);

    await assert.rejects(
      () => recordDailyEpisode(store, "main", { date: "2026-12-25", text: "   " }),
      /text 不能为空/,
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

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
