import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer, type RunningWebServer } from "@hl/host";
import type { RoomPostCreateResult, RoomRootView, RoomTimelineView } from "@hl/contracts";
import { FakeProvider } from "../fixtures/fake-provider.ts";

async function seedBots(botsDir: string): Promise<void> {
  for (const [id, name, purpose] of [
    ["main", "主助手", "统筹"],
    ["scout", "Scout", "构建分析"],
    ["sage", "Sage", "写发布说明"],
    ["writer", "Writer", "文案"],
    ["editor", "Editor", "校对"],
  ]) {
    const dir = path.join(botsDir, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "bot.json"),
      JSON.stringify({ schemaVersion: 1, id, name, purpose, status: "active" }),
      "utf8",
    );
  }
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
  tries = 200,
): Promise<RoomTimelineView> {
  let last: RoomTimelineView | null = null;
  for (let i = 0; i < tries; i += 1) {
    const response = await call<RoomTimelineView>(server, `/api/rooms/${roomId}/timeline`);
    if (response.status === 200) {
      last = response.json;
      if (predicate(last)) return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timeline condition not met: ${label}; last=${JSON.stringify(last)?.slice(0, 1500)}`);
}

function allTurns(view: RoomTimelineView) {
  return view.items.flatMap((item) => (item.kind === "root" && item.root ? item.root.root.turns : []));
}

class BaseTestServer {
  workspace = "";
  server: RunningWebServer | null = null;
  async start(
    provider: Provider,
    options: { allowBash?: boolean; requireToolApproval?: boolean } = {},
  ): Promise<RunningWebServer> {
    this.workspace = await mkdtemp(path.join(os.tmpdir(), "hl-room-flow-"));
    const dataDir = path.join(this.workspace, "web");
    const botsDir = path.join(dataDir, "bots-registry");
    await seedBots(botsDir);
    this.server = await startWebServer({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace: this.workspace,
        maxSteps: 6,
        maxToolCalls: 6,
        maxContextChars: 200_000,
        configPath: null,
      },
      provider,
      allowBash: options.allowBash ?? false,
      requireToolApproval: options.requireToolApproval ?? false,
      dataDir,
      botsDir,
      port: 0,
    });
    return this.server;
  }
}

test("rooms flow: auto-handoff budget, manual wake, scoped room tools and room_read in private chat", async () => {
  const seenTools: string[][] = [];
  const fake = new FakeProvider([
    // private chat first turn (main): just answers and records tools
    [{ type: "text", delta: "私聊回答" }, { type: "done", stopReason: "end" }],
    // room: Scout hands off to Sage, Writer and Editor (budget 2 -> Editor blocked)
    [{ type: "text", delta: "结论出来了。@Sage 写说明，@Writer 写文案，@Editor 校对" }, { type: "done", stopReason: "end" }],
    // Sage / Writer queued handoffs (并发，文本保持通用)
    [{ type: "text", delta: "成员回复完成" }, { type: "done", stopReason: "end" }],
    [{ type: "text", delta: "成员回复完成" }, { type: "done", stopReason: "end" }],
    // Editor manual wake
    [{ type: "text", delta: "成员回复完成" }, { type: "done", stopReason: "end" }],
  ]);
  const provider: Provider = {
    id: "recording",
    async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
      seenTools.push(request.tools.map((tool) => tool.name));
      const system = request.messages[0]?.role === "system" ? request.messages[0].content : "";
      if (system.includes("fact proposals")) {
        yield { type: "text", delta: '{"facts":[]}' };
        yield { type: "done", stopReason: "end" };
        return;
      }
      for await (const event of fake.complete(request)) yield event;
    },
  };
  const harness = new BaseTestServer();
  const server = await harness.start(provider);
  try {
    // 先建群，再做一次私聊，确认 room_read 工具出现在私聊工具集中
    const roomRes = await call<{ room: { id: string } }>(server, "/api/rooms", {
      method: "POST",
      body: {
        name: "发布小组",
        members: [
          { botId: "scout", nickname: "Scout" },
          { botId: "sage", nickname: "Sage" },
          { botId: "writer", nickname: "Writer" },
          { botId: "editor", nickname: "Editor" },
        ],
        replyMode: { kind: "bot", botId: "scout" },
        autoHandoff: { enabled: true, maxAutoTurns: 2 },
      },
    });
    assert.equal(roomRes.status, 201, JSON.stringify(roomRes.json));
    const roomId = roomRes.json.room.id;

    const dm = await call(server, "/api/bots/main/turns", {
      method: "POST",
      body: { input: "用工具检查当前工作区并看看当前目录有什么文件", clientTurnId: "dm-1" },
    });
    assert.ok(dm.status === 200 || dm.status === 202, JSON.stringify(dm.json));
    for (let i = 0; i < 120; i += 1) {
      if (seenTools.some((list) => list.includes("room_read"))) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(seenTools.some((list) => list.includes("room_read")), "私聊 runtime 应暴露 room_read 只读工具: " + JSON.stringify(seenTools));

    const seenBeforeRoom = seenTools.length;
    const posted = await call<RoomPostCreateResult>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "root-budget", text: "Scout 看下并分给其他人" },
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const rootId = posted.json.root.id;

    const afterFirst = await waitTimeline(
      server,
      roomId,
      (view) => {
        const turns = allTurns(view);
        return (
          turns.filter((turn) => turn.status === "done").length === 3 &&
          turns.some((turn) => turn.botId === "writer" && turn.status === "done")
        );
      },
      "queued handoff members done",
    );
    const scoutAfter = allTurns(afterFirst).find((turn) => turn.botId === "scout");
    assert.ok(scoutAfter);
    assert.equal(scoutAfter.handoffs?.find((item) => item.botId === "sage")?.outcome, "queued");
    assert.equal(scoutAfter.handoffs?.find((item) => item.botId === "writer")?.outcome, "queued");
    assert.equal(scoutAfter.handoffs?.find((item) => item.botId === "editor")?.outcome, "blocked");
    assert.ok(!allTurns(afterFirst).some((turn) => turn.botId === "editor"), "预算耗尽的 Editor 不应自动唤醒");

    const woken = await call<{ root: RoomRootView }>(server, `/api/rooms/${roomId}/posts/${rootId}/wake`, {
      method: "POST",
      body: { botId: "editor" },
    });
    assert.equal(woken.status, 200, JSON.stringify(woken.json));
    const done = await waitTimeline(
      server,
      roomId,
      (view) => allTurns(view).some((turn) => turn.botId === "editor" && turn.status === "done"),
      "editor manual wake done",
    );
    const manual = allTurns(done).find((turn) => turn.botId === "editor");
    assert.equal(manual?.trigger, "manual");
    assert.equal(manual?.status, "done");
    const scoutFinal = allTurns(done).find((turn) => turn.botId === "scout");
    assert.equal(scoutFinal?.handoffs?.find((item) => item.botId === "editor")?.outcome, "queued");
    // 已唤醒过的成员不能再次手动唤醒
    const again = await call(server, `/api/rooms/${roomId}/posts/${rootId}/wake`, {
      method: "POST",
      body: { botId: "editor" },
    });
    assert.equal(again.status, 409);

    // 房间 runtime 工具集：无跨作用域/管理/记忆写入工具；私聊 runtime 有 room_read
    const roomTools = seenTools.slice(seenBeforeRoom).find((list) => list.length > 0) ?? [];
    assert.ok(roomTools.length > 0, "room runtime 应至少有一批工具");
    for (const banned of ["bot_delegate", "bot_notify_main", "memory_append", "knowledge_write", "schedule_create", "workflow_create", "bot_create", "mcp_save", "skill_author"]) {
      assert.ok(!roomTools.includes(banned), `room runtime 不应注册 ${banned}`);
    }
    // 私聊后续轮不包含 room_read? 仍然应包含；room runtime 不应注册 room_read（协作工具限制）
    assert.ok(!roomTools.includes("room_read"));
  } finally {
    await server.close();
  }
});

class GatedProvider implements Provider {
  readonly id = "gated";
  private release: (() => void) | null = null;
  private waiters: Array<() => void> = [];
  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "开始处理……" };
    await new Promise<void>((resolve, reject) => {
      if (request.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const timer = setTimeout(resolve, 8000);
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      this.release = resolve;
    });
    if (request.signal?.aborted) {
      yield { type: "done", stopReason: "error" };
      return;
    }
    yield { type: "text", delta: "处理完成" };
    yield { type: "done", stopReason: "end" };
  }
}

test("rooms flow: stop turn stops only that member and leaves others running; stop all has a boundary", async () => {
  const harness = new BaseTestServer();
  const provider = new GatedProvider();
  const server = await harness.start(provider);
  try {
    const roomRes = await call<{ room: { id: string } }>(server, "/api/rooms", {
      method: "POST",
      body: {
        name: "发布小组",
        members: [
          { botId: "scout", nickname: "Scout" },
          { botId: "sage", nickname: "Sage" },
        ],
        replyMode: { kind: "bot", botId: "scout" },
        autoHandoff: { enabled: false, maxAutoTurns: 3 },
      },
    });
    const roomId = roomRes.json.room.id;
    const posted = await call<RoomPostCreateResult>(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "stop-1", text: "@Scout @Sage 一起处理" },
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const running = await waitTimeline(
      server,
      roomId,
      (view) => allTurns(view).filter((turn) => turn.status === "running").length === 2,
      "both turns running",
    );
    const turns = allTurns(running);
    const scout = turns.find((turn) => turn.botId === "scout")!;
    const sage = turns.find((turn) => turn.botId === "sage")!;

    const stoppedOne = await call<{ stoppedTurnIds: string[] }>(server, `/api/rooms/${roomId}/stop`, {
      method: "POST",
      body: { turnId: scout.id },
    });
    assert.equal(stoppedOne.status, 200);
    assert.ok(stoppedOne.json.stoppedTurnIds.includes(scout.id));
    const afterOne = await waitTimeline(
      server,
      roomId,
      (view) => allTurns(view).find((turn) => turn.id === scout.id)?.status === "stopped",
      "scout stopped",
    );
    assert.equal(allTurns(afterOne).find((turn) => turn.id === sage.id)?.status, "running", "停止单个成员不应影响另一位");

    const stopAll = await call<{ stoppedTurnIds: string[] }>(server, `/api/rooms/${roomId}/stop`, {
      method: "POST",
      body: {},
    });
    assert.equal(stopAll.status, 200);
    const afterAll = await waitTimeline(
      server,
      roomId,
      (view) => allTurns(view).find((turn) => turn.id === sage.id)?.status === "stopped",
      "sage stopped by stop-all",
    );
    const stoppedSage = allTurns(afterAll).find((turn) => turn.id === sage.id)!;
    assert.match(stoppedSage.text, /开始处理/);
    assert.equal(stoppedSage.partial, true);
    assert.ok(!stoppedSage.handoffs?.length, "被停止的回合不产生接龙");

    // 停止后旧根帖不再允许手动唤醒，但新用户消息可以继续使用
    const blockedWake = await call(server, `/api/rooms/${roomId}/posts/${posted.json.root.id}/wake`, {
      method: "POST",
      body: { botId: "scout" },
    });
    assert.equal(blockedWake.status, 409);
    const next = await call(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "stop-2", text: "@Scout 新任务" },
    });
    assert.equal(next.status, 201, JSON.stringify(next.json));
  } finally {
    await server.close();
  }
});

test("rooms flow: running turn is marked interrupted after host restart and can be retried manually", async () => {
  const harness = new BaseTestServer();
  const first = await harness.start(new GatedProvider());
  let roomId = "";
  try {
    const roomRes = await call<{ room: { id: string } }>(first, "/api/rooms", {
      method: "POST",
      body: {
        name: "重启小组",
        members: [{ botId: "scout", nickname: "Scout" }, { botId: "sage", nickname: "Sage" }],
        replyMode: { kind: "bot", botId: "scout" },
      },
    });
    roomId = roomRes.json.room.id;
    const posted = await call<RoomPostCreateResult>(first, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "restart-1", text: "开始一个长任务" },
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    await waitTimeline(first, roomId, (view) => allTurns(view).some((turn) => turn.status === "running"), "turn running before restart");
  } finally {
    await first.close();
  }
  const second = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace: harness.workspace,
      maxSteps: 6,
      maxToolCalls: 6,
      maxContextChars: 200_000,
      configPath: null,
    },
    provider: new FakeProvider([[{ type: "text", delta: "重试成功" }, { type: "done", stopReason: "end" }]]),
    allowBash: false,
    dataDir: path.join(harness.workspace, "web"),
    botsDir: path.join(harness.workspace, "web", "bots-registry"),
    port: 0,
  });
  try {
    const afterRestart = await call<RoomTimelineView>(second, `/api/rooms/${roomId}/timeline`);
    assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.json));
    const interrupted = allTurns(afterRestart.json)[0]!;
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.canRetry, true);
    const retried = await call<{ root: RoomRootView }>(second, `/api/rooms/${roomId}/turns/${interrupted.id}/retry`, {
      method: "POST",
      body: {},
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitTimeline(
      second,
      roomId,
      (view) => allTurns(view).some((turn) => turn.attempt === 2 && turn.status === "done"),
      "retry done after restart",
    );
    const retryTurn = allTurns(done).find((turn) => turn.attempt === 2)!;
    assert.equal(retryTurn.text, "重试成功");
  } finally {
    await second.close();
  }
});

test("rooms flow: destructive tool approval is scoped to room turn and shown in /api/approvals", async () => {
  const harness = new BaseTestServer();
  const provider = new FakeProvider([
    [
      { type: "tool_call", call: { id: "call-1", name: "bash", arguments: JSON.stringify({ command: "echo approved-room" }) } },
      { type: "done", stopReason: "tool_use" },
    ],
    [{ type: "text", delta: "命令已执行" }, { type: "done", stopReason: "end" }],
  ]);
  const server = await harness.start(provider, { allowBash: true, requireToolApproval: true });
  try {
    const roomRes = await call<{ room: { id: string } }>(server, "/api/rooms", {
      method: "POST",
      body: {
        name: "命令小组",
        members: [{ botId: "scout", nickname: "Scout" }, { botId: "sage", nickname: "Sage" }],
        replyMode: { kind: "bot", botId: "scout" },
      },
    });
    assert.equal(roomRes.status, 201, JSON.stringify(roomRes.json));
    const roomId = roomRes.json.room.id;
    const posted = await call(server, `/api/rooms/${roomId}/posts`, {
      method: "POST",
      body: { clientPostId: "approve-1", text: "跑一下检查命令" },
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const waiting = await waitTimeline(
      server,
      roomId,
      (view) => view.pendingApprovals.length === 1,
      "room approval requested",
    );
    const approval = waiting.pendingApprovals[0]!;
    assert.equal(approval.botId, "scout");
    assert.ok(approval.tool === "bash");
    const listed = await call<{ approvals: Array<{ id: string; roomId?: string; turnId?: string }> }>(server, "/api/approvals");
    assert.equal(listed.status, 200);
    assert.ok(listed.json.approvals.some((item) => item.id === approval.id && item.roomId === roomId));
    const resolved = await call(server, `/api/approvals/${approval.id}`, { method: "POST", body: { approved: true } });
    assert.equal(resolved.status, 200);
    const done = await waitTimeline(
      server,
      roomId,
      (view) => allTurns(view).some((turn) => turn.status === "done" && turn.text.includes("命令已执行")),
      "approved tool turn done",
    );
    const turn = allTurns(done)[0]!;
    assert.equal(turn.status, "done");
    assert.ok(turn.tools.some((tool) => tool.name === "bash" && tool.state === "done"));
    assert.equal(done.pendingApprovals.length, 0);
    // 私聊会话依然没有群回合记录
    const dm = await call<{ turns: unknown[] }>(server, "/api/bots/scout/conversation");
    assert.equal(dm.json.turns.length, 0);
  } finally {
    await server.close();
  }
});
