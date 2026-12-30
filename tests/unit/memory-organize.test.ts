import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  EpisodeStore,
  FactStore,
  MemoryCategoryStore,
  MemoryHistoryStore,
  buildMemoryTimeline,
  buildTidyMessages,
  categoryForFactKey,
  defaultCategories,
  historyRowView,
  normalizeCategories,
  parseTidyOps,
  tidyCandidates,
} from "../../packages/domain-memory/src/index.ts";

test("memory: categories seed, normalize and persist", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-mem-cat-"));
  try {
    const store = new MemoryCategoryStore(root);
    const seeded = await store.list("main");
    assert.ok(seeded.some((category) => category.id === "work"));
    assert.equal(seeded.at(-1)?.id, "uncategorized");
    assert.equal(categoryForFactKey("contact.mom"), "people");
    assert.equal(categoryForFactKey("user.job"), "profile");

    const normalized = normalizeCategories([
      { id: "a", name: "工作", color: "#10b981" },
      { id: "b", name: "工作", color: "bad" },
      { id: "uncategorized", name: "试图覆盖未分类" },
    ]);
    assert.equal(normalized.filter((category) => category.name === "工作").length, 1);
    assert.equal(normalized.at(-1)?.id, "uncategorized");

    const saved = await store.save("main", [
      { id: "work2", name: "项目", color: "#6366f1", order: 0 },
    ]);
    assert.equal(saved[0]?.name, "项目");
    const loaded = await store.list("main");
    assert.equal(loaded[0]?.id, "work2");
    assert.equal(loaded.at(-1)?.id, "uncategorized");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("memory: episodes fold revisions by id and keep existing append behavior", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-mem-ep-"));
  try {
    const store = new EpisodeStore(root);
    const created = await store.append("main", {
      body: "周五复盘",
      occurredAt: "2026-12-20T02:00:00.000Z",
      evidenceIds: ["msg-1"],
    });
    assert.ok(created);
    assert.equal(created?.tidyState, "pending");
    assert.equal(created?.status, "active");

    const updated = await store.update("main", created!.id, {
      title: "周复盘",
      summary: "完成了周复盘",
      body: "完成了周复盘，并整理了 compat 计划",
      categoryId: "work",
      tidyState: "done",
    });
    assert.equal(updated?.revision, 2);
    const list = await store.list("main");
    assert.equal(list.length, 1);
    assert.equal(list[0]?.title, "周复盘");
    assert.equal(list[0]?.categoryId, "work");
    assert.equal(list[0]?.evidenceIds[0], "msg-1");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("memory: fact metadata patch does not supersede or reset validFrom", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-mem-fact-"));
  try {
    const store = new FactStore(root);
    const first = await store.record("main", {
      key: "user.job",
      body: "产品经理",
      source: "user_explicit",
      evidenceIds: ["msg-1"],
      validFrom: "2026-01-01",
    });
    const patched = await store.patchMeta("main", first.fact.id, {
      categoryId: "work",
      locked: false,
    });
    assert.equal(patched?.id, first.fact.id);
    assert.equal(patched?.categoryId, "work");
    assert.equal(patched?.locked, false);
    assert.equal(patched?.validFrom, "2026-01-01");
    const all = await store.list("main");
    assert.equal(all.length, 1);
    assert.equal(all[0]?.status, "active");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("memory: timeline merges facts, episodes and journal and paginates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-mem-tl-"));
  try {
    const facts = new FactStore(root);
    const episodes = new EpisodeStore(root);
    const categories = defaultCategories();
    const fact = await facts.record("main", {
      key: "user.job",
      body: "产品经理",
      source: "user_explicit",
      evidenceIds: ["msg-1"],
      observedAt: "2026-12-21T08:00:00.000Z",
      categoryId: "profile",
    });
    await episodes.append("main", {
      title: "讨论发布",
      summary: "讨论了发布计划",
      body: "详细讨论发布计划",
      occurredAt: "2026-12-21T09:00:00.000Z",
      evidenceIds: ["msg-2"],
      categoryId: "work",
    });
    await episodes.append("main", {
      topic: "daily:2026-12-21",
      kind: "journal",
      title: "散步",
      body: "**散步**\n\n晚上散步 30 分钟",
      occurredAt: "2026-12-21T12:00:00.000Z",
      evidenceIds: ["daily-record:2026-12-21:x"],
      categoryId: "events",
      locked: true,
      tidyState: "done",
    });
    const view = buildMemoryTimeline(
      { facts: await facts.list("main"), episodes: await episodes.list("main"), categories },
      { limit: 2 },
    );
    assert.equal(view.total, 3);
    assert.equal(view.items.length, 2);
    assert.ok(view.nextCursor);
    const next = buildMemoryTimeline(
      { facts: await facts.list("main"), episodes: await episodes.list("main"), categories },
      { limit: 2, cursor: view.nextCursor ?? undefined },
    );
    assert.equal(next.items.length, 1);
    assert.equal(next.nextCursor, null);
    assert.equal(next.items[0]?.kind, "fact");
    assert.equal(next.items[0]?.day, "2026-12-21");

    const onlyJournal = buildMemoryTimeline(
      { facts: await facts.list("main"), episodes: await episodes.list("main"), categories },
      { kind: "journal" },
    );
    assert.equal(onlyJournal.total, 1);
    assert.equal(onlyJournal.items[0]?.title, "散步");
    const searched = buildMemoryTimeline(
      { facts: await facts.list("main"), episodes: await episodes.list("main"), categories },
      { query: "发布" },
    );
    assert.equal(searched.total, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("memory: tidy prompt only includes candidates and parses ops", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-mem-tidy-"));
  try {
    const episodes = new EpisodeStore(root);
    const fresh = await episodes.append("main", {
      body: "下周三去上海出差",
      occurredAt: "2026-12-21T09:00:00.000Z",
      evidenceIds: ["msg-1"],
    });
    await episodes.append("main", {
      body: "昨天已整理的旧事",
      occurredAt: "2026-12-20T09:00:00.000Z",
      evidenceIds: ["msg-2"],
      tidyState: "done",
    });
    const candidates = tidyCandidates(await episodes.list("main"));
    assert.deepEqual(candidates.map((episode) => episode.id), [fresh?.id]);
    const messages = buildTidyMessages({
      pending: candidates,
      facts: [],
      categories: defaultCategories(),
      today: "2026-12-21",
    });
    assert.match(messages[0]!.content, /只输出 JSON/);
    assert.match(messages[1]!.content, /下周三去上海出差/);
    assert.doesNotMatch(messages[1]!.content, /昨天已整理的旧事/);
    const ops = parseTidyOps(
      '```json\n{"ops":[{"op":"episode_summarize","id":"ep-1","title":"出差","summary":"下周去上海出差","category":"work"},{"op":"category_add","name":"行程"}]}\n```',
    );
    assert.equal(ops.length, 2);
    assert.equal(ops[0]?.title, "出差");
    assert.equal(ops[1]?.name, "行程");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("memory: history rows persist, patch undone and map to views", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-mem-hist-"));
  try {
    const store = new MemoryHistoryStore(root);
    const row = await store.append("main", {
      actor: "user",
      summary: "修改记忆",
      changes: [
        {
          entity: "fact",
          id: "fact-1",
          action: "update",
          before: { body: "旧" },
          after: { body: "新" },
          summary: "正文更新",
          beforeText: "旧",
          afterText: "新",
        },
      ],
    });
    const patchRow = await store.append("main", {
      actor: "undo",
      summary: "撤销：修改记忆",
      changes: [],
      undoOf: row.id,
    });
    await store.patch("main", row.id, { undoneBy: patchRow.id });
    const listed = await store.list("main");
    assert.equal(listed.length, 2);
    const original = listed.find((entry) => entry.id === row.id)!;
    const view = historyRowView(original);
    assert.equal(view.undone, true);
    assert.equal(view.changes[0]?.beforeText, "旧");
    assert.equal(view.changes[0]?.afterText, "新");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
});
