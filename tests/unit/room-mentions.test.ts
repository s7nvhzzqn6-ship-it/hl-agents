import { test } from "vitest";
import assert from "node:assert/strict";
import {
  foldRoomLog,
  maskRoomMentionNoise,
  normalizeRoomAutoHandoff,
  normalizeRoomReplyMode,
  parseBotHandoffs,
  parseRoomMentions,
  resolveHumanAudience,
  validateRoomMemberInputs,
  validateRoomNickname,
  type RoomLogEvent,
  type RoomRecord,
} from "@hl/domain-bots";

const roster = [
  { botId: "scout", nickname: "Scout", available: true },
  { botId: "sage", nickname: "Sage", available: true },
  { botId: "xiao", nickname: "小助手", available: true },
  { botId: "paused", nickname: "休假中", available: false },
];

test("room nickname: trim, length, reserved words and uniqueness", () => {
  assert.deepEqual(validateRoomNickname("  Scout  "), { ok: true, nickname: "Scout" });
  assert.equal(validateRoomNickname("").ok, false);
  assert.equal(validateRoomNickname("所有人").ok, false);
  assert.equal(validateRoomNickname("Everyone").ok, false);
  assert.equal(validateRoomNickname("a@b").ok, false);
  assert.equal(validateRoomNickname("x".repeat(25)).ok, false);
  const ok = validateRoomMemberInputs(
    [{ botId: "a", nickname: "Scout" }, { botId: "b", nickname: "Sage" }],
    () => "",
  );
  assert.equal(ok.ok, true);
  const dup = validateRoomMemberInputs(
    [{ botId: "a", nickname: "Scout" }, { botId: "b", nickname: "scout" }],
    () => "",
  );
  assert.equal(dup.ok, false);
});

test("room mentions: ignore code, quotes, urls and file refs", () => {
  const text = [
    "看下 @Scout 和 @Sage",
    "`@Sage` 不算",
    "```ts",
    "@小助手 不算",
    "```",
    "> @Sage 引用不算",
    "https://example.org/@Sage 不算",
    "[主页](https://example.org/@Scout) 不算，但 @小助手 算",
    "路径 docs/@Sage.md 不算",
  ].join("\n");
  const parsed = parseRoomMentions(text, roster);
  assert.deepEqual(
    parsed.mentions.map((item) => item.botId),
    ["scout", "sage", "xiao"],
  );
  assert.equal(parsed.all, false);
  // 长度不变，便于定位
  assert.equal(maskRoomMentionNoise(text).length, text.length);
});

test("room mentions: CJK follows directly, Latin name needs boundary, longest name first", () => {
  const mixed = [
    ...roster,
    { botId: "opsgenie", nickname: "Opsgenie", available: true },
    { botId: "ops", nickname: "Ops", available: true },
  ];
  assert.deepEqual(
    parseRoomMentions("@小助手帮我查一下", mixed).mentions.map((item) => item.botId),
    ["xiao"],
  );
  assert.deepEqual(parseRoomMentions("@Opsgenie 看下 @Ops", mixed).mentions.map((item) => item.botId), ["opsgenie", "ops"]);
  assert.deepEqual(parseRoomMentions("@Sage에게 확인해줘", mixed).mentions.map((item) => item.botId), ["sage"]);
  assert.deepEqual(parseRoomMentions("@Sage2 不算", mixed).mentions, []);
  assert.deepEqual(parseRoomMentions("@sage 大小写不敏感", mixed).mentions.map((item) => item.botId), ["sage"]);
});

test("room mentions: everyone tokens and bot handoff rules", () => {
  assert.equal(parseRoomMentions("@所有人 开会", roster).all, true);
  assert.equal(parseRoomMentions("@everyone hi", roster).all, true);
  assert.equal(parseRoomMentions("mail me at a@example.org about @Sage", roster).mentions[0]?.botId, "sage");
  const handoffs = parseBotHandoffs("做完了，@Sage 你来写说明。@所有人 忽略，@Scout 自己忽略", roster, "scout");
  assert.deepEqual(handoffs.map((item) => item.botId), ["sage"]);
  const quoted = parseBotHandoffs("> @Sage 之前说的\n```\n@小助手\n```\n完成", roster, "scout");
  assert.deepEqual(quoted, []);
});

