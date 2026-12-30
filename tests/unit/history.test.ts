import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TurnView } from "@hl/contracts";
import {
  ConversationStore,
  trimConversationTurns,
  turnRetention,
  type ConversationLogEntry,
  type ConversationRecord,
} from "@hl/domain-bots";
import type { EpisodeRecord } from "@hl/domain-memory";
import { rankHistory } from "@hl/domain-bots";

function turn(
  id: string,
  at: string,
  user: string,
  assistant = "",
): Extract<ConversationLogEntry, { type: "turn.end" }> {
  const time = Date.parse(at);
  return {
    type: "turn.end",
    at: time,
    turn: {
      id: "turn-" + id,
      botId: "main",
      clientTurnId: "ct-" + id,
      status: "done",
      startedAt: time,
      endedAt: time,
      user: { id: "msg-" + id, role: "user", content: user, createdAt: time },
      assistant: { id: "assistant-" + id, role: "assistant", content: assistant, createdAt: time },
      tools: [],
    },
  };
}

function episode(
  id: string,
  at: string,
  body: string,
  evidenceId: string,
  relatedKeys?: string[],
): EpisodeRecord {
  return {
    id: "ep-" + id,
    topic: "项目",
    body,
    occurredAt: at,
    evidenceIds: [evidenceId],
    createdAt: at,
    ...(relatedKeys ? { relatedKeys } : {}),
  };
}

