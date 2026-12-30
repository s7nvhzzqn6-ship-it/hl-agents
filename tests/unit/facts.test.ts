import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FACT_PROJECTION_BEGIN,
  FactStore,
  applyFactProjection,
  formatFactsForPrompt,
  isValidFactKey,
  rankFactsForQuery,
  stripFactProjection,
  type FactRecord,
} from "@hl/host";

test("fact key: accepts namespaced lowercase keys", () => {
  for (const key of [
    "user.job",
    "user.preferred_language",
    "contact.sister.relation",
    "project.hl.status",
    "tool.editor",
  ]) {
    assert.equal(isValidFactKey(key), true, key);
  }
});

test("fact key: rejects malformed or unknown namespaces", () => {
  for (const key of [
    "",
    "job",
    "User.job",
    "user.Job",
    "user.",
    "user..job",
    "user.job-name",
    "unknown.key",
    "user.a.b.c.d.e",
    "user." + "a".repeat(90),
  ]) {
    assert.equal(isValidFactKey(key), false, key);
  }
});

test("facts: same key revokes the old record and keeps it for audit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-facts-"));
  try {
    const store = new FactStore(root);
    assert.deepEqual(await store.active("main"), []);

    const first = await store.record("main", {
      key: "user.job",
      body: "做后端",
      source: "user_explicit",
      evidenceIds: ["msg-1"],
    });
    assert.equal(first.created, true);
    assert.equal(first.fact.status, "active");

    const duplicate = await store.record("main", {
      key: "user.job",
      body: "做后端",
      source: "user_explicit",
      evidenceIds: ["msg-2"],
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.fact.id, first.fact.id);

    const second = await store.record("main", {
      key: "user.job",
      body: "做产品",
      volatility: "evolving",
      source: "user_explicit",
      evidenceIds: ["msg-3"],
    });
    assert.equal(second.created, true);
    assert.equal(second.superseded.length, 1);
    assert.equal(second.superseded[0]?.id, first.fact.id);
    assert.equal(second.superseded[0]?.status, "superseded");
    assert.ok(second.superseded[0]?.validTo);
    assert.equal(second.fact.supersedesId, first.fact.id);

    const active = await store.active("main");
    assert.deepEqual(active.map((fact) => fact.body), ["做产品"]);
    const all = await store.list("main");
    assert.equal(all.length, 2);
    assert.equal(all.find((fact) => fact.id === first.fact.id)?.status, "superseded");

    const lines = (await readFile(store.filePath("main"), "utf8")).trim().split("\n");
    assert.equal(lines.length, 3, "one new fact, then superseded old + new");

    await assert.rejects(
      store.record("main", { key: "user.city", body: "上海", source: "user_explicit", evidenceIds: [] }),
      /evidence/,
    );
    await assert.rejects(
      store.record("main", { key: "bad key", body: "x", source: "user_explicit", evidenceIds: ["m"] }),
      /invalid fact key/,
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("facts: prompt and MEMORY.md projection only include active facts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-facts-view-"));
  try {
    const store = new FactStore(root);
    await store.record("main", {
      key: "user.name",
      body: "小林",
      source: "user_explicit",
      evidenceIds: ["m1"],
    });
    await store.record("main", {
      key: "user.job",
      body: "做后端",
      volatility: "evolving",
      source: "user_explicit",
      evidenceIds: ["m2"],
    });
    await store.record("main", {
      key: "user.job",
      body: "做产品",
      volatility: "evolving",
      source: "user_explicit",
      evidenceIds: ["m3"],
    });

    const active = await store.active("main");
    const prompt = formatFactsForPrompt(active);
    assert.match(prompt, /\[user\.name\] 小林/);
    assert.match(prompt, /\[user\.job\] 做产品/);
    assert.doesNotMatch(prompt, /做后端/);
    assert.ok(prompt.indexOf("user.name") < prompt.indexOf("user.job"));

    const base = "# 核心记忆\n\n手写笔记：周五复盘。\n";
    const withBlock = applyFactProjection(base, active);
    assert.ok(withBlock.includes("手写笔记：周五复盘。"));
    assert.ok(withBlock.includes(FACT_PROJECTION_BEGIN));
    assert.match(withBlock, /\`user\.job\` 做产品/);

    const stripped = stripFactProjection(withBlock);
    assert.doesNotMatch(stripped, /hl:facts/);
    assert.doesNotMatch(stripped, /做产品/);
    assert.match(stripped, /手写笔记：周五复盘。/);

    const replaced = applyFactProjection(
      withBlock,
      active.filter((fact) => fact.key === "user.name"),
    );
    assert.equal(replaced.match(/hl:facts:begin/g)?.length, 1);
    assert.match(replaced, /\`user\.name\` 小林/);
    assert.doesNotMatch(replaced, /做产品/);

    const removed = applyFactProjection(replaced, []);
    assert.doesNotMatch(removed, /hl:facts/);
    assert.match(removed, /手写笔记：周五复盘。/);

    await writeFile(store.filePath("main"), (await readFile(store.filePath("main"), "utf8")) + "{corrupt\n", "utf8");
    assert.equal((await store.list("main")).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

function fact(key: string, body: string, volatility: "persistent" | "evolving"): FactRecord {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "fact-" + key,
    key,
    body,
    status: "active",
    volatility,
    source: "user_explicit",
    evidenceIds: ["msg-1"],
    observedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

test("facts: ranking keeps persistent facts and orders evolving by query relevance", () => {
  const facts = [
    fact("user.language", "中文", "persistent"),
    fact("user.job", "做产品", "evolving"),
    fact("user.hobby", "摄影", "evolving"),
  ];
  const text = rankFactsForQuery(facts, "我现在做什么工作", { maxEvolving: 1 });
  assert.match(text, /user\.language/);
  assert.match(text, /user\.job/);
  assert.doesNotMatch(text, /user\.hobby/);

  const repeated = rankFactsForQuery(facts, "我现在做什么工作", { maxEvolving: 1 });
  assert.equal(text, repeated);
  const unranked = rankFactsForQuery(facts, "");
  assert.match(unranked, /user\.language/);
  assert.match(unranked, /user\.job/);
  assert.match(unranked, /user\.hobby/);
});