test("room routing: explicit mentions override default, modes and unavailable errors", () => {
  const base = { roster, text: "你好" };
  const defaultBot = resolveHumanAudience({ ...base, replyMode: { kind: "bot", botId: "scout" } });
  assert.equal(defaultBot.ok, true);
  assert.deepEqual(defaultBot.ok && defaultBot.targets.map((t) => t.botId), ["scout"]);

  const explicit = resolveHumanAudience({ ...base, text: "@Sage 看下", replyMode: { kind: "bot", botId: "scout" } });
  assert.deepEqual(explicit.ok && explicit.targets.map((t) => t.botId), ["sage"]);

  const everyone = resolveHumanAudience({ ...base, text: "@所有人 开会", replyMode: { kind: "bot", botId: "scout" } });
  assert.deepEqual(everyone.ok && everyone.targets.map((t) => t.botId), ["scout", "sage", "xiao"]);

  const mentionsOnly = resolveHumanAudience({ ...base, replyMode: { kind: "mentions" } });
  assert.equal(mentionsOnly.ok, false);
  assert.equal(!mentionsOnly.ok && mentionsOnly.code, "MENTION_REQUIRED");

  const all = resolveHumanAudience({ ...base, replyMode: { kind: "all" } });
  assert.deepEqual(all.ok && all.targets.map((t) => t.botId), ["scout", "sage", "xiao"]);

  const paused = resolveHumanAudience({ ...base, text: "@休假中 帮我", replyMode: { kind: "all" } });
  assert.equal(paused.ok, false);
  assert.equal(!paused.ok && paused.code, "MENTION_UNAVAILABLE");

  const defaultPaused = resolveHumanAudience({
    ...base,
    replyMode: { kind: "bot", botId: "paused" },
  });
  assert.equal(defaultPaused.ok, false);
  assert.equal(!defaultPaused.ok && defaultPaused.code, "NO_AVAILABLE_RESPONDER");

  const viaIds = resolveHumanAudience({
    ...base,
    text: "请帮忙",
    mentionIds: ["sage"],
    replyMode: { kind: "bot", botId: "scout" },
  });
  assert.deepEqual(viaIds.ok && viaIds.targets.map((t) => t.botId), ["sage"]);
});

test("room settings normalization: reply mode and auto handoff budget", () => {
  const ids = new Set(["a", "b"]);
  assert.equal(normalizeRoomReplyMode({ kind: "bot", botId: "c" }, { kind: "mentions" }, ids).ok, false);
  const ok = normalizeRoomReplyMode({ kind: "bot", botId: "b" }, { kind: "mentions" }, ids);
  assert.equal(ok.ok, true);
  assert.deepEqual(normalizeRoomAutoHandoff({ enabled: false }, { enabled: true, maxAutoTurns: 3 }), {
    enabled: false,
    maxAutoTurns: 3,
  });
  assert.deepEqual(normalizeRoomAutoHandoff({ maxAutoTurns: 9 }, { enabled: true, maxAutoTurns: 3 }), {
    enabled: true,
    maxAutoTurns: 3,
  });
  assert.deepEqual(normalizeRoomAutoHandoff({ maxAutoTurns: null }, { enabled: true, maxAutoTurns: 3 }), {
    enabled: true,
    maxAutoTurns: null,
  });
});

test("room log folds roots, turns, auto handoff, notices and reads", () => {
  const now = Date.now();
  const base: RoomRecord = {
    id: "room-123456",
    name: "发布小组",
    revision: 1,
    members: [{ botId: "a", nickname: "Scout", sessionId: "rs-12345678", state: "active", joinedAt: now, joinSeq: 0 }],
    replyMode: { kind: "bot", botId: "a" },
    autoHandoff: { enabled: true, maxAutoTurns: 3 },
    createdAt: now,
    updatedAt: now,
    seq: 0,
    lastReadSeq: 0,
    roots: [],
    notices: [],
  };
  const events: RoomLogEvent[] = [
    { type: "meta", at: now, room: base },
    {
      type: "root",
      at: now,
      roomId: base.id,
      seq: 1,
      root: {
        id: "rp-1",
        clientPostId: "c1",
        seq: 1,
        text: "hi",
        mentions: [],
        createdAt: now,
        turns: [
          {
            id: "rt-1",
            rootPostId: "rp-1",
            botId: "a",
            nickname: "Scout",
            sessionId: "rs-12345678",
            trigger: "default",
            status: "queued",
            attempt: 1,
            queuedAt: now,
            text: "",
            tools: [],
          },
        ],
        autoWokenBotIds: ["a"],
        autoHandoffUsed: 0,
      },
    },
    {
      type: "turn",
      at: now + 1,
      roomId: base.id,
      rootId: "rp-1",
      seq: 2,
      turn: {
        id: "rt-1",
        rootPostId: "rp-1",
        botId: "a",
        nickname: "Scout",
        sessionId: "rs-12345678",
        trigger: "default",
        status: "done",
        attempt: 1,
        queuedAt: now,
        replySeq: 2,
        text: "done",
        tools: [],
      },
    },
    { type: "notice", at: now + 2, roomId: base.id, seq: 3, notice: { id: "n1", seq: 3, kind: "info", text: "notice", createdAt: now } },
    { type: "read", at: now + 3, roomId: base.id, lastReadSeq: 2 },
    // 半截/损坏事件不影响已加载部分
    { type: "turn", at: now + 4, roomId: "other", rootId: "x", turn: {} as never },
  ];
  const folded = foldRoomLog(events);
  assert.ok(folded);
  assert.equal(folded!.seq, 3);
  assert.equal(folded!.roots[0]!.turns[0]!.status, "done");
  assert.equal(folded!.roots[0]!.turns[0]!.replySeq, 2);
  assert.equal(folded!.notices.length, 1);
  assert.equal(folded!.lastReadSeq, 2);
});
