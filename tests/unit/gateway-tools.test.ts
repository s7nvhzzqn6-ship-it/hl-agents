import { test } from "vitest";
import assert from "node:assert/strict";
import type { HostSocialFriendView, HostSocialOverviewView } from "@hl/contracts";
import { GatewaySocialError } from "../../packages/host/src/gateway-social.ts";
import {
  gatewayTools,
  GATEWAY_FRIENDS_TOOL,
  GATEWAY_SEND_DM_TOOL,
} from "../../packages/host/src/manager/tools/gateway-tools.ts";

const toolContext = {
  turnId: "turn",
  runId: "run",
  workspace: ".",
  signal: new AbortController().signal,
  log: () => undefined,
  budget: { maxSteps: 1, maxToolCalls: 1 },
  callId: "call",
};

function friend(overrides: Partial<HostSocialFriendView> & { id: string; name: string }): HostSocialFriendView {
  const { id, name, ...rest } = overrides;
  return {
    user: { id, name, role: "member" },
    friendSince: 1,
    online: false,
    canBotMessage: false,
    ...rest,
  };
}

const overview: HostSocialOverviewView = {
  self: { id: "alice-id", name: "alice", role: "member" },
  friends: [
    friend({ id: "bob-id", name: "bob", remark: "小明", online: true, canBotMessage: true, botMode: "reply", peerAllowsBotReplies: true }),
    friend({ id: "carol-id", name: "carol", remark: "小红", online: false, canBotMessage: false }),
    friend({ id: "dave-id", name: "dave", remark: "小明同学", online: true, canBotMessage: false, botMode: "reply", peerAllowsBotReplies: false }),
  ],
  groups: [],
};

function build(runSend: (input: any) => Promise<any> = async () => ({})) {
  const sent: any[] = [];
  const calls = { overview: 0 };
  const ctx = {
    gatewaySocial: {
      configured: () => true,
      overview: async () => {
        calls.overview += 1;
        return overview;
      },
      sendDm: async (input: any) => {
        sent.push(input);
        return await runSend(input);
      },
    },
    getBotOwner: async () => "alice-id",
  };
  const tools = gatewayTools.buildGatewayTools.call(ctx as never, "main-alice");
  return { tools, sent, calls };
}

test("gateway_friends 返回在线/离线与授权状态，支持 onlineOnly 与关键词筛选", async () => {
  const { tools } = build();
  const list = tools.find((tool) => tool.name === GATEWAY_FRIENDS_TOOL);
  assert.ok(list);
  const all = await list.run({}, toolContext);
  assert.equal(all.ok, true);
  const allData = JSON.parse(all.content);
  assert.equal(allData.totalFriends, 3);
  assert.equal(allData.onlineCount, 2);
  assert.equal(allData.friends[0].online, true);
  assert.equal(allData.friends[0].canBotMessage, true);

  const onlineOnly = await list.run({ onlineOnly: true }, toolContext);
  const onlineData = JSON.parse(onlineOnly.content);
  assert.deepEqual(
    onlineData.friends.map((entry: any) => entry.id),
    ["bob-id", "dave-id"],
  );
  assert.equal(onlineData.onlineCount, 2);

  const filtered = await list.run({ query: "小红" }, toolContext);
  const filteredData = JSON.parse(filtered.content);
  assert.equal(filteredData.matched, 1);
  assert.equal(filteredData.friends[0].name, "carol");
});

test("gateway_send_dm 解析好友（备注/用户名/@handle/id），多个匹配返回候选", async () => {
  const { tools, sent } = build(async () => ({
    message: { id: "m1", conversationId: "dm-1", senderType: "bot", content: "你好", createdAt: 10 },
    conversation: { id: "dm-1", participants: [], unread: 0, createdAt: 1, updatedAt: 10 },
    friend: overview.friends[0]!,
  }));
  const send = tools.find((tool) => tool.name === GATEWAY_SEND_DM_TOOL);
  assert.ok(send);

  const ok = await send.run({ friend: "@bob", message: "你好" }, toolContext);
  assert.equal(ok.ok, true);
  const okData = JSON.parse(ok.content);
  assert.equal(okData.sent, true);
  assert.equal(okData.to.id, "bob-id");
  assert.equal(okData.messageId, "m1");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ownerUserId, "alice-id");
  assert.equal(sent[0].botId, "main-alice");
  assert.equal(sent[0].friendUserId, "bob-id");
  assert.equal(sent[0].content, "你好");

  const ambiguous = await send.run({ friend: "小", message: "你好" }, toolContext);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error?.code, "FRIEND_AMBIGUOUS");
  assert.match(ambiguous.content, /小明.*小明同学|小明同学.*小明/);

  const missing = await send.run({ friend: "不存在", message: "你好" }, toolContext);
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.code, "FRIEND_NOT_FOUND");
  assert.equal(sent.length, 1);
});

test("gateway_send_dm 未授权/对方关闭 Bot 回复时返回可操作提示且不调用发送", async () => {
  const { tools, sent } = build();
  const send = tools.find((tool) => tool.name === GATEWAY_SEND_DM_TOOL);
  assert.ok(send);
  const deniedOff = await send.run({ friend: "carol", message: "hi" }, toolContext);
  assert.equal(deniedOff.ok, false);
  assert.equal(deniedOff.error?.code, "BOT_REPLY_NOT_AUTHORIZED");
  assert.match(deniedOff.content, /自动回复/);

  const deniedPeer = await send.run({ friend: "dave", message: "hi" }, toolContext);
  assert.equal(deniedPeer.ok, false);
  assert.equal(deniedPeer.error?.code, "PEER_BOT_REPLIES_DISABLED");
  assert.equal(sent.length, 0);
});

test("gateway_send_dm 透传 Gateway 错误并映射为可读提示", async () => {
  const { tools } = build(async () => {
    throw new GatewaySocialError(403, "NOT_HOME_HOST", "只有主电脑可以代发");
  });
  const send = tools.find((tool) => tool.name === GATEWAY_SEND_DM_TOOL);
  assert.ok(send);
  const result = await send.run({ friend: "bob", message: "hi" }, toolContext);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "NOT_HOME_HOST");
  assert.match(result.content, /主电脑/);

  const empty = await send.run({ friend: "bob", message: "   " }, toolContext);
  assert.equal(empty.ok, false);
  assert.equal(empty.error?.code, "INVALID_ARGS");
});

test("Gateway 未连接时工具返回清晰错误而不是抛出异常", async () => {
  const ctx = {
    gatewaySocial: {
      configured: () => false,
      overview: async () => {
        throw new GatewaySocialError(0, "GATEWAY_NOT_CONNECTED", "当前未连接 Gateway");
      },
      sendDm: async () => {
        throw new GatewaySocialError(0, "GATEWAY_NOT_CONNECTED", "当前未连接 Gateway");
      },
    },
    getBotOwner: async () => undefined,
  };
  const tools = gatewayTools.buildGatewayTools.call(ctx as never, "main");
  const list = tools.find((tool) => tool.name === GATEWAY_FRIENDS_TOOL);
  assert.ok(list);
  const result = await list.run({}, toolContext);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "GATEWAY_NOT_CONNECTED");
});
