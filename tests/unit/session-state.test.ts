import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  SessionStateStore,
  emptySessionState,
  formatSessionState,
  isEmptySessionState,
  normalizeSessionState,
} from "@hl/host";

test("session state: empty state has stable shape", () => {
  const state = emptySessionState("2026-11-27T00:00:00.000Z");
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.updatedAt, "2026-11-27T00:00:00.000Z");
  assert.deepEqual(state.openCommitments, []);
  assert.equal(isEmptySessionState(state), true);
});

test("session state: normalize drops invalid entries and caps lists", () => {
  const raw = {
    currentTopic: "  改长期记忆方案  ",
    openCommitments: [
      { text: "周五前交评审稿", due: "2026-11-28" },
      { text: "   " },
      "not-an-object",
    ],
    constraints: ["只用本地存储", "", 42],
    decisions: ["先做第一步"],
    pendingQuestions: ["检查点比例待定"],
    corrections: [{ key: "user.job", oldText: "做后端", newText: "做产品" }, { oldText: "" }],
    nextAction: "补 C1 测试",
    updatedAt: "2026-11-27T01:00:00.000Z",
    schemaVersion: 99,
  };
  const state = normalizeSessionState(raw);
  assert.ok(state);
  assert.equal(state.currentTopic, "改长期记忆方案");
  assert.deepEqual(state.openCommitments, [{ text: "周五前交评审稿", due: "2026-11-28" }]);
  assert.deepEqual(state.constraints, ["只用本地存储"]);
  assert.deepEqual(state.corrections, [
    { key: "user.job", oldText: "做后端", newText: "做产品" },
  ]);
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.updatedAt, "2026-11-27T01:00:00.000Z");
  assert.equal(normalizeSessionState(null), null);
  assert.equal(normalizeSessionState("text"), null);
});

test("session state: format only renders non-empty sections", () => {
  const state = normalizeSessionState({
    currentTopic: "迁移记忆存储",
    openCommitments: [{ text: "补单测", due: "2026-11-30" }],
    constraints: ["不改 conversation.json 格式"],
    decisions: [],
    pendingQuestions: [],
    corrections: [{ key: "user.city", oldText: "北京", newText: "上海" }],
    nextAction: "提交第一步",
    updatedAt: "2026-11-27T00:00:00.000Z",
  });
  assert.ok(state);
  const text = formatSessionState(state);
  assert.match(text, /当前事务：迁移记忆存储/);
  assert.match(text, /下一步：提交第一步/);
  assert.match(text, /- 补单测（截止 2026-11-30）/);
  assert.match(text, /- 不改 conversation\.json 格式/);
  assert.match(text, /- user\.city：北京 → 上海/);
  assert.doesNotMatch(text, /已定事项/);
});

test("session state: store round-trips under structured memory directory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-session-state-"));
  try {
    const store = new SessionStateStore(root);
    assert.equal(await store.read("main"), null);

    const state = emptySessionState("2026-11-27T02:00:00.000Z");
    state.currentTopic = "同一条逻辑会话";
    state.nextAction = "继续上一步";
    await store.write("main", state);

    const file = path.join(root, "main", "memory", "structured", "session-state.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { currentTopic: string };
    assert.equal(saved.currentTopic, "同一条逻辑会话");

    const loaded = await store.read("main");
    assert.ok(loaded);
    assert.equal(loaded.currentTopic, "同一条逻辑会话");
    assert.equal(loaded.nextAction, "继续上一步");

    await writeFile(file, "{ not json", "utf8");
    assert.equal(await store.read("main"), null);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
