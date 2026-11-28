import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  KnowledgeError,
  KnowledgeStore,
  SecretDetectedError,
  parseKnowledgeMarkdown,
  serializeKnowledgeMarkdown,
} from "@hl/host";

async function tempRoot(): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), "hl-knowledge-"));
}

test("knowledge: frontmatter round-trip preserves metadata and body", () => {
  const doc = parseKnowledgeMarkdown(
    [
      "---",
      "id: pitfalls/test",
      "title: 测试坑",
      "type: pitfall",
      "tags: [a, b]",
      "status: active",
      "confidence: high",
      "createdBy: user",
      "updatedBy: bot",
      "userEdited: true",
      "lockedByUser: true",
      "sourceTurns: [turn-1]",
      "sourceTools: [call-1]",
      "supersedes: []",
      "---",
      "",
      "## 结论",
      "",
      "结论正文",
    ].join("\n"),
  );
  assert.equal(doc.id, "pitfalls/test");
  assert.equal(doc.title, "测试坑");
  assert.deepEqual(doc.tags, ["a", "b"]);
  assert.equal(doc.lockedByUser, true);
  assert.equal(doc.body.includes("结论正文"), true);

  const raw = serializeKnowledgeMarkdown(doc);
  const again = parseKnowledgeMarkdown(raw);
  assert.deepEqual(again, doc);
});

test("knowledge: store isolates bots, searches, archives and exports", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await store.ensure("main");
    const created = await store.write("main", {
      title: "Postgres 连接池坑",
      type: "pitfall",
      tags: ["postgres", "pool"],
      body: "## 结论\n\n连接数超过限制时会报 too many clients。",
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    assert.match(created.id, /^pitfalls\/postgres/);

    const read = await store.read("main", created.id);
    assert.equal(read?.title, "Postgres 连接池坑");
    assert.deepEqual(read?.tags, ["postgres", "pool"]);

    const hits = await store.search("main", "postgres");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, created.id);

    const appended = await store.write("main", {
      id: created.id,
      title: created.title,
      type: created.type,
      body: "把 max 改到 20 后恢复。",
      mode: "append",
      actor: "bot",
    });
    assert.match(appended.body, /## 更新记录/);
    assert.match(appended.body, /max 改到 20/);

    const locked = await store.write("main", {
      id: created.id,
      title: created.title,
      type: created.type,
      body: appended.body,
      mode: "replace",
      actor: "user",
      lockedByUser: true,
    });
    assert.equal(locked.lockedByUser, true);
    await assert.rejects(
      () =>
        store.write("main", {
          id: created.id,
          title: created.title,
          type: created.type,
          body: "bot 想覆盖",
          mode: "append",
          actor: "bot",
        }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "LOCKED",
    );

    const archive = await store.export("main", "md", created.id);
    assert.equal(archive.contentType.startsWith("text/markdown"), true);
    assert.match(archive.data.toString("utf8"), /id: pitfalls\//);

    await store.archive("main", created.id);
    assert.equal((await store.search("main", "postgres")).length, 0);
    const archivedId = created.id.replace("pitfalls/", "_archive/");
    assert.equal((await store.read("main", archivedId))?.status, "archived");

    const zip = await store.export("main", "zip");
    assert.equal(zip.data.subarray(0, 2).toString("utf8"), "PK");

    const other = await store.view("other");
    assert.equal(other.summary.total, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("knowledge: rejects secrets without writing a document", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await store.ensure("main");
    await assert.rejects(
      () =>
        store.write("main", {
          title: "API key 记录",
          type: "tool",
          body: "用 sk-abcdefghijklmnopqrst 调用接口",
          mode: "create",
          actor: "bot",
        }),
      (error: unknown) => error instanceof SecretDetectedError,
    );
    const view = await store.view("main");
    assert.equal(view.summary.total, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
