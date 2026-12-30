import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import WebSocket from "ws";
import { startGateway } from "@hl/gateway";

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.headers ?? {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, res };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false | null> | T | undefined | false | null, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("waitFor timeout");
}

function connectTunnel(base: string, hostId: string, secret: string): Promise<WebSocket> {
  const url = base.replace(/^http/, "ws") + "/api/host/tunnel";
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { "x-host-id": hostId, "x-host-secret": secret } });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

class SseStream {
  private buffer = "";
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private readonly controller: AbortController;

  private constructor(reader: ReadableStreamDefaultReader<Uint8Array>, controller: AbortController) {
    this.reader = reader;
    this.controller = controller;
  }

  static async open(base: string, pathname: string, headers: Record<string, string>): Promise<SseStream> {
    const controller = new AbortController();
    const res = await fetch(base + pathname, { headers, signal: controller.signal });
    if (res.status !== 200) throw new Error(`SSE ${pathname} -> ${res.status}`);
    return new SseStream(res.body!.getReader(), controller);
  }

  async nextEvent(timeoutMs = 4000): Promise<{ event: string; data: any }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const index = this.buffer.indexOf("\n\n");
      if (index >= 0) {
        const block = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 2);
        const event = /^event: (.+)$/m.exec(block)?.[1];
        const dataLine = /^data: (.+)$/m.exec(block)?.[1];
        if (!event || !dataLine) continue;
        return { event, data: JSON.parse(dataLine) };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("SSE timeout; buffer=" + this.buffer.slice(0, 500));
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE read timeout; buffer=" + this.buffer.slice(0, 500))), remaining)),
      ]);
      if (chunk.done) throw new Error("SSE closed");
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  close(): void {
    this.controller.abort();
  }
}

function turnMap(view: any): Map<string, any> {
  const map = new Map<string, any>();
  for (const item of view.items ?? []) {
    if (item.kind !== "post") continue;
    for (const turn of item.post.turns ?? []) map.set(turn.id, turn);
  }
  return map;
}

