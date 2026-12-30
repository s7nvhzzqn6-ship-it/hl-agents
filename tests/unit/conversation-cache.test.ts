import { test } from "vitest";
import assert from "node:assert/strict";
import type { ConversationSnapshot, TurnView } from "@hl/contracts";
import {
  clearConversationCache,
  readConversationCache,
  reconcileConversationSnapshot,
  writeConversationCache,
} from "../../packages/client-next/src/core/legacy/conversation-cache.ts";

function turn(id: string, content: string): TurnView {
  return {
    id,
    clientTurnId: "ct-" + id,
    botId: "bot-a",
    status: "done",
    startedAt: 1,
    user: { id: "u-" + id, role: "user", content: "q", createdAt: 1 },
    assistant: { id: "a-" + id, role: "assistant", content, createdAt: 2 },
    tools: [],
  } as unknown as TurnView;
}

function snapshot(botId: string, turns: TurnView[]): ConversationSnapshot {
  return {
    conversation: { botId },
    turns,
    activeTurn: null,
    activeTurns: [],
    lastSeq: 10,
    epoch: "epoch-1",
    hasMore: false,
    contextUsage: {},
  } as unknown as ConversationSnapshot;
}

test("conversation-cache: 写读、容量淘汰与清空", () => {
  clearConversationCache();
  for (let index = 0; index < 9; index += 1) {
    writeConversationCache("bot-" + index, snapshot("bot-" + index, []), []);
  }
  assert.equal(readConversationCache("bot-0"), null);
  assert.notEqual(readConversationCache("bot-8"), null);
  // botId 不匹配的写入被忽略
  writeConversationCache("other", snapshot("bot-8", []), []);
  assert.equal(readConversationCache("other"), null);
  clearConversationCache();
  assert.equal(readConversationCache("bot-8"), null);
});

test("reconcileConversationSnapshot: 内容相同的 Turn 复用旧引用", () => {
  const a = turn("t1", "same");
  const b = turn("t2", "old");
  const previous = snapshot("bot-a", [a, b]);
  const nextA = { ...a };
  const nextB = turn("t2", "new");
  const nextC = turn("t3", "fresh");
  const next = { ...snapshot("bot-a", [nextA, nextB, nextC]), lastSeq: 12 };
  const merged = reconcileConversationSnapshot(previous, next);
  assert.equal(merged.turns[0], a);
  assert.equal(merged.turns[1], nextB);
  assert.equal(merged.turns[2], nextC);
  assert.equal(merged.lastSeq, 12);
  // 不同 Bot 的快照不复用
  const other = reconcileConversationSnapshot(previous, snapshot("bot-b", [turn("t1", "same")]));
  assert.notEqual(other.turns[0], a);
});
