import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { start } from "../fixtures/web-harness.ts";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { RunningWebServer } from "@hl/host";
import type { RoomPostCreateResult, RoomSummary, RoomTimelineView } from "@hl/contracts";

async function seedBot(botsDir: string, id: string, name: string, purpose: string): Promise<void> {
  const dir = path.join(botsDir, id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "bot.json"),
    JSON.stringify({ schemaVersion: 1, id, name, purpose, status: "active" }),
    "utf8",
  );
}

async function call<T = unknown>(
  server: RunningWebServer,
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: T }> {
  const response = await fetch(server.url + pathname, {
    method: init.method ?? "GET",
    headers: init.body !== undefined ? { "content-type": "application/json" } : {},
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await response.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json: json as T };
}

async function waitTimeline(
  server: RunningWebServer,
  roomId: string,
  predicate: (view: RoomTimelineView) => boolean,
  label: string,
): Promise<RoomTimelineView> {
  let last: RoomTimelineView | null = null;
  for (let i = 0; i < 160; i += 1) {
    const response = await call<RoomTimelineView>(server, `/api/rooms/${roomId}/timeline`);
    if (response.status === 200) {
      last = response.json;
      if (predicate(last)) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timeline condition not met: ${label}; last=${JSON.stringify(last)?.slice(0, 1200)}`);
}

function turnTexts(view: RoomTimelineView): Array<{ botId: string; status: string; trigger: string; text: string }> {
  const turns: Array<{ botId: string; status: string; trigger: string; text: string }> = [];
  for (const item of view.items) {
    if (item.kind !== "root" || !item.root) continue;
    for (const turn of item.root.root.turns) {
      turns.push({ botId: turn.botId, status: turn.status, trigger: turn.trigger, text: turn.text });
    }
  }
  return turns;
}

test("rooms api: create, explicit mention fan-out, isolated session, auto handoff and idempotent resend", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-room-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  await seedBot(botsDir, "main", "主助手", "统筹");
  await seedBot(botsDir, "scout", "Scout", "构建分析");
  await seedBot(botsDir, "sage", "Sage", "写发布说明");
  const provider = new FakeProvider([
    [{ type: "text", delta: "构建在 test:billing 失败。@Sage 请写发布说明" }, { type: "done", stopReason: "end" }],
    [{ type: "text", delta: "发布说明已写好。" }, { type: "done", stopReason: "end" }],
  ]);
  const server = await start(workspace, dataDir, provider);
  try {
    const created = await call<{ room: { id: string; members: Array<{ botId: string; nickname: string }>; revision: number } }>(
      server,
      "/api/rooms",
      {
        method: "POST",
        body: {
          name: "发布小组",
          members: [
            { botId: "scout", nickname: "Scout" },
            { botId: "sage", nickname: "Sage" },
          ],
          replyMode: { kind: "bot", botId: "scout" },
          autoHandoff: { enabled: true, maxAutoTurns: 3 },
        },
      },
    );
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const roomId = created.json.room.id;
    assert.equal(created.json.room.members.length, 2);

    const summary = await call<{ rooms: RoomSummary[] }>(server, "/api/rooms");
    assert.equal(summary.status, 200);
    assert.equal(summary.json.rooms[0]?.id, roomId);

    const posted = await call<RoomPostCreateResult>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "post-1", text: "@Scout 看下构建，再让 Sage 写发布说明" },
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const rootId = posted.json.root.id;
    assert.deepEqual(posted.json.root.turns.map((turn) => turn.botId), ["scout"]);

    // 幂等重发：同一 clientPostId 不新增根帖、不重复派发
    const resent = await call<RoomPostCreateResult>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "post-1", text: "@Scout 看下构建，再让 Sage 写发布说明" },
    });
    assert.equal(resent.status, 200);
    assert.equal(resent.json.root.id, rootId);
    assert.equal(resent.json.reused, true);

    const done = await waitTimeline(
      server,
      roomId,
      (view) => {
        const turns = turnTexts(view);
        return turns.length === 2 && turns.every((turn) => turn.status === "done");
      },
      "scout done + sage handoff done",
    );
    const turns = turnTexts(done);
    assert.equal(turns[0]?.botId, "scout");
    assert.equal(turns[0]?.trigger, "mention");
    assert.match(turns[0]?.text ?? "", /test:billing/);
    assert.equal(turns[1]?.botId, "sage");
    assert.equal(turns[1]?.trigger, "handoff");
    assert.match(turns[1]?.text ?? "", /发布说明/);
    assert.equal(done.items.filter((item) => item.kind === "root").length, 1);

    // 私聊会话完全不被群聊污染
    const scoutDm = await call<{ turns: unknown[] }>(server, "/api/bots/scout/conversation");
    assert.equal(scoutDm.status, 200);
    assert.equal(scoutDm.json.turns.length, 0);
    const sageDm = await call<{ turns: unknown[] }>(server, "/api/bots/sage/conversation");
    assert.equal(sageDm.json.turns.length, 0);

    // 未读、已读与侧栏摘要
    const beforeRead = await call<{ rooms: RoomSummary[] }>(server, "/api/rooms");
    assert.equal(beforeRead.json.rooms[0]?.unreadCount, 2);
    const read = await call(server, `/api/rooms/${roomId}/read`, { method: "POST", body: { throughSeq: done.lastSeq } });
    assert.equal(read.status, 200);
    const afterRead = await call<{ rooms: RoomSummary[] }>(server, "/api/rooms");
    assert.equal(afterRead.json.rooms[0]?.unreadCount, 0);
  } finally {
    await server.close();
  }
});

test("rooms settings: mention-only requirement, revision conflict, member removal, stop boundary", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-room2-ws-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  await seedBot(botsDir, "main", "主助手", "统筹");
  await seedBot(botsDir, "scout", "Scout", "构建分析");
  await seedBot(botsDir, "sage", "Sage", "写发布说明");
  const provider = new FakeProvider([[{ type: "text", delta: "ok" }, { type: "done", stopReason: "end" }]]);
  const server = await start(workspace, dataDir, provider);
  try {
    const created = await call<{ room: { id: string; revision: number } }>(server, "/api/rooms", {
      method: "POST",
      body: {
        name: "技术评审",
        members: [{ botId: "scout", nickname: "Scout" }, { botId: "sage", nickname: "Sage" }],
        replyMode: { kind: "bot", botId: "scout" },
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const roomId = created.json.room.id;

    const patched = await call<{ room: { revision: number; replyMode: { kind: string } } }>(server, `/api/rooms/${roomId}`, {
      method: "PATCH",
      body: { revision: 1, replyMode: { kind: "mentions" } },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.room.revision, 2);
    assert.equal(patched.json.room.replyMode.kind, "mentions");

    const stale = await call(server, `/api/rooms/${roomId}`, {
      method: "PATCH",
      body: { revision: 1, name: "旧窗口" },
    });
    assert.equal(stale.status, 409);

    const empty = await call<{ error: { code: string } }>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "p-empty", text: "没人被 @" },
    });
    assert.equal(empty.status, 422);
    assert.equal(empty.json.error.code, "MENTION_REQUIRED");

    const badMention = await call<{ error: { code: string } }>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "p-bad", text: "@不存在 你好" },
    });
    // 不存在的名字不算 mention，在仅 @ 模式下就是缺少 mention（不会静默换人）
    assert.equal(badMention.status, 422);

    const posted = await call<RoomPostCreateResult>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "p-1", text: "@Scout 看下 @Sage 也来" },
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.deepEqual(posted.json.root.turns.map((turn) => turn.botId).sort(), ["sage", "scout"]);
    const stopped = await call<{ room: { id: string; revision: number } }>(server, `/api/rooms/${roomId}/stop`, {
      method: "POST",
      body: {},
    });
    assert.equal(stopped.status, 200);

    // 去掉默认回答者时必须显式给新默认或切换模式
    const reset = await call(server, `/api/rooms/${roomId}`, {
      method: "PATCH",
      body: { revision: 2, replyMode: { kind: "bot", botId: "scout" } },
    });
    assert.equal(reset.status, 200);
    const removeDefault = await call<{ error: { code: string } }>(server, `/api/rooms/${roomId}`, {
      method: "PATCH",
      body: { revision: 3, members: [{ botId: "sage", nickname: "Sage" }] },
    });
    assert.equal(removeDefault.status, 422);

    const removeOk = await call<{ room: { members: Array<{ botId: string }> } }>(server, `/api/rooms/${roomId}`, {
      method: "PATCH",
      body: {
        revision: 3,
        members: [{ botId: "scout", nickname: "Scout" }, { botId: "main", nickname: "主助手" }],
        replyMode: { kind: "bot", botId: "scout" },
      },
    });
    assert.equal(removeOk.status, 200, JSON.stringify(removeOk.json));
    assert.deepEqual(removeOk.json.room.members.map((member) => member.botId).sort(), ["main", "scout"]);

    const deleted = await call(server, `/api/rooms/${roomId}`, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    const gone = await call(server, `/api/rooms/${roomId}/timeline`);
    assert.equal(gone.status, 404);
  } finally {
    await server.close();
  }
});
