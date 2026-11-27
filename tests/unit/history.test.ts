import test from "node:test";
import assert from "node:assert/strict";
import type { ConversationLogEntry } from "../../packages/host/src/store.ts";
import type { EpisodeRecord } from "../../packages/host/src/episodes.ts";
import { rankHistory } from "../../packages/host/src/history.ts";

function turn(
  id: string,
  at: string,
  user: string,
  assistant = "",
  taskId?: string,
): ConversationLogEntry {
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
      ...(taskId ? { taskId } : {}),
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

test("history: scoped retrieval hides other domains and other tasks", () => {
  const episodes = [
    episode("health", "2026-11-27T01:00:00.000Z", "体检预约在 A 院区", "e1", ["user.health"]),
    episode("calendar", "2026-11-27T01:10:00.000Z", "周会安排", "e2", ["user.calendar"]),
    episode("unscoped", "2026-11-27T01:20:00.000Z", "体检预约在 C 院区", "e3"),
  ];
  const log = [
    turn("1", "2026-11-27T02:00:00.000Z", "体检预约在 A 院区", "收到", "task-1"),
    turn("2", "2026-11-27T03:00:00.000Z", "体检预约在 B 院区", "收到", "task-2"),
  ];
  const hits = rankHistory(episodes, log, { query: "体检预约" }, {
    taskId: "task-1",
    memoryScope: { readKeys: ["user.health"], writeKeys: [], privateNotes: true },
  });
  assert.ok(hits.length > 0);
  assert.ok(hits.every((hit) => !hit.text.includes("B 院区")));
  assert.ok(hits.every((hit) => !hit.text.includes("周会安排")));
  assert.ok(hits.every((hit) => !hit.text.includes("C 院区")));
});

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
