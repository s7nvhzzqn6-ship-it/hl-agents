/**
 * 主 Bot 的 Gateway 社交工具（仅 Gateway 模式下用户的主 Bot 注入）：
 * - gateway_friends：查询好友及在线状态；
 * - gateway_send_dm：以主 Bot 身份给好友发私聊（走现有会话授权链）。
 * 通过主电脑 Host 凭证访问 Gateway，不接触用户 cookie。
 */
import type { HostSocialFriendView } from "@hl/contracts";
import type { Tool, ToolResult } from "@hl/agent-core";
import {
  GatewaySocialError,
  type GatewaySocialClient,
} from "../../gateway-social.ts";

export const GATEWAY_FRIENDS_TOOL = "gateway_friends";
export const GATEWAY_SEND_DM_TOOL = "gateway_send_dm";

interface Ctx {
  gatewaySocial?: GatewaySocialClient;
  getBotOwner(botId: string): Promise<string | undefined>;
}

function toolError(code: string, message: string): ToolResult {
  return {
    ok: false,
    content: message,
    error: { code, message, retryable: false },
  };
}

function normalize(value: string): string {
  return value.trim().replace(/^@/, "").toLowerCase();
}

function displayName(friend: HostSocialFriendView): string {
  return friend.remark || friend.user.name;
}

function resolveFriend(
  friends: HostSocialFriendView[],
  query: string,
): { friend: HostSocialFriendView } | { error: string; candidates?: string[] } {
  const raw = query.trim();
  if (!raw) return { error: "请提供好友备注、用户名或 userId" };
  const needle = normalize(raw);
  const exact = friends.filter((friend) => {
    const name = normalize(friend.user.name);
    const remark = friend.remark ? normalize(friend.remark) : "";
    return (
      friend.user.id === raw ||
      friend.user.id.toLowerCase() === needle ||
      name === needle ||
      remark === needle ||
      displayName(friend).toLowerCase() === needle
    );
  });
  if (exact.length === 1) return { friend: exact[0]! };
  if (exact.length > 1) {
    return {
      error: "匹配到多个好友，请用更准确的名字或用户名指定",
      candidates: exact.map((friend) => `${displayName(friend)} (@${friend.user.name}, id=${friend.user.id})`),
    };
  }
  const partial = friends.filter((friend) => {
    const haystack = `${friend.remark ?? ""} ${friend.user.name} ${friend.groupName ?? ""}`.toLowerCase();
    return haystack.includes(needle);
  });
  if (partial.length === 1) return { friend: partial[0]! };
  if (partial.length > 1) {
    return {
      error: "匹配到多个好友，请用更准确的名字或用户名指定",
      candidates: partial.map((friend) => `${displayName(friend)} (@${friend.user.name}, id=${friend.user.id})`),
    };
  }
  return { error: `没有找到好友「${raw}」` };
}