test("共享群聊：邀请/加入边界、主人邀请自己的 Bot、主机执行回报、审批隔离、离线跳过与权限", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-shared-rooms-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  const base = gateway.url.replace(/\/$/, "");
  const cleanups: Array<() => void | Promise<void>> = [];
  try {
    assert.ok(gateway.bootstrapToken);
    const boot = await api(base, "POST", "/api/bootstrap", {
      body: { token: gateway.bootstrapToken, username: "admin", password: "admin-pass" },
    });
    assert.equal(boot.status, 200);
    const admin = cookieOf(boot.res);
    for (const name of ["alice", "bob"]) {
      const created = await api(base, "POST", "/api/auth/users", {
        cookie: admin,
        body: { username: name, password: name + "-pass", role: "member" },
      });
      assert.equal(created.status, 201);
    }
    const login = async (name: string): Promise<string> => {
      const res = await api(base, "POST", "/api/auth/login", { body: { username: name, password: name + "-pass" } });
      assert.equal(res.status, 200);
      return cookieOf(res.res);
    };
    const alice = await login("alice");
    const bob = await login("bob");
    const aliceMe = (await api(base, "GET", "/api/auth/me", { cookie: alice })).body.user;
    const bobMe = (await api(base, "GET", "/api/auth/me", { cookie: bob })).body.user;

    // 好友关系
    const req = await api(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
    assert.equal(req.status, 201);
    const accepted = await api(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
    assert.equal(accepted.status, 200);

    // 两台主电脑：隧道在线 + 心跳上报各自的 Bot
    const aliceHost = await api(base, "POST", "/api/hosts", {
      cookie: alice,
      body: { id: "alice-pc", name: "Alice PC", platform: "win32" },
    });
    const bobHost = await api(base, "POST", "/api/hosts", {
      cookie: bob,
      body: { id: "bob-pc", name: "Bob PC", platform: "win32" },
    });
    assert.equal(aliceHost.status, 201);
    assert.equal(bobHost.status, 201);
    const aliceHeaders = { "x-host-id": "alice-pc", "x-host-secret": aliceHost.body.hostSecret as string };
    const bobHeaders = { "x-host-id": "bob-pc", "x-host-secret": bobHost.body.hostSecret as string };
    const aliceTunnel = await connectTunnel(base, "alice-pc", aliceHeaders["x-host-secret"]);
    const bobTunnel = await connectTunnel(base, "bob-pc", bobHeaders["x-host-secret"]);
    cleanups.push(() => aliceTunnel.close(), () => bobTunnel.close());
    await waitFor(() => gateway.tunnel.has("alice-pc") && gateway.tunnel.has("bob-pc"));
    await api(base, "POST", "/api/host/heartbeat", {
      headers: aliceHeaders,
      body: { bots: [{ id: "a-bot", name: "AliceBot", group: "项目管理" }] },
    });
    await api(base, "POST", "/api/host/heartbeat", {
      headers: bobHeaders,
      body: { bots: [{ id: "b-bot", name: "BobBot", group: "写代码" }] },
    });
    const aliceHostSse = await SseStream.open(base, "/api/host/events", aliceHeaders);
    const bobHostSse = await SseStream.open(base, "/api/host/events", bobHeaders);
    cleanups.push(() => aliceHostSse.close(), () => bobHostSse.close());
    await new Promise((resolve) => setTimeout(resolve, 60));

    // 创建群聊：只带 Alice 自己的 Bot，默认仅 @ 唤醒
    const created = await api(base, "POST", "/api/rooms", {
      cookie: alice,
      body: { name: "共享发布群", botIds: ["a-bot"], replyMode: "mentions" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const roomId = created.body.room.id as string;
    assert.equal(created.body.room.members.filter((m: any) => m.kind === "user").length, 1);
    assert.equal(created.body.room.members.filter((m: any) => m.kind === "bot").length, 1);

    // 加入前消息：新成员不可见（API / timeline / Bot transcript 边界）
    const beforeJoin = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p0", text: "@Alice 加入之前的秘密消息" },
    });
    assert.equal(beforeJoin.status, 201);
    assert.equal(beforeJoin.body.post.turns.length, 0);

    // 邀请 Bob（附带请带 Bot）
    const invite = await api(base, "POST", `/api/rooms/${roomId}/invite-users`, {
      cookie: alice,
      body: { userIds: [bobMe.id], askBot: true, note: "来一起协作" },
    });
    assert.equal(invite.status, 200);
    assert.equal(invite.body.invites.length, 1);
    assert.equal(invite.body.invites[0].askBot, true);

    // 接受前不能看时间线
    const beforeAccept = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: bob });
    assert.equal(beforeAccept.status, 403);

    const bobInvites = await api(base, "GET", "/api/rooms/invites", { cookie: bob });
    assert.equal(bobInvites.body.incoming.length, 1);
    const inviteId = bobInvites.body.incoming[0].id as string;
    // 其他人不能接受 Bob 的邀请
    const steal = await api(base, "POST", `/api/rooms/invites/${inviteId}/accept`, { cookie: alice });
    assert.equal(steal.status, 403);
    const acceptedInvite = await api(base, "POST", `/api/rooms/invites/${inviteId}/accept`, { cookie: bob });
    assert.equal(acceptedInvite.status, 200);
    assert.equal(acceptedInvite.body.botRequest.kind, "bot_request");

    const bobTimeline0 = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: bob });
    assert.equal(bobTimeline0.status, 200);
    assert.ok(bobTimeline0.body.room.myJoinedSeq > 0);
    const bobTexts0 = bobTimeline0.body.items.filter((i: any) => i.kind === "post").map((i: any) => i.post.text);
    assert.ok(!bobTexts0.includes("@Alice 加入之前的秘密消息"), "加入前消息不能泄露给新成员");
    const bobPost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: bob,
      body: { clientPostId: "p1", text: "@Alice 我加入后的第一条消息" },
    });
    assert.equal(bobPost.status, 201, JSON.stringify(bobPost.body));
    const aliceTimeline1 = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: alice });
    assert.ok(aliceTimeline1.body.items.some((i: any) => i.kind === "post" && i.post.text === "@Alice 加入之前的秘密消息"));
    assert.ok(aliceTimeline1.body.items.some((i: any) => i.kind === "post" && i.post.text === "@Alice 我加入后的第一条消息"));

    // Bot 只能由主人邀请自己的
    const bobOwnBots = await api(base, "GET", `/api/rooms/my-bots?roomId=${roomId}`, { cookie: bob });
    assert.equal(bobOwnBots.status, 200);
    assert.equal(bobOwnBots.body.bots[0].botId, "b-bot");
    assert.equal(bobOwnBots.body.bots[0].online, true);
    const bobAddAliceBot = await api(base, "POST", `/api/rooms/${roomId}/my-bots`, {
      cookie: bob,
      body: { botId: "a-bot" },
    });
    assert.equal(bobAddAliceBot.status, 403);
    assert.equal(bobAddAliceBot.body.error.code, "BOT_NOT_OWNED");
    const aliceAddBobBot = await api(base, "POST", `/api/rooms/${roomId}/my-bots`, {
      cookie: alice,
      body: { botId: "b-bot" },
    });
    assert.equal(aliceAddBobBot.status, 403);

    const added = await api(base, "POST", `/api/rooms/${roomId}/my-bots`, {
      cookie: bob,
      body: { botId: "b-bot" },
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const aliceRoomView = await api(base, "GET", `/api/rooms/${roomId}`, { cookie: alice });
    const bobBotAliceView = aliceRoomView.body.room.members.find((m: any) => m.kind === "bot" && m.botId === "b-bot");
    assert.equal(bobBotAliceView.homeHostId, undefined, "其他成员视角不应暴露 Bot 主人的 homeHostId");
    const bobRoomView = await api(base, "GET", `/api/rooms/${roomId}`, { cookie: bob });
    const bobBotBobView = bobRoomView.body.room.members.find((m: any) => m.kind === "bot" && m.botId === "b-bot");
    assert.equal(bobBotBobView.respondTo, "mention_only");
    assert.equal(bobBotBobView.allowBotHandoff, false);
    assert.equal(bobBotBobView.capabilityProfile, "safe");
    assert.equal(bobBotBobView.isMine, true);

    // 群主转交需要对方接受（不能单方面生效）
    const transferReq = await api(base, "POST", `/api/rooms/${roomId}/transfer`, {
      cookie: alice,
      body: { targetUserId: bobMe.id },
    });
    assert.equal(transferReq.status, 200, JSON.stringify(transferReq.body));
    assert.equal(transferReq.body.invite.kind, "owner_transfer");
    const bobTransferInvites = await api(base, "GET", "/api/rooms/invites", { cookie: bob });
    const transferInvite = bobTransferInvites.body.incoming.find((item: any) => item.kind === "owner_transfer");
    assert.ok(transferInvite);
    const bobAcceptsTransfer = await api(base, "POST", `/api/rooms/invites/${transferInvite.id}/accept`, { cookie: bob });
    assert.equal(bobAcceptsTransfer.status, 200);
    assert.equal(bobAcceptsTransfer.body.room.ownerUserId, bobMe.id);
    assert.equal(bobAcceptsTransfer.body.room.myRole, "owner");
    const backReq = await api(base, "POST", `/api/rooms/${roomId}/transfer`, {
      cookie: bob,
      body: { targetUserId: aliceMe.id },
    });
    const aliceTransferInvite = (await api(base, "GET", "/api/rooms/invites", { cookie: alice })).body.incoming.find(
      (item: any) => item.kind === "owner_transfer",
    );
    assert.ok(aliceTransferInvite);
    const aliceAcceptsBack = await api(base, "POST", `/api/rooms/invites/${aliceTransferInvite.id}/accept`, { cookie: alice });
    assert.equal(aliceAcceptsBack.status, 200);
    assert.equal(aliceAcceptsBack.body.room.ownerUserId, aliceMe.id);
    assert.equal(backReq.status, 200);

    // 非 Bot 主人不能修改 Bot 群内设置
    const alicePatchBot = await api(base, "PATCH", `/api/rooms/${roomId}/bots/${bobBotBobView.id}`, {
      cookie: alice,
      body: { respondTo: "room_rules" },
    });
    assert.equal(alicePatchBot.status, 403);
    assert.equal(alicePatchBot.body.error.code, "NOT_BOT_OWNER");

    // @BobBot：Gateway 下发任务到 Bob 主机，transcript 不含加入前消息
    const mentionPost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p2", text: "@BobBot 帮我看看这个构建" },
    });
    assert.equal(mentionPost.status, 201, JSON.stringify(mentionPost.body));
    const turn1 = mentionPost.body.post.turns[0];
    assert.equal(turn1.botId, "b-bot");
    assert.equal(turn1.trigger, "mention");
    assert.equal(turn1.status, "queued");
    const jobEvent = await bobHostSse.nextEvent();
    assert.equal(jobEvent.event, "room.turn.requested");
    assert.equal(jobEvent.data.job.turnId, turn1.id);
    assert.equal(jobEvent.data.job.capabilityProfile, "safe");
    assert.ok(!String(jobEvent.data.job.transcript).includes("加入之前的秘密消息"), "Bot transcript 也必须遵守加入边界");

    const report = (status: string, extra: Record<string, unknown> = {}) =>
      api(base, "POST", `/api/host/room-turns/${turn1.id}/report`, {
        headers: bobHeaders,
        body: {
          report: {
            roomId,
            turnId: turn1.id,
            botId: "b-bot",
            botMemberId: bobBotBobView.id,
            sessionId: jobEvent.data.job.sessionId,
            status,
            ...extra,
          },
        },
      });
    assert.equal((await report("started")).status, 200);
    assert.equal((await report("delta", { delta: "正在检查" })).status, 200);
    assert.equal((await report("completed", { text: "构建没问题，可以发布" })).status, 200);
    const afterDone = await waitFor(async () => {
      const view = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: alice });
      const turn = turnMap(view.body).get(turn1.id);
      return turn?.status === "done" ? view.body : null;
    });
    assert.equal(turnMap(afterDone).get(turn1.id).text, "构建没问题，可以发布");

    // 失败详情只给 Bot 主人；其他人看不到 errorMessage，且不能重试
    const failPost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p3", text: "@BobBot 再试一次" },
    });
    const turn2 = failPost.body.post.turns[0];
    const job2 = await bobHostSse.nextEvent();
    assert.equal(job2.data.job.turnId, turn2.id);
    const failReport = await api(base, "POST", `/api/host/room-turns/${turn2.id}/report`, {
      headers: bobHeaders,
      body: {
        report: {
          roomId,
          turnId: turn2.id,
          botId: "b-bot",
          botMemberId: bobBotBobView.id,
          sessionId: job2.data.job.sessionId,
          status: "failed",
          errorMessage: "敏感堆栈 token=secret",
        },
      },
    });
    assert.equal(failReport.status, 200);
    const aliceFailView = await waitFor(async () => {
      const view = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: alice });
      return turnMap(view.body).get(turn2.id)?.status === "failed" ? view.body : null;
    });
    assert.equal(turnMap(aliceFailView).get(turn2.id).errorMessage, undefined);
    const bobFailView = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: bob });
    assert.equal(turnMap(bobFailView.body).get(turn2.id).errorMessage, "敏感堆栈 token=secret");
    const aliceRetry = await api(base, "POST", `/api/rooms/${roomId}/turns/${turn2.id}/retry`, { cookie: alice });
    assert.equal(aliceRetry.status, 403);
    const bobRetry = await api(base, "POST", `/api/rooms/${roomId}/turns/${turn2.id}/retry`, { cookie: bob });
    assert.equal(bobRetry.status, 200, JSON.stringify(bobRetry.body));
    const job2b = await bobHostSse.nextEvent();
    assert.equal(job2b.event, "room.turn.requested");
    const retryTurnId = job2b.data.job.turnId as string;
    assert.notEqual(retryTurnId, turn2.id);
    assert.equal(job2b.data.job.attempt, 2);
    await api(base, "POST", `/api/host/room-turns/${retryTurnId}/report`, {
      headers: bobHeaders,
      body: {
        report: {
          roomId,
          turnId: retryTurnId,
          botId: "b-bot",
          botMemberId: bobBotBobView.id,
          sessionId: job2b.data.job.sessionId,
          status: "completed",
          text: "重试成功",
        },
      },
    });

    // 工具审批：只有 Bot 主人收到详情并可批准，其他人只看到等待标志
    const approvalPost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p4", text: "@BobBot 写个文件" },
    });
    const turn3 = approvalPost.body.post.turns[0];
    const job3 = await bobHostSse.nextEvent();
    assert.equal(job3.data.job.turnId, turn3.id);
    const approvalPromise = api(base, "POST", "/api/host/room-approvals", {
      headers: bobHeaders,
      body: { roomId, turnId: turn3.id, botId: "b-bot", tool: "write", risk: "high", input: "{\"path\":\"a.txt\"}" },
    });
    const bobWaiting = await waitFor(async () => {
      const view = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: bob });
      return view.body.approvalsForMe?.length ? view.body : null;
    });
    const approvalId = bobWaiting.approvalsForMe[0].id as string;
    assert.equal(bobWaiting.approvalsForMe[0].tool, "write");
    const aliceWaiting = await waitFor(async () => {
      const view = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: alice });
      return turnMap(view.body).get(turn3.id)?.status === "waiting_approval" ? view.body : null;
    });
    const aliceTurn3 = turnMap(aliceWaiting).get(turn3.id);
    assert.equal(aliceTurn3.approvalWaitingForOwner, true);
    assert.equal(aliceWaiting.approvalsForMe.length, 0);
    const aliceResolve = await api(base, "POST", `/api/rooms/approvals/${approvalId}`, {
      cookie: alice,
      body: { approved: true },
    });
    assert.equal(aliceResolve.status, 403);
    const bobResolve = await api(base, "POST", `/api/rooms/approvals/${approvalId}`, {
      cookie: bob,
      body: { approved: true },
    });
    assert.equal(bobResolve.status, 200);
    const approvedResult = await approvalPromise;
    assert.equal(approvedResult.status, 200);
    assert.equal(approvedResult.body.approved, true);
    await api(base, "POST", `/api/host/room-turns/${turn3.id}/report`, {
      headers: bobHeaders,
      body: {
        report: {
          roomId,
          turnId: turn3.id,
          botId: "b-bot",
          botMemberId: bobBotBobView.id,
          sessionId: job3.data.job.sessionId,
          status: "completed",
          text: "文件已写入",
        },
      },
    });

    // @所有人 只提醒不唤醒 Bot；人类消息不唤醒 Bot；按群规则回答时也不会唤醒仅 @ 的他人 Bot
    const everyonePost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p5", text: "@所有人 下午开会" },
    });
    assert.equal(everyonePost.body.post.turns.length, 0);
    const modeChange = await api(base, "PATCH", `/api/rooms/${roomId}`, {
      cookie: alice,
      body: { revision: everyonePost.body.room.revision, replyMode: { kind: "all" } },
    });
    assert.equal(modeChange.status, 200, JSON.stringify(modeChange.body));
    const rulePost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p6", text: "大家都看看" },
    });
    assert.equal(rulePost.status, 201, JSON.stringify(rulePost.body));
    assert.deepEqual(
      rulePost.body.post.turns.map((turn: any) => turn.botId),
      ["a-bot"],
      "按群规则回答时只唤醒允许按群规则回答的 Bot（Bob 的 Bot 默认仅 @）",
    );
    const aliceJob = await aliceHostSse.nextEvent();
    assert.equal(aliceJob.event, "room.turn.requested");
    await api(base, "POST", `/api/host/room-turns/${aliceJob.data.job.turnId}/report`, {
      headers: aliceHeaders,
      body: {
        report: {
          roomId,
          turnId: aliceJob.data.job.turnId,
          botId: "a-bot",
          botMemberId: aliceJob.data.job.botMemberId,
          sessionId: aliceJob.data.job.sessionId,
          status: "completed",
          text: "AliceBot 已回复",
        },
      },
    });

    // 离线 Bot：消息保留、回合标记 skipped/offline、不重放积压
    bobTunnel.close();
    await waitFor(() => !gateway.tunnel.has("bob-pc"));
    const offlinePost = await api(base, "POST", `/api/rooms/${roomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "p7", text: "@BobBot 离线还在吗" },
    });
    assert.equal(offlinePost.status, 201);
    const offlineTurn = offlinePost.body.post.turns.find((turn: any) => turn.botId === "b-bot");
    assert.equal(offlineTurn.status, "skipped");
    assert.equal(offlineTurn.skipReason, "offline");

    // 权限矩阵：非群主不能改设置/移除成员；可退群；群主可撤回邀请/解散
    const bobUpdate = await api(base, "PATCH", `/api/rooms/${roomId}`, {
      cookie: bob,
      body: { revision: offlinePost.body.room.revision + 10, name: "改名" },
    });
    assert.equal(bobUpdate.status, 403);
    const bobRemoveAlice = await api(base, "DELETE", `/api/rooms/${roomId}/members/${aliceMe.id}`, { cookie: bob });
    assert.equal(bobRemoveAlice.status, 403);
    const ownerRemoveAlice = await api(base, "DELETE", `/api/rooms/${roomId}/members/${aliceMe.id}`, { cookie: alice });
    assert.equal(ownerRemoveAlice.status, 422);

    const leave = await api(base, "POST", `/api/rooms/${roomId}/leave`, { cookie: bob });
    assert.equal(leave.status, 200);
    const bobAfterLeave = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: bob });
    assert.equal(bobAfterLeave.status, 403);
    const aliceAfterLeave = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: alice });
    assert.equal(aliceAfterLeave.body.room.members.some((m: any) => m.kind === "user" && m.userId === bobMe.id), false);
    assert.equal(aliceAfterLeave.body.room.members.some((m: any) => m.kind === "bot" && m.ownerUserId === bobMe.id), false);

    const reInvite = await api(base, "POST", `/api/rooms/${roomId}/invite-users`, {
      cookie: alice,
      body: { userIds: [bobMe.id] },
    });
    const reInviteId = reInvite.body.invites[0].id as string;
    const revoke = await api(base, "POST", `/api/rooms/invites/${reInviteId}/revoke`, { cookie: alice });
    assert.equal(revoke.status, 200);
    const acceptRevoked = await api(base, "POST", `/api/rooms/invites/${reInviteId}/accept`, { cookie: bob });
    assert.equal(acceptRevoked.status, 404);

    // 本地群聊升级：空共享群可导入文字时间线与已完成 Bot 回复（不重新派发）
    const importRoom = await api(base, "POST", "/api/rooms", {
      cookie: alice,
      body: { name: "从本地升级的群", botIds: ["a-bot"], replyMode: "mentions" },
    });
    assert.equal(importRoom.status, 201, JSON.stringify(importRoom.body));
    const importRoomId = importRoom.body.room.id as string;
    const importBot = importRoom.body.room.members.find((m: any) => m.kind === "bot" && m.botId === "a-bot");
    const imported = await api(base, "POST", `/api/rooms/${importRoomId}/import-timeline`, {
      cookie: alice,
      body: {
        items: [
          {
            kind: "post",
            text: "本地历史消息",
            createdAt: 1_700_000_000_000,
            replies: [{ botId: "a-bot", text: "本地历史 Bot 回复", createdAt: 1_700_000_001_000 }],
          },
          { kind: "notice", text: "本地通知", createdAt: 1_700_000_002_000 },
        ],
      },
    });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const importedTimeline = await api(base, "GET", `/api/rooms/${importRoomId}/timeline`, { cookie: alice });
    assert.equal(importedTimeline.status, 200);
    const importedPostItem = importedTimeline.body.items.find((item: any) => item.kind === "post" && item.post.text === "本地历史消息");
    assert.ok(importedPostItem);
    const importedTurn = importedPostItem.post.turns[0];
    assert.equal(importedTurn.botId, "a-bot");
    assert.equal(importedTurn.status, "done");
    assert.equal(importedTurn.text, "本地历史 Bot 回复");
    assert.equal(importedTurn.botMemberId, importBot.id);
    assert.ok(importedTimeline.body.items.some((item: any) => item.kind === "notice" && item.notice.text === "本地通知"));
    const importAgain = await api(base, "POST", `/api/rooms/${importRoomId}/import-timeline`, {
      cookie: alice,
      body: { items: [{ kind: "notice", text: "重复导入", createdAt: 1 }] },
    });
    assert.equal(importAgain.status, 409);
    assert.equal(importAgain.body.error.code, "ROOM_NOT_EMPTY");
    assert.equal((await api(base, "POST", `/api/rooms/${importRoomId}/dissolve`, { cookie: alice })).status, 200);

    // 共享群聊消息能力：附件上传/读取、仅 @ 校验、引用、编辑、撤回、表情回应、搜索、输入状态与已读游标
    const featureRoom = await api(base, "POST", "/api/rooms", {
      cookie: alice,
      body: { name: "消息功能群", botIds: ["a-bot"], replyMode: "mentions" },
    });
    assert.equal(featureRoom.status, 201, JSON.stringify(featureRoom.body));
    const featureRoomId = featureRoom.body.room.id as string;
    const featureInvite = await api(base, "POST", `/api/rooms/${featureRoomId}/invite-users`, {
      cookie: alice,
      body: { userIds: [bobMe.id] },
    });
    assert.equal(featureInvite.status, 200);
    const featureInviteId = featureInvite.body.invites[0].id as string;
    const uploadRes = await fetch(base + `/api/rooms/${featureRoomId}/uploads?name=notes.txt`, {
      method: "POST",
      headers: { cookie: alice, "content-type": "text/plain" },
      body: "hello attachment",
    });
    assert.equal(uploadRes.status, 201);
    const uploadBody = (await uploadRes.json()) as any;
    const attachmentId = uploadBody.attachment.id as string;
    assert.equal(uploadBody.attachment.kind, "file");
    assert.equal((await fetch(base + `/api/rooms/${featureRoomId}/uploads/${attachmentId}`, { headers: { cookie: bob } })).status, 403);
    const missingMention = await api(base, "POST", `/api/rooms/${featureRoomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "m0", text: "没有提及" },
    });
    assert.equal(missingMention.status, 422);
    assert.equal(missingMention.body.error.code, "MENTION_REQUIRED");
    assert.equal((await api(base, "POST", `/api/rooms/invites/${featureInviteId}/accept`, { cookie: bob })).status, 200);
    const uploadedGet = await fetch(base + `/api/rooms/${featureRoomId}/uploads/${attachmentId}`, { headers: { cookie: bob } });
    assert.equal(uploadedGet.status, 200);
    assert.equal(uploadedGet.headers.get("content-type"), "text/plain");
    assert.equal(await uploadedGet.text(), "hello attachment");
    const attachmentPost = await api(base, "POST", `/api/rooms/${featureRoomId}/posts`, {
      cookie: alice,
      body: {
        clientPostId: "m1",
        text: "@Bob 看附件",
        attachments: [{ id: attachmentId }],
        mentionIds: [],
      },
    });
    assert.equal(attachmentPost.status, 201, JSON.stringify(attachmentPost.body));
    assert.equal(attachmentPost.body.post.attachments[0].name, "notes.txt");
    assert.equal(attachmentPost.body.post.attachments[0].kind, "file");
    const featureReply = await api(base, "POST", `/api/rooms/${featureRoomId}/posts`, {
      cookie: bob,
      body: { clientPostId: "m2", text: "@Alice 收到", replyToPostId: attachmentPost.body.post.id },
    });
    assert.equal(featureReply.status, 201, JSON.stringify(featureReply.body));
    assert.equal(featureReply.body.post.replyTo.id, attachmentPost.body.post.id);
    assert.equal(featureReply.body.post.replyTo.authorName, "alice");
    const editForbidden = await api(base, "PATCH", `/api/rooms/${featureRoomId}/posts/${featureReply.body.post.id}`, {
      cookie: alice,
      body: { text: "改别人的" },
    });
    assert.equal(editForbidden.status, 403);
    const editedReply = await api(base, "PATCH", `/api/rooms/${featureRoomId}/posts/${featureReply.body.post.id}`, {
      cookie: bob,
      body: { text: "@Alice 收到并修改" },
    });
    assert.equal(editedReply.status, 200);
    assert.equal(editedReply.body.post.text, "@Alice 收到并修改");
    assert.ok(editedReply.body.post.editedAt > 0);
    const reacted = await api(base, "POST", `/api/rooms/${featureRoomId}/posts/${featureReply.body.post.id}/reactions`, {
      cookie: alice,
      body: { emoji: "👍" },
    });
    assert.equal(reacted.status, 200);
    assert.deepEqual(reacted.body.post.reactions[0].userIds, [aliceMe.id]);
    const searchRes = await api(base, "GET", `/api/rooms/search?q=${encodeURIComponent("收到并修改")}`, { cookie: bob });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.hits.length, 1);
    assert.equal(searchRes.body.hits[0].roomId, featureRoomId);
    assert.equal(searchRes.body.hits[0].kind, "post");
    const typingRes = await api(base, "POST", `/api/rooms/${featureRoomId}/typing`, { cookie: alice, body: {} });
    assert.equal(typingRes.status, 202);
    const latestFeature = await api(base, "GET", `/api/rooms/${featureRoomId}/timeline`, { cookie: bob });
    const latestSeq = latestFeature.body.lastSeq as number;
    const readMark = await api(base, "POST", `/api/rooms/${featureRoomId}/read`, {
      cookie: bob,
      body: { throughSeq: latestSeq },
    });
    assert.equal(readMark.status, 200);
    const featureTimeline = await api(base, "GET", `/api/rooms/${featureRoomId}/timeline`, { cookie: alice });
    const bobReadState = featureTimeline.body.room.readStates.find((entry: any) => entry.userId === bobMe.id);
    assert.ok(bobReadState && bobReadState.lastReadSeq >= latestSeq);
    const deletedReply = await api(base, "DELETE", `/api/rooms/${featureRoomId}/posts/${featureReply.body.post.id}`, {
      cookie: bob,
    });
    assert.equal(deletedReply.status, 200);
    assert.equal(deletedReply.body.post.deleted, true);
    assert.equal(deletedReply.body.post.text, "");
    const replyToDeleted = await api(base, "POST", `/api/rooms/${featureRoomId}/posts`, {
      cookie: alice,
      body: { clientPostId: "m3", text: "@Bob 回复撤回消息", replyToPostId: featureReply.body.post.id },
    });
    assert.equal(replyToDeleted.status, 409);
    assert.equal(replyToDeleted.body.error.code, "POST_DELETED");
    assert.equal((await api(base, "POST", `/api/rooms/${featureRoomId}/dissolve`, { cookie: alice })).status, 200);

    const dissolve = await api(base, "POST", `/api/rooms/${roomId}/dissolve`, { cookie: alice });
    assert.equal(dissolve.status, 200);
    const gone = await api(base, "GET", `/api/rooms/${roomId}/timeline`, { cookie: alice });
    assert.equal(gone.status, 404);
    const summaries = await api(base, "GET", "/api/rooms", { cookie: alice });
    assert.equal(summaries.body.rooms.length, 0);
  } finally {
    for (const cleanup of cleanups) await Promise.resolve(cleanup()).catch(() => undefined);
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
