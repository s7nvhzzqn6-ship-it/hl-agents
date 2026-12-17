import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  KnowledgeError,
  KnowledgeStore,
  RetrievalCache,
  SecretDetectedError,
  parseKnowledgeMarkdown,
  serializeKnowledgeMarkdown,
} from "@hl/host";
import { knowledgeTools } from "../../packages/host/src/manager/tools/knowledge-tools.ts";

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

test("knowledge: nested folders, hard delete and maintenance suggestions", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await store.ensure("main");
    const folder = await store.createFolder("main", "pitfalls/deepseek");
    assert.equal(folder.path, "deepseek");

    const doc = await store.write("main", {
      id: "pitfalls/deepseek/stream-abort",
      title: "DeepSeek 中止流后不要复用 runtime",
      type: "pitfall",
      tags: ["deepseek", "sse"],
      body: "## 结论\n\n中止后必须重建 runtime，否则未消费的流事件会污染下一轮上下文。",
      mode: "create",
      actor: "user",
      status: "active",
      confidence: "high",
    });
    assert.equal(doc.id, "pitfalls/deepseek/stream-abort");
    const view = await store.view("main");
    assert.equal(view.folders.some((item) => item.id === "pitfalls/deepseek"), true);
    assert.match(view.index, /deepseek/);

    const moved = await store.moveDoc("main", doc.id, "pitfalls/other");
    assert.equal(moved.id, "pitfalls/other/stream-abort");
    assert.equal(await store.archive("main", moved.id), true);
    assert.equal((await store.read("main", "_archive/other/stream-abort"))?.status, "archived");
    assert.equal(await store.restore("main", "_archive/other/stream-abort"), true);
    assert.equal((await store.read("main", moved.id))?.status, "active");

    const fragment = await store.write("main", {
      title: "临时碎片",
      type: "tool",
      body: "短内容",
      mode: "create",
      actor: "user",
    });
    assert.equal(await store.delete("main", fragment.id), true);
    assert.equal(await store.read("main", fragment.id), null);

    const first = await store.write("main", {
      title: "连接超时排查",
      type: "runbook",
      tags: ["timeout", "network"],
      body: "## 做法\n\n先检查网络连通性，再看连接池超时配置，最后重试并验证。",
      mode: "create",
      actor: "user",
      status: "active",
    });
    const second = await store.write("main", {
      title: "连接超时排查（重复）",
      type: "runbook",
      tags: ["timeout", "network"],
      body: "## 做法\n\n先检查网络连通性，再看连接池超时配置，最后重试并验证结果。",
      mode: "create",
      actor: "user",
      status: "active",
    });
    const suggestions = await store.maintenance("main");
    const duplicate = suggestions.find((item) => item.kind === "duplicate");
    assert.ok(duplicate, "expected a duplicate suggestion");
    const applied = await store.applySuggestion("main", duplicate!.id, "merge");
    assert.ok(applied.docId);
    assert.equal(applied.affected, 2);
    assert.equal((await store.read("main", applied.docId!))?.status, "draft");
    assert.equal((await store.read("main", first.id.replace("runbooks/", "_archive/")))?.status, "archived");
    assert.equal((await store.read("main", second.id.replace("runbooks/", "_archive/")))?.status, "archived");

    await assert.rejects(
      () => store.createFolder("main", "pitfalls/../bad"),
      (error: unknown) => error instanceof KnowledgeError && error.code === "INVALID_FOLDER",
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("knowledge: moves a folder and rewrites nested document ids", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await store.ensure("main");
    await store.createFolder("main", "tools/ci");
    await store.createFolder("main", "tools/other");
    const doc = await store.write("main", {
      id: "tools/ci/playwright",
      title: "Playwright CI 参数",
      type: "tool",
      body: "## 结论\n\nCI 里需要加 --reporter=line。",
      mode: "create",
      actor: "user",
      status: "active",
    });
    const moved = await store.moveFolder("main", "tools/ci", "tools/other");
    assert.equal(moved.id, "tools/other/ci");
    assert.equal((await store.read("main", "tools/ci/playwright")), null);
    const next = await store.read("main", "tools/other/ci/playwright");
    assert.equal(next?.id, "tools/other/ci/playwright");
    assert.equal(next?.title, doc.title);
    const renamed = await store.renameDoc("main", "tools/other/ci/playwright", "Playwright CI 运行参数");
    assert.equal(renamed.title, "Playwright CI 运行参数");
    assert.match(renamed.id, /^tools\/other\/ci\/playwright-ci/);
    assert.equal((await store.read("main", "tools/other/ci/playwright")), null);
    const renamedFolder = await store.moveFolder("main", "tools/other/ci", "tools/other", "ci-notes");
    assert.equal(renamedFolder.id, "tools/other/ci-notes");
    assert.equal((await store.read("main", "tools/other/ci-notes/" + renamed.id.split("/").pop()))?.title, "Playwright CI 运行参数");
    await assert.rejects(
      () => store.moveFolder("main", "tools/other", "tools/other/ci"),
      (error: unknown) => error instanceof KnowledgeError && error.code === "INVALID_FOLDER",
    );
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

test("knowledge: 并发 ensure 只初始化一次并写入完成标记", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await Promise.all([
      store.ensure("main"),
      store.ensure("main"),
      store.view("main"),
      store.maintenance("main"),
    ]);
    const marker = await readFile(path.join(store.dir("main"), ".git", "hl-initialized"), "utf8");
    assert.equal(marker, "ok\n");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("knowledge: 启用 embedding 后按语义相似度排序并缓存向量", async () => {
  const root = await tempRoot();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
    const data = (body.input ?? []).map((text) => ({
      embedding: /connection|pool|连接/i.test(text) ? [1, 0] : [0, 1],
    }));
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  try {
    const store = new KnowledgeStore(root, {
      embedding: { apiKey: "test-key", baseUrl: "http://embedding.test" },
    });
    await store.ensure("main");
    const db = await store.write("main", {
      title: "数据库连接池",
      type: "pitfall",
      tags: ["db"],
      body: "连接数超过限制时会报 too many clients。",
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    await store.write("main", {
      title: "按钮样式",
      type: "concept",
      tags: ["ui"],
      body: "主色调使用橙色。",
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });

    const hits = await store.search("main", "connection pool");
    assert.equal(hits[0]?.id, db.id, "语义命中应排在关键词未命中的文档之前");
    const cachePath = path.join(store.dir("main"), ".hl-embeddings", "cache.json");
    const cache = JSON.parse(await readFile(cachePath, "utf8")) as {
      docs: Record<string, { chunks: Array<{ embedding: number[] }> }>;
    };
    assert.ok(cache.docs[db.id]?.chunks.length);

    const before = calls;
    await store.search("main", "connection pool");
    assert.equal(calls, before, "重复查询应命中查询向量缓存，文档向量也不重算");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("knowledge: 正文命中权重提高，换个说法也能搜到自动经验", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await store.write("main", {
      title: "一条经验",
      type: "pitfall",
      tags: ["auto", "learned"],
      // 标题不含关键词，只在正文出现工具名；旧权重 2 分时分类分数偏低
      body: "调用 bash 工具时 cwd 参数被单引号包裹导致 $HOME 不展开，改用绝对路径。",
      mode: "create",
      actor: "bot",
      status: "draft",
      confidence: "medium",
    });
    const hits = await store.search("main", "bash cwd 单引号");
    // 每个词正文命中 +4，三个词共 12 分，足以越过自动召回门槛
    assert.ok(hits[0] && hits[0].score >= 3, "正文关键词命中应拿到足以召回的分数");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("knowledge: autoArchiveStaleDrafts 只归档陈旧的自动草稿，保留用户文档与生效文档", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    // 陈旧的自动 draft（days=0 视为已过期）
    const stale = await store.write("main", {
      title: "陈旧自动草稿",
      type: "pitfall",
      tags: ["auto", "learned"],
      body: "## 现象\n旧坑\n\n## 正确做法\n旧做法",
      mode: "create",
      actor: "bot",
      status: "draft",
      confidence: "medium",
    });
    // 用户手写 draft：永不自动归档
    const userDoc = await store.write("main", {
      title: "用户草稿",
      type: "pitfall",
      tags: [],
      body: "## 现象\n用户内容\n\n## 正确做法\n用户做法",
      mode: "create",
      actor: "user",
      status: "draft",
      confidence: "medium",
    });
    // 已生效的自动文档：转正后不再动
    const active = await store.write("main", {
      title: "生效自动文档",
      type: "runbook",
      tags: ["auto", "learned"],
      body: "## 触发条件\na\n\n## 前置检查\nb\n\n## 步骤\nc\n\n## 验证\nd\n\n## 已知坑\ne",
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });

    const archived = await store.autoArchiveStaleDrafts("main", { days: 0, max: 5 });
    assert.deepEqual(archived, [stale.id], "只归档陈旧的自动草稿");
    assert.equal((await store.read("main", userDoc.id))?.status, "draft", "用户文档不受影响");
    assert.equal((await store.read("main", active.id))?.status, "active", "生效文档不受影响");
    // 归档是软删除：进入 _archive 且状态为 archived，可 restore
    const archivedId = `_archive${stale.id.slice(stale.id.indexOf("/"))}`;
    const archivedDoc = await store.read("main", archivedId);
    assert.equal(archivedDoc?.status, "archived", "归档文档保留且状态为 archived，可回滚");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("knowledge: 容量上限按 UTF-8 字节统计，而非字符数", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root, { limits: { maxTotalBytes: 100 } });
    await store.write("main", {
      title: "中文样例",
      type: "pitfall",
      body: "中文中文中文中文", // 8 字符 / 24 字节
      mode: "create",
      actor: "bot",
    });
    await assert.rejects(
      store.write("main", {
        title: "超大中文",
        type: "pitfall",
        body: "中文".repeat(20), // 40 字符 / 120 字节；字符数累加仍远低于 100
        mode: "create",
        actor: "bot",
      }),
      (error) => error instanceof KnowledgeError && error.code === "TOO_MANY",
      "按字节统计应拒绝超出总容量的中文正文",
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("knowledge: 追加写入也受单文档长度与总容量上限约束", async () => {
  const root = await tempRoot();
  try {
    const charsStore = new KnowledgeStore(path.join(root, "chars"), {
      limits: { maxDocChars: 64, maxTotalBytes: 1_000 },
    });
    const doc = await charsStore.write("main", {
      title: "单文档上限",
      type: "pitfall",
      body: "abc",
      mode: "create",
      actor: "bot",
    });
    await assert.rejects(
      charsStore.write("main", {
        id: doc.id,
        title: doc.title,
        type: "pitfall",
        body: "x".repeat(70),
        mode: "append",
        actor: "bot",
      }),
      (error) => error instanceof KnowledgeError && error.code === "TOO_LARGE",
      "追加后的最终正文超过单文档上限应被拒绝",
    );

    const bytesStore = new KnowledgeStore(path.join(root, "bytes"), {
      limits: { maxTotalBytes: 100, maxDocChars: 1_000 },
    });
    const growing = await bytesStore.write("main", {
      title: "总容量上限",
      type: "pitfall",
      body: "一二三四五", // 15 字节
      mode: "create",
      actor: "bot",
    });
    await bytesStore.write("main", {
      id: growing.id,
      title: growing.title,
      type: "pitfall",
      body: "六七八九十", // 追加后仍在 100 字节内
      mode: "append",
      actor: "bot",
    });
    await assert.rejects(
      bytesStore.write("main", {
        id: growing.id,
        title: growing.title,
        type: "pitfall",
        body: "中文中文中文中文中文中文", // 追加后超过 100 字节
        mode: "append",
        actor: "bot",
      }),
      (error) => error instanceof KnowledgeError && error.code === "TOO_MANY",
      "追加后的全库字节数超限应被拒绝",
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("knowledge_write: 默认 draft，status=active 立即生效，非法 status 返回 INVALID_ARGS", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    await store.ensure("main");
    const tools = knowledgeTools.buildKnowledgeTools.call(
      {
        knowledge: store,
        retrievalCache: new RetrievalCache(),
        refreshKnowledgeSummary: async () => undefined,
      },
      "main",
    );
    const write = tools.find((tool) => tool.name === "knowledge_write")!;
    const search = tools.find((tool) => tool.name === "knowledge_search")!;
    const toolCtx = { turnId: "turn-1", callId: "call-1" } as never;

    const draft = await write.run(
      { title: "默认草稿", type: "pitfall", body: "草稿正文内容", mode: "create" },
      toolCtx,
    );
    assert.equal(draft.ok, true);
    const draftBody = JSON.parse(draft.content) as { id: string; status: string; recall: string };
    assert.equal(draftBody.status, "draft");
    assert.match(draftBody.recall, /draft 也参与检索召回/);
    assert.equal((await store.read("main", draftBody.id))?.status, "draft");
    // 草稿仍应被 knowledge_search 召回
    const found = await search.run({ query: "草稿正文内容" }, toolCtx);
    assert.equal(found.ok, true);
    assert.match(String(found.content), /默认草稿/);

    const active = await write.run(
      { title: "立即生效", type: "pitfall", body: "活跃正文", mode: "create", status: "active" },
      toolCtx,
    );
    assert.equal(active.ok, true);
    const activeBody = JSON.parse(active.content) as { id: string; status: string };
    assert.equal(activeBody.status, "active");
    assert.equal((await store.read("main", activeBody.id))?.status, "active");

    const invalid = await write.run(
      { title: "非法状态", type: "pitfall", body: "x", mode: "create", status: "archived" },
      toolCtx,
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error?.code, "INVALID_ARGS");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("knowledge: 自动归档前重读校验，跳过刚被用户转正的草稿", async () => {
  const root = await tempRoot();
  try {
    const store = new KnowledgeStore(root);
    const stale = await store.write("main", {
      title: "待归档草稿",
      type: "pitfall",
      tags: ["auto"],
      body: "## 现象\n旧坑\n\n## 正确做法\n旧做法",
      mode: "create",
      actor: "bot",
      status: "draft",
    });
    const originalRead = store.read.bind(store);
    let simulated = false;
    store.read = async (botId, id) => {
      if (!simulated && botId === "main" && id === stale.id) {
        simulated = true;
        // 恢复原方法，避免 write 内部再次触发模拟逻辑
        store.read = originalRead;
        // 模拟候选筛选完成后、重读校验之前，用户把草稿转正
        await store.write(botId, {
          id,
          title: stale.title,
          type: "pitfall",
          body: "## 现象\n用户复核后转正\n\n## 正确做法\n新做法",
          mode: "replace",
          actor: "user",
          status: "active",
        });
      }
      return originalRead(botId, id);
    };
    const archived = await store.autoArchiveStaleDrafts("main", { days: 0, max: 5 });
    assert.deepEqual(archived, [], "已转正文档不应被归档");
    assert.equal((await store.read("main", stale.id))?.status, "active", "用户更新应保留");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