function mapSendError(error: unknown): ToolResult {
  if (error instanceof GatewaySocialError) {
    if (error.code === "BOT_REPLY_NOT_AUTHORIZED") {
      return toolError(
        error.code,
        "该好友的私聊会话尚未授权主 Bot 发消息。请在桌面端打开与对方的私聊，把顶部「主 Bot」权限设为「自动回复」（并确认对方开启了「允许对方 Bot 回复」）后再试。",
      );
    }
    if (error.code === "PEER_BOT_REPLIES_DISABLED") {
      return toolError(error.code, "对方关闭了「允许对方 Bot 回复」，当前无法以主 Bot 身份给 ta 发消息。");
    }
    if (error.code === "NOT_HOME_HOST") {
      return toolError(error.code, "当前电脑不是该账号的主电脑，只有主电脑可以代主 Bot 发私聊。");
    }
    return toolError(error.code, error.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return toolError("GATEWAY_SOCIAL_FAILED", message);
}

export const gatewayTools = {
  /** 仅主 Bot 注入：Gateway 好友在线状态查询与代发私聊 */
  buildGatewayTools(this: Ctx, botId: string): Tool[] {
    const client = (): GatewaySocialClient => {
      if (!this.gatewaySocial) {
        throw new GatewaySocialError(0, "GATEWAY_NOT_CONNECTED", "当前宿主未配置 Gateway 社交连接");
      }
      return this.gatewaySocial;
    };
    return [
      {
        name: GATEWAY_FRIENDS_TOOL,
        description:
          "查询你的 Gateway 好友列表与在线状态。用户问「我好友哪些在线」「谁在线」或需要给好友发消息前先调用它确认好友。 " +
          "可按备注、用户名、分组筛选，onlineOnly=true 只返回在线好友。 " +
          "注意 online=false 可能是好友离线，也可能是对方关闭了「向好友展示在线状态」；不要据此判断对方一定离线。",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "可选：按好友备注、用户名或分组关键词筛选" },
            onlineOnly: { type: "boolean", description: "可选：只返回当前在线的好友" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = (raw ?? {}) as { query?: unknown; onlineOnly?: unknown };
            const query = typeof input.query === "string" ? input.query.trim() : "";
            const onlineOnly = input.onlineOnly === true;
            const ownerUserId = await this.getBotOwner(botId);
            const overview = await client().overview(ownerUserId);
            let friends = overview.friends;
            if (query) {
              const needle = query.toLowerCase();
              friends = friends.filter((friend) =>
                `${friend.remark ?? ""} ${friend.user.name} ${friend.groupName ?? ""} ${friend.user.id}`
                  .toLowerCase()
                  .includes(needle),
              );
            }
            if (onlineOnly) friends = friends.filter((friend) => friend.online);
            const payload = {
              self: { id: overview.self.id, name: overview.self.name },
              totalFriends: overview.friends.length,
              matched: friends.length,
              onlineCount: friends.filter((friend) => friend.online).length,
              friends: friends.map((friend) => ({
                id: friend.user.id,
                name: friend.user.name,
                displayName: displayName(friend),
                ...(friend.remark ? { remark: friend.remark } : {}),
                online: friend.online,
                ...(friend.groupName ? { group: friend.groupName } : {}),
                canBotMessage: friend.canBotMessage,
                ...(friend.botMode ? { botMode: friend.botMode } : {}),
                ...(friend.peerAllowsBotReplies === false ? { peerAllowsBotReplies: false } : {}),
              })),
            };
            return { ok: true, content: JSON.stringify(payload, null, 2) };
          } catch (error) {
            if (error instanceof GatewaySocialError) return toolError(error.code, error.message);
            const message = error instanceof Error ? error.message : String(error);
            return toolError("GATEWAY_FRIENDS_FAILED", message);
          }
        },
      },
      {
        name: GATEWAY_SEND_DM_TOOL,
        description:
          "以主 Bot 身份（显示为用户的 AI 助手）给一位 Gateway 好友发送一条私聊消息。 " +
          "仅在用户明确要求给某位好友发消息时调用；先用 gateway_friends 确认好友与授权状态。 " +
          "friend 支持好友备注、用户名/@handle 或 userId；message 为要发送的正文（最多 4000 字）。 " +
          "需要该好友会话已开启主 Bot「自动回复」且对方允许 Bot 回复，否则会返回明确错误提示。",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            friend: { type: "string", description: "好友备注、用户名（@handle）或 userId" },
            message: { type: "string", description: "要发送的私聊正文，最多 4000 字" },
            clientMessageId: { type: "string", description: "可选：幂等键，重试同一条消息时复用" },
          },
          required: ["friend", "message"],
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = (raw ?? {}) as {
              friend?: unknown;
              message?: unknown;
              clientMessageId?: unknown;
            };
            if (typeof input.friend !== "string" || !input.friend.trim()) {
              return toolError("INVALID_ARGS", "friend 不能为空：请提供好友备注、用户名或 userId");
            }
            if (typeof input.message !== "string" || !input.message.trim()) {
              return toolError("INVALID_ARGS", "message 不能为空");
            }
            if (input.message.length > 4000) {
              return toolError("MESSAGE_TOO_LONG", "消息不能超过 4000 字符");
            }
            const ownerUserId = await this.getBotOwner(botId);
            const overview = await client().overview(ownerUserId);
            const resolved = resolveFriend(overview.friends, input.friend);
            if ("error" in resolved) {
              return {
                ok: false,
                content:
                  resolved.error +
                  (resolved.candidates?.length ? "。候选：" + resolved.candidates.join("；") : ""),
                error: {
                  code: resolved.candidates?.length ? "FRIEND_AMBIGUOUS" : "FRIEND_NOT_FOUND",
                  message: resolved.error,
                  retryable: false,
                },
              };
            }
            const friend = resolved.friend;
            if (!friend.canBotMessage) {
              return mapSendError(
                new GatewaySocialError(
                  403,
                  friend.peerAllowsBotReplies === false
                    ? "PEER_BOT_REPLIES_DISABLED"
                    : "BOT_REPLY_NOT_AUTHORIZED",
                  "当前会话未满足主 Bot 发送条件",
                ),
              );
            }
            const result = await client().sendDm({
              ownerUserId,
              botId,
              friendUserId: friend.user.id,
              content: input.message,
              ...(typeof input.clientMessageId === "string" && input.clientMessageId.trim()
                ? { clientMessageId: input.clientMessageId.trim() }
                : {}),
            });
            return {
              ok: true,
              content: JSON.stringify(
                {
                  sent: true,
                  to: {
                    id: friend.user.id,
                    name: friend.user.name,
                    displayName: displayName(friend),
                    online: friend.online,
                  },
                  messageId: result.message.id,
                  conversationId: result.conversation.id,
                  sender: "bot",
                  createdAt: result.message.createdAt,
                },
                null,
                2,
              ),
            };
          } catch (error) {
            return mapSendError(error);
          }
        },
      },
    ];
  },
};

export type GatewayTools = {
  [K in keyof typeof gatewayTools]: (
    ...args: Parameters<(typeof gatewayTools)[K]>
  ) => ReturnType<(typeof gatewayTools)[K]>;
};