test("history: Chinese question finds an earlier detail in the full log", () => {
  const log = [
    turn("1", "2026-11-27T01:00:00.000Z", "项目代号是 ABC-42，先放这", "收到"),
    turn("2", "2026-11-27T02:00:00.000Z", "继续看看文档", "好的"),
  ];
  const hits = rankHistory([], log, { query: "项目代号是什么" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.kind, "conversation");
  assert.match(hits[0]?.text ?? "", /ABC-42/);
  assert.equal(hits[0]?.at, "2026-11-27T01:00:00.000Z");
});

test("history: generic bigrams alone do not cause false recall", () => {
  const log = [turn("1", "2026-11-27T01:00:00.000Z", "预算还剩多少钱", "不清楚")];
  assert.deepEqual(rankHistory([], log, { query: "我上次说的护照号是多少" }), []);
});

test("history: time window filters hits and keeps newest first", () => {
  const log = [
    turn("1", "2026-11-20T01:00:00.000Z", "预算先按 100 万算"),
    turn("2", "2026-11-27T01:00:00.000Z", "预算改成 120 万"),
  ];
  const recent = rankHistory([], log, {
    query: "预算",
    from: "2026-11-25T00:00:00.000Z",
  });
  assert.equal(recent.length, 1);
  assert.match(recent[0]?.text ?? "", /120/);

  const all = rankHistory([], log, { query: "预算" });
  assert.equal(all.length, 2);
  assert.match(all[0]?.text ?? "", /120/);
  assert.match(all[1]?.text ?? "", /100/);
});

test("history: conversation wins over the duplicate episode for the same evidence", () => {
  const log = [
    turn("1", "2026-11-27T01:00:00.000Z", "项目代号是 ABC-42", "记下了 ABC-42"),
  ];
  const hits = rankHistory([episode("1", "2026-11-27T01:00:00.000Z", "项目代号是 ABC-42", "msg-1")], log, {
    query: "ABC-42",
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.kind, "conversation");
  assert.match(hits[0]?.text ?? "", /记下了/);
});

test("history: episode timeline answers ordering questions with timestamps", () => {
  const episodes = [
    episode("1", "2026-11-27T01:00:00.000Z", "先做方案", "msg-1"),
    episode("2", "2026-11-27T03:00:00.000Z", "后来改成做原型", "msg-2"),
  ];
  const hits = rankHistory(episodes, [], { query: "做方案 做原型" });
  assert.equal(hits.length, 2);
  assert.equal(hits[0]?.at, "2026-11-27T03:00:00.000Z");
  assert.equal(hits[1]?.at, "2026-11-27T01:00:00.000Z");
});

function conversationWith(count: number): ConversationRecord {
  const turns: TurnView[] = [];
  const clientTurns: ConversationRecord["clientTurns"] = {};
  for (let index = 0; index < count; index += 1) {
    const entry = turn(
      String(index),
      new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      "u" + index,
      "a" + index,
    );
    if (entry.type !== "turn.end") continue;
    turns.push(entry.turn);
    clientTurns[entry.turn.clientTurnId] = {
      turnId: entry.turn.id,
      status: entry.turn.status,
    };
  }
  return {
    schemaVersion: 1,
    botId: "main",
    createdAt: "",
    updatedAt: "",
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0 },
    messages: [],
    turns,
    clientTurns,
  };
}

test("conversation store: retention parser falls back and clamps", () => {
  assert.equal(turnRetention(undefined), 100);
  assert.equal(turnRetention(""), 100);
  assert.equal(turnRetention("abc"), 100);
  assert.equal(turnRetention("5"), 20);
  assert.equal(turnRetention("9999"), 500);
  assert.equal(turnRetention("42"), 42);
});

test("conversation store: trim keeps newest turns and running turns", () => {
  const record = conversationWith(5);
  const running = turn("running", "2026-01-01T00:10:00.000Z", "running user");
  if (running.type === "turn.end") {
    running.turn.status = "running";
    record.turns.push(running.turn);
    record.clientTurns[running.turn.clientTurnId] = {
      turnId: running.turn.id,
      status: "running",
    };
  }

  assert.equal(trimConversationTurns(record, 2), true);
  assert.deepEqual(
    record.turns.map((item) => item.id),
    ["turn-3", "turn-4", "turn-running"],
  );
  assert.deepEqual(Object.keys(record.clientTurns).sort(), ["ct-3", "ct-4", "ct-running"]);
  assert.equal(trimConversationTurns(record, 2), false);
});

test("conversation store: trim tolerates malformed turns", () => {
  const record = conversationWith(1);
  (record as unknown as { turns: unknown }).turns = null;
  assert.equal(trimConversationTurns(record, 20), false);
});

test("conversation store: redacts blocked keyword from persisted log", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-store-redact-"));
  try {
    const store = new ConversationStore(root);
    await store.appendLog(
      "main",
      turn("1", "2026-01-01T00:00:00.000Z", "请介绍敏感词暴力", "已记录暴力内容"),
    );
    await store.redactLogKeyword("main", "暴力");
    const raw = await readFile(path.join(root, "bots", "main", "log.jsonl"), "utf8");
    assert.doesNotMatch(raw, /暴力/);
    assert.match(raw, /\[已过滤\]/);
    const history = await store.history("main", 10);
    assert.equal(history.entries.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation store: removes artifact refs from persisted log by owner", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-store-artifact-"));
  try {
    const store = new ConversationStore(root);
    const entry = turn("1", "2026-01-01T00:00:00.000Z", "生成文件", "完成");
    entry.turn.files = [
      { path: "docs/a.md", name: "a.md", url: "/api/bots/main/workspace/docs/a.md", size: 10 },
      { path: "docs/b.md", name: "b.md", url: "/api/bots/other/workspace/docs/b.md", size: 10 },
    ];
    await store.appendLog("main", entry);
    await store.appendLog("main", turn("2", "2026-01-01T00:01:00.000Z", "继续", "好"));

    // owner 不匹配时不能误删另一个 Bot 工作区里的同名文件
    assert.equal(await store.removeArtifactRefs("main", "other", "docs/a.md"), 0);
    assert.equal(await store.removeArtifactRefs("main", "main", "docs/a.md"), 1);
    assert.equal(await store.removeArtifactRefs("main", "other", "docs/b.md"), 1);

    const history = await store.history("main", 10);
    assert.equal(history.entries.length, 2, "普通日志行不应被改写掉");
    const target = history.entries.find((item) => item.turnId === "turn-1");
    assert.deepEqual(target?.turn?.files, [], "历史里不再出现被移除的产物");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation store: compact save round-trips and log keeps old turns", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-store-"));
  try {
    const store = new ConversationStore(root);
    const record = conversationWith(3);
    await store.save(record);
    const raw = await readFile(path.join(root, "bots", "main", "conversation.json"), "utf8");
    assert.doesNotMatch(raw, /\n\s{2}"/, "conversation.json 应为紧凑 JSON");
    const restored = await store.read("main");
    assert.equal(restored?.turns.length, 3);
    assert.equal(restored?.botId, "main");

    for (let index = 0; index < 3; index += 1) {
      await store.appendLog("main", turn(String(index), `2026-01-01T00:0${index}:00.000Z`, "u" + index, "a" + index));
    }
    const history = await store.history("main", 10);
    assert.equal(history.entries.length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation store: history 按 startedAt 倒序，不受 turn.end 落盘顺序影响", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-store-history-order-"));
  try {
    const store = new ConversationStore(root);
    // 模拟第 1 轮 turn.end 晚于第 2 轮落盘（回合结束异步追加日志）
    await store.appendLog("main", turn("2", "2026-01-01T00:01:00.000Z", "第二轮", "second"));
    await store.appendLog("main", turn("1", "2026-01-01T00:00:00.000Z", "第一轮", "first"));
    const history = await store.history("main", 10);
    assert.deepEqual(
      history.entries.map((entry) => entry.turnId),
      ["turn-2", "turn-1"],
    );
    assert.ok(history.entries[0]!.startedAt >= history.entries[1]!.startedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation store: readThinking finds persisted and running turns", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-thinking-"));
  try {
    const store = new ConversationStore(root);
    const entry = turn("1", "2026-01-01T00:00:00.000Z", "问题", "回答");
    if (entry.type === "turn.end") {
      entry.turn.assistant = {
        ...entry.turn.assistant!,
        thinking: "Persisted-Thinking",
      };
    }
    await store.appendLog("main", entry);
    assert.equal(await store.readThinking("main", "turn-1"), "Persisted-Thinking");

    // 还没写 turn.end 的运行中 Turn 从 conversation.json 读取
    const record = conversationWith(1);
    record.turns[0]!.assistant = {
      id: "assistant-running",
      role: "assistant",
      content: "",
      thinking: "Live-Thinking",
      createdAt: Date.now(),
    };
    await store.save(record);
    assert.equal(await store.readThinking("main", "turn-0"), "Live-Thinking");
    assert.equal(await store.readThinking("main", "turn-missing"), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation store: log rotation keeps history across shards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-rotate-"));
  try {
    const store = new ConversationStore(root, { maxLogBytes: 240 });
    for (let index = 0; index < 4; index += 1) {
      await store.appendLog(
        "main",
        turn(String(index), `2026-01-01T00:0${index}:00.000Z`, `u${index}`, `a${index}`),
      );
    }
    const dir = path.join(root, "bots", "main");
    const archives = (await readdir(dir)).filter(
      (name) => name.startsWith("log-") && name.endsWith(".jsonl"),
    );
    assert.ok(archives.length >= 1, "超出阈值的主日志应归档");

    const all = await store.history("main", 10);
    assert.equal(all.entries.length, 4, "归档后仍应读回全部回合");
    assert.deepEqual(
      all.entries.map((entry) => entry.turnId),
      ["turn-3", "turn-2", "turn-1", "turn-0"],
    );

    const older = await store.history("main", 2, all.entries[1]!.startedAt);
    assert.deepEqual(
      older.entries.map((entry) => entry.turnId),
      ["turn-1", "turn-0"],
      "游标分页应能跨分片继续向前",
    );
    assert.equal(older.hasMore, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("conversation store: history keeps unfinished turns that only have turn.start", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-history-start-"));
  try {
    const store = new ConversationStore(root);
    await store.appendLog(
      "main",
      turn("1", "2026-01-01T00:00:00.000Z", "已完成", "回答"),
    );
    const at = Date.parse("2026-01-01T00:01:00.000Z");
    await store.appendLog("main", {
      type: "turn.start",
      at,
      turnId: "turn-2",
      clientTurnId: "ct-2",
      user: { id: "msg-2", role: "user", content: "未完成", createdAt: at },
    });

    const history = await store.history("main", 10);
    assert.equal(history.entries.length, 2);
    assert.deepEqual(
      history.entries.map((entry) => entry.turnId),
      ["turn-2", "turn-1"],
    );
    assert.equal(history.entries[0]?.turn, undefined, "未完成的轮次没有 Turn 详情");
    assert.ok(history.entries[1]?.turn, "已完成的轮次仍带 Turn 详情");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
