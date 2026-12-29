/**
 * Gateway DM / private-chat HTTP routes.
 *
 * Covers user-facing `/api/dm/*` routes (conversations, messages, read cursor,
 * conversation prefs, bot policy, soft delete) and the self-contained host
 * outbound DM endpoints (`/api/host/dm/messages`, `/api/host/dm/drafts`,
 * `/api/host/social/overview`, `/api/host/social/dm`).
 *
 * Extracted from `server.ts` with the same context/handler shape as the
 * accounts and transport route modules. Framework-free: the handler reads and
 * writes node:http request/response objects through the injected context.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  BotDmMode,
  DmBotPolicyView,
  DmConversationView,
  DmImageAttachmentView,
  DmMessageView,
  DmVideoAttachmentView,
  FriendContactView,
  FriendGroupView,
  GatewayEvent,
  GatewayHostEvent,
  User,
} from "@hl/contracts";
import { HttpError, parseDmImageContent, parseDmVideoContent } from "@hl/contracts";
import type { AuditInput } from "../../audit.ts";
import type { DmImageMeta } from "../../dm-images.ts";
import { MAX_DM_IMAGE_BYTES, MAX_DM_VIDEO_BYTES } from "../../dm-images.ts";
import type { GatewayPushPayload } from "../../push.ts";

export interface GatewayDmStoreView {
  openConversation(userId: string, peerUserId: string): Promise<DmConversationView>;
  listConversations(userId: string, options?: { includeArchived?: boolean }): DmConversationView[];
  updateConversationPrefs(
    userId: string,
    conversationId: string,
    input: { muted?: boolean; archived?: boolean },
  ): Promise<DmConversationView>;
  deleteConversationForUser(userId: string, conversationId: string): Promise<void>;
  listMessages(
    userId: string,
    conversationId: string,
    options?: { limit?: number; before?: number },
  ): { messages: DmMessageView[]; hasMore: boolean };
  sendMessage(
    userId: string,
    conversationId: string,
    input: { content: string; clientMessageId?: string },
  ): Promise<{ message: DmMessageView; conversation: DmConversationView }>;
  markRead(
    userId: string,
    conversationId: string,
    input?: { messageId?: string },
  ): Promise<DmConversationView>;
  updateBotPolicy(
    userId: string,
    conversationId: string,
    input: {
      mode?: BotDmMode;
      allowBotReplies?: boolean;
      botCooldownMs?: number;
      botDailyLimit?: number;
    },
  ): Promise<DmConversationView>;
  getConversation(userId: string, conversationId: string): DmConversationView;
  getBotPolicy(userId: string, conversationId: string): DmBotPolicyView;
  isMuted(userId: string, conversationId: string): boolean;
  findConversationBetween(userId: string, peerUserId: string): DmConversationView | null;
}

export interface GatewayDmImagesView {
  save(input: {
    conversationId: string;
    ownerId: string;
    name: string;
    mime: string;
    data: Buffer;
  }): Promise<DmImageAttachmentView>;
  saveVideo(input: {
    conversationId: string;
    ownerId: string;
    name: string;
    mime: string;
    data: Buffer;
    durationMs?: number;
    width?: number;
    height?: number;
  }): Promise<DmVideoAttachmentView>;
  read(id: string): Promise<{ meta: DmImageMeta; data: Buffer } | null>;
}

export interface GatewayDmEventsView {
  publish(userId: string, event: GatewayEvent): void;
  publishMany(userIds: Iterable<string>, event: GatewayEvent): void;
  subscriberCount(userId: string): number;
}

export interface GatewayDmHostsView {
  homeHostId(userId: string): string | undefined;
  isHomeHost(userId: string, hostId: string): boolean;
  verifyHostSecret(hostId: string, hostSecret: string): { id: string; ownerUserId: string };
}

export interface GatewayDmRouteContext {
  accounts: {
    requireUser(cookieHeader: string | undefined): User;
    requireUserById(userId: string): User;
  };
  social: {
    listGroups(userId: string): FriendGroupView[];
    listFriends(userId: string): FriendContactView[];
  };
  dm: GatewayDmStoreView;
  dmImages?: GatewayDmImagesView;
  events: GatewayDmEventsView;
  push: {
    notifyUsers(
      userIds: readonly string[],
      payload: GatewayPushPayload,
    ): Promise<{ sent: number; failed: number }>;
  };
  hosts: GatewayDmHostsView;
  hostEvents: {
    publish(hostId: string, event: GatewayHostEvent): void;
  };
  /** DM send rate limiter (`dmSendLimiter.consume(userId)`). */
  dmSendRateLimit: {
    consume(userId: string): void;
  };
  /**
   * Server helper that sends a bot DM and fans out the user event, offline
   * push and peer-home-host forwarding side effects.
   */
  deliverBotMessage(
    ownerUserId: string,
    input: { botId: string; conversationId: string; content: string; clientMessageId?: string },
  ): Promise<{ message: DmMessageView; conversation: DmConversationView }>;
  /** Optional audit hook (not used by the current DM routes). */
  recordAudit?: (req: IncomingMessage, input: Omit<AuditInput, "ip">) => Promise<void> | void;
  /** Same-origin CSRF guard applied to mutating requests. */
  assertSameOrigin(req: IncomingMessage): void;
  /** HTTP helpers shared with the main server. */
  sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string | string[]>,
  ): void;
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
  requireString(value: unknown, field: string, max?: number): string;
}

export type GatewayDmRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
) => Promise<boolean>;

const DM_CONVERSATIONS_PATH = "/api/dm/conversations";
const DM_PREFS_RE = /^\/api\/dm\/conversations\/([^/]+)\/prefs$/;
const DM_CONVERSATION_RE = /^\/api\/dm\/conversations\/([^/]+)$/;
const DM_MESSAGES_RE = /^\/api\/dm\/conversations\/([^/]+)\/messages$/;
const DM_READ_RE = /^\/api\/dm\/conversations\/([^/]+)\/read$/;
const DM_BOT_POLICY_RE = /^\/api\/dm\/conversations\/([^/]+)\/bot-policy$/;
const DM_IMAGES_RE = /^\/api\/dm\/conversations\/([^/]+)\/images$/;
const DM_VIDEOS_RE = /^\/api\/dm\/conversations\/([^/]+)\/videos$/;
const DM_IMAGE_FILE_RE = /^\/api\/dm\/images\/([^/]+)$/;
const DM_MEDIA_FILE_RE = /^\/api\/dm\/media\/([^/]+)$/;
const HOST_DM_MESSAGES_PATH = "/api/host/dm/messages";
const HOST_SOCIAL_OVERVIEW_PATH = "/api/host/social/overview";
const HOST_SOCIAL_DM_PATH = "/api/host/social/dm";
const HOST_DM_DRAFTS_PATH = "/api/host/dm/drafts";

function isDmRoutePath(pathname: string): boolean {
  return (
    pathname === DM_CONVERSATIONS_PATH ||
    DM_PREFS_RE.test(pathname) ||
    DM_CONVERSATION_RE.test(pathname) ||
    DM_MESSAGES_RE.test(pathname) ||
    DM_READ_RE.test(pathname) ||
    DM_BOT_POLICY_RE.test(pathname) ||
    DM_IMAGES_RE.test(pathname) ||
    DM_VIDEOS_RE.test(pathname) ||
    DM_IMAGE_FILE_RE.test(pathname) ||
    DM_MEDIA_FILE_RE.test(pathname) ||
    pathname === HOST_DM_MESSAGES_PATH ||
    pathname === HOST_SOCIAL_OVERVIEW_PATH ||
    pathname === HOST_SOCIAL_DM_PATH ||
    pathname === HOST_DM_DRAFTS_PATH
  );
}

async function readBinaryBody(
  req: IncomingMessage,
  maxBytes: number,
  tooLargeCode = "MEDIA_TOO_LARGE",
  tooLargeMessage = "文件过大",
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      throw new HttpError(413, tooLargeCode, tooLargeMessage);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseByteRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (!startRaw && !endRaw) return "invalid";
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isFinite(start) || start < 0 || start >= total) return "invalid";
  const end = endRaw ? Math.min(Number(endRaw), total - 1) : total - 1;
  if (!Number.isFinite(end) || end < start) return "invalid";
  return { start, end };
}

function sendStoredMedia(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  meta: DmImageMeta,
  data: Buffer,
): void {
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
  const range = parseByteRange(rangeHeader, data.length);
  const headers: Record<string, string> = {
    "Content-Type": meta.mime,
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    "Accept-Ranges": "bytes",
  };
  if (range === "invalid") {
    res.writeHead(416, { ...headers, "Content-Range": `bytes */${data.length}` });
    res.end();
    return;
  }
  if (range) {
    const chunk = data.subarray(range.start, range.end + 1);
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${range.start}-${range.end}/${data.length}`,
      "Content-Length": String(chunk.length),
    });
    if (method === "HEAD") res.end();
    else res.end(chunk);
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": String(data.length) });
  if (method === "HEAD") res.end();
  else res.end(data);
}

function parsePositiveIntHeader(value: string | string[] | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
}

export function createGatewayDmRoutes(ctx: GatewayDmRouteContext): GatewayDmRequestHandler {
  /** Host 出站接口认证：x-host-id + x-host-secret */
  const verifyHostRequest = (req: IncomingMessage): { id: string; ownerUserId: string } => {
    const hostId = ctx.requireString(req.headers["x-host-id"], "x-host-id", 128);
    const secret = ctx.requireString(req.headers["x-host-secret"], "x-host-secret", 256);
    return ctx.hosts.verifyHostSecret(hostId, secret);
  };

  /** 只有该用户的主电脑（home host）可以代表其主 Bot 读取社交数据或代发私聊 */
  const requireHomeHostOwner = (hostId: string, ownerUserId: string): User => {
    if (!ctx.hosts.isHomeHost(ownerUserId, hostId)) {
      throw new HttpError(403, "NOT_HOME_HOST", "只有用户的主电脑可以操作主 Bot 社交能力");
    }
    return ctx.accounts.requireUserById(ownerUserId);
  };

  return async (req, res, url, pathname, method) => {
    const normalizedPath = (pathname || url.pathname).replace(/\/+$/, "") || "/";
    if (!isDmRoutePath(normalizedPath)) return false;

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) ctx.assertSameOrigin(req);

    // ---- 用户侧私聊 ----
    if (method === "POST" && normalizedPath === DM_CONVERSATIONS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const body = await ctx.readJson(req);
      const conversation = await ctx.dm.openConversation(
        user.id,
        ctx.requireString(body.userId, "userId", 128),
      );
      ctx.sendJson(res, 200, { conversation });
      return true;
    }

    if (method === "GET" && normalizedPath === DM_CONVERSATIONS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const includeArchived =
        url.searchParams.get("includeArchived") === "1" ||
        url.searchParams.get("includeArchived") === "true";
      ctx.sendJson(res, 200, {
        conversations: ctx.dm.listConversations(user.id, { includeArchived }),
      });
      return true;
    }

    const readUploadName = (fallback: string): string => {
      const rawName = req.headers["x-file-name"];
      if (typeof rawName !== "string" || !rawName.trim()) return fallback;
      try {
        return decodeURIComponent(rawName);
      } catch {
        return rawName;
      }
    };

    const dmImageUpload = DM_IMAGES_RE.exec(normalizedPath);
    if (method === "POST" && dmImageUpload) {
      if (!ctx.dmImages) {
        throw new HttpError(503, "IMAGE_UPLOAD_DISABLED", "当前 Gateway 未启用图片上传");
      }
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmImageUpload[1]!);
      ctx.dm.getConversation(user.id, conversationId);
      ctx.dmSendRateLimit.consume(user.id);
      const mime = String(req.headers["content-type"] ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      const data = await readBinaryBody(
        req,
        MAX_DM_IMAGE_BYTES,
        "IMAGE_TOO_LARGE",
        "图片不能超过 8 MB",
      );
      const image = await ctx.dmImages.save({
        conversationId,
        ownerId: user.id,
        name: readUploadName("image"),
        mime,
        data,
      });
      ctx.sendJson(res, 201, { image });
      return true;
    }

    const dmVideoUpload = DM_VIDEOS_RE.exec(normalizedPath);
    if (method === "POST" && dmVideoUpload) {
      if (!ctx.dmImages) {
        throw new HttpError(503, "VIDEO_UPLOAD_DISABLED", "当前 Gateway 未启用视频上传");
      }
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmVideoUpload[1]!);
      ctx.dm.getConversation(user.id, conversationId);
      ctx.dmSendRateLimit.consume(user.id);
      const mime = String(req.headers["content-type"] ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      const data = await readBinaryBody(
        req,
        MAX_DM_VIDEO_BYTES,
        "VIDEO_TOO_LARGE",
        "压缩后的视频不能超过 64 MB",
      );
      const video = await ctx.dmImages.saveVideo({
        conversationId,
        ownerId: user.id,
        name: readUploadName("video"),
        mime,
        data,
        durationMs: parsePositiveIntHeader(req.headers["x-video-duration-ms"]),
        width: parsePositiveIntHeader(req.headers["x-video-width"]),
        height: parsePositiveIntHeader(req.headers["x-video-height"]),
      });
      ctx.sendJson(res, 201, { video });
      return true;
    }

    const dmImageFile = DM_IMAGE_FILE_RE.exec(normalizedPath);
    const dmMediaFile = DM_MEDIA_FILE_RE.exec(normalizedPath);
    if ((method === "GET" || method === "HEAD") && (dmImageFile || dmMediaFile)) {
      if (!ctx.dmImages) {
        throw new HttpError(404, "MEDIA_NOT_FOUND", "媒体文件不存在");
      }
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const id = decodeURIComponent((dmImageFile ?? dmMediaFile)![1]!);
      const stored = await ctx.dmImages.read(id);
      if (!stored) throw new HttpError(404, "MEDIA_NOT_FOUND", "媒体文件不存在");
      // 仅该媒体所属会话的参与者可以读取
      ctx.dm.getConversation(user.id, stored.meta.conversationId);
      sendStoredMedia(req, res, method, stored.meta, stored.data);
      return true;
    }

    const dmPrefs = DM_PREFS_RE.exec(normalizedPath);
    if (method === "PATCH" && dmPrefs) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmPrefs[1]!);
      const body = await ctx.readJson(req);
      const conversation = await ctx.dm.updateConversationPrefs(user.id, conversationId, {
        ...(typeof body.muted === "boolean" ? { muted: body.muted } : {}),
        ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
      });
      ctx.sendJson(res, 200, { conversation });
      return true;
    }

    const dmConversationMatch = DM_CONVERSATION_RE.exec(normalizedPath);
    if (method === "DELETE" && dmConversationMatch) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmConversationMatch[1]!);
      await ctx.dm.deleteConversationForUser(user.id, conversationId);
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }

    const dmMessages = DM_MESSAGES_RE.exec(normalizedPath);
    if (dmMessages) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmMessages[1]!);
      if (method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const beforeRaw = url.searchParams.get("before");
        const before = beforeRaw && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : undefined;
        const result = ctx.dm.listMessages(user.id, conversationId, {
          limit: Number.isFinite(limit) ? limit : 50,
          ...(before !== undefined ? { before } : {}),
        });
        ctx.sendJson(res, 200, result);
        return true;
      }
      if (method === "POST") {
        ctx.dmSendRateLimit.consume(user.id);
        const body = await ctx.readJson(req);
        const content = ctx.requireString(body.content, "content", 4000);
        const imageContent = parseDmImageContent(content);
        if (imageContent) {
          const stored = ctx.dmImages ? await ctx.dmImages.read(imageContent.image.id) : null;
          if (
            !stored ||
            stored.meta.kind !== "image" ||
            stored.meta.conversationId !== conversationId
          ) {
            throw new HttpError(422, "INVALID_IMAGE", "图片不存在或已失效，请重新上传");
          }
        }
        const videoContent = parseDmVideoContent(content);
        if (videoContent) {
          const stored = ctx.dmImages ? await ctx.dmImages.read(videoContent.video.id) : null;
          if (
            !stored ||
            stored.meta.kind !== "video" ||
            stored.meta.conversationId !== conversationId
          ) {
            throw new HttpError(422, "INVALID_VIDEO", "视频不存在或已失效，请重新上传");
          }
        }
        const result = await ctx.dm.sendMessage(user.id, conversationId, {
          content,
          ...(typeof body.clientMessageId === "string"
            ? { clientMessageId: body.clientMessageId }
            : {}),
        });
        const conversation = ctx.dm.getConversation(user.id, conversationId);
        const recipientId = conversation.participants.find((p) => p.id !== user.id)?.id;
        if (recipientId) {
          ctx.events.publish(recipientId, {
            type: "dm.message",
            conversationId,
            message: result.message,
          });
          if (
            ctx.events.subscriberCount(recipientId) === 0 &&
            !ctx.dm.isMuted(recipientId, conversationId)
          ) {
            void ctx.push
              .notifyUsers([recipientId], {
                title: "hl · 新消息",
                body: `${user.name}: ${
                  result.message.image
                    ? "[图片]"
                    : result.message.video
                      ? "[视频]"
                      : String(result.message.content).slice(0, 120)
                }`,
                url: `/?dm=${encodeURIComponent(user.id)}`,
                tag: `dm-${conversationId}`,
              })
              .catch(() => undefined);
          }
          // 主 Bot 监听通道：只投递到接收方的主电脑，且仅当该会话已授予非 off 权限
          const policy = ctx.dm.getBotPolicy(recipientId, conversationId);
          const homeHostId = ctx.hosts.homeHostId(recipientId);
          if (policy.mode !== "off" && homeHostId) {
            ctx.hostEvents.publish(homeHostId, {
              type: "dm.message",
              conversationId,
              ownerUserId: recipientId,
              peerUserId: user.id,
              botMode: policy.mode,
              message: result.message,
              conversation: ctx.dm.getConversation(recipientId, conversationId),
              recentMessages: ctx.dm.listMessages(recipientId, conversationId, { limit: 20 }).messages,
            });
          }
        }
        ctx.events.publish(user.id, {
          type: "dm.message",
          conversationId,
          message: result.message,
        });
        ctx.sendJson(res, 201, result);
        return true;
      }
    }

    const dmRead = DM_READ_RE.exec(normalizedPath);
    if (method === "POST" && dmRead) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmRead[1]!);
      const body = await ctx.readJson(req);
      const conversation = await ctx.dm.markRead(user.id, conversationId, {
        ...(typeof body.messageId === "string" ? { messageId: body.messageId } : {}),
      });
      const otherId = conversation.participants.find((p) => p.id !== user.id)?.id;
      if (otherId) {
        ctx.events.publish(otherId, {
          type: "dm.read",
          conversationId,
          userId: user.id,
          readAt: Date.now(),
        });
      }
      ctx.sendJson(res, 200, { conversation });
      return true;
    }

    const dmBotPolicy = DM_BOT_POLICY_RE.exec(normalizedPath);
    if (method === "PATCH" && dmBotPolicy) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const conversationId = decodeURIComponent(dmBotPolicy[1]!);
      const body = await ctx.readJson(req);
      const conversation = await ctx.dm.updateBotPolicy(user.id, conversationId, {
        ...(typeof body.mode === "string" ? { mode: body.mode as BotDmMode } : {}),
        ...(typeof body.allowBotReplies === "boolean"
          ? { allowBotReplies: body.allowBotReplies }
          : {}),
        ...(typeof body.botCooldownMs === "number" ? { botCooldownMs: body.botCooldownMs } : {}),
        ...(typeof body.botDailyLimit === "number" ? { botDailyLimit: body.botDailyLimit } : {}),
      });
      ctx.sendJson(res, 200, { conversation });
      return true;
    }

    // ---- 主电脑 Host 出站私聊 / 主 Bot 社交能力 ----
    if (method === "POST" && normalizedPath === HOST_DM_MESSAGES_PATH) {
      const host = verifyHostRequest(req);
      const body = await ctx.readJson(req);
      const ownerUserId = ctx.requireString(body.ownerUserId, "ownerUserId", 128);
      requireHomeHostOwner(host.id, ownerUserId);
      const result = await ctx.deliverBotMessage(ownerUserId, {
        botId: ctx.requireString(body.botId, "botId", 128),
        conversationId: ctx.requireString(body.conversationId, "conversationId", 128),
        content: ctx.requireString(body.content, "content", 4000),
        ...(typeof body.clientMessageId === "string"
          ? { clientMessageId: body.clientMessageId }
          : {}),
      });
      ctx.sendJson(res, 201, result);
      return true;
    }

    if (method === "GET" && normalizedPath === HOST_SOCIAL_OVERVIEW_PATH) {
      const host = verifyHostRequest(req);
      const rawOwner = url.searchParams.get("ownerUserId")?.trim();
      const ownerUserId = rawOwner || host.ownerUserId;
      if (ownerUserId.length > 128) throw new HttpError(422, "INVALID_INPUT", "ownerUserId 过长");
      const owner = requireHomeHostOwner(host.id, ownerUserId);
      const groups = ctx.social.listGroups(owner.id);
      const groupNames = new Map(groups.map((group) => [group.id, group.name]));
      const friends = ctx.social.listFriends(owner.id).map((friend) => {
        const conversation = ctx.dm.findConversationBetween(owner.id, friend.user.id);
        const policy = conversation?.botPolicy;
        const groupName = friend.groupId ? groupNames.get(friend.groupId) : undefined;
        return {
          ...friend,
          ...(groupName ? { groupName } : {}),
          ...(conversation ? { conversationId: conversation.id } : {}),
          ...(policy
            ? { botMode: policy.mode, peerAllowsBotReplies: policy.peerAllowsBotReplies }
            : {}),
          canBotMessage: Boolean(policy && policy.mode === "reply" && policy.peerAllowsBotReplies),
        };
      });
      ctx.sendJson(res, 200, { self: owner, friends, groups });
      return true;
    }

    if (method === "POST" && normalizedPath === HOST_SOCIAL_DM_PATH) {
      const host = verifyHostRequest(req);
      const body = await ctx.readJson(req);
      const ownerUserId =
        typeof body.ownerUserId === "string" && body.ownerUserId.trim()
          ? ctx.requireString(body.ownerUserId, "ownerUserId", 128)
          : host.ownerUserId;
      const owner = requireHomeHostOwner(host.id, ownerUserId);
      const friendUserId = ctx.requireString(body.friendUserId, "friendUserId", 128);
      const friend = ctx.social
        .listFriends(owner.id)
        .find((entry) => entry.user.id === friendUserId);
      if (!friend) throw new HttpError(403, "NOT_FRIENDS", "对方不是你的好友，无法发送私聊");
      const conversation = ctx.dm.findConversationBetween(owner.id, friendUserId);
      if (!conversation) {
        throw new HttpError(
          403,
          "BOT_REPLY_NOT_AUTHORIZED",
          "该会话尚未授权主 Bot 发送消息，请先在私聊界面把该好友的主 Bot 权限设为自动回复",
        );
      }
      const result = await ctx.deliverBotMessage(owner.id, {
        botId: ctx.requireString(body.botId, "botId", 128),
        conversationId: conversation.id,
        content: ctx.requireString(body.content, "content", 4000),
        ...(typeof body.clientMessageId === "string"
          ? { clientMessageId: body.clientMessageId }
          : {}),
      });
      ctx.sendJson(res, 201, { ...result, friend });
      return true;
    }

    if (method === "POST" && normalizedPath === HOST_DM_DRAFTS_PATH) {
      const hostId = ctx.requireString(req.headers["x-host-id"], "x-host-id", 128);
      const secret = ctx.requireString(req.headers["x-host-secret"], "x-host-secret", 256);
      const host = ctx.hosts.verifyHostSecret(hostId, secret);
      const body = await ctx.readJson(req);
      const ownerUserId = ctx.requireString(body.ownerUserId, "ownerUserId", 128);
      if (!ctx.hosts.isHomeHost(ownerUserId, host.id)) {
        throw new HttpError(403, "NOT_HOME_HOST", "只有用户的主电脑可以生成主 Bot 私聊草稿");
      }
      const conversationId = ctx.requireString(body.conversationId, "conversationId", 128);
      const policy = ctx.dm.getBotPolicy(ownerUserId, conversationId);
      if (policy.mode !== "draft") {
        throw new HttpError(403, "BOT_DRAFT_NOT_AUTHORIZED", "当前会话未开启主 Bot 草稿模式");
      }
      const content = ctx.requireString(body.content, "content", 4000);
      const botId = ctx.requireString(body.botId, "botId", 128);
      ctx.events.publish(ownerUserId, {
        type: "dm.bot_draft",
        conversationId,
        ownerUserId,
        message: {
          id: "draft-" + Math.random().toString(36).slice(2) + Date.now().toString(36),
          conversationId,
          senderType: "bot",
          senderBotId: botId,
          onBehalfOfUserId: ownerUserId,
          content,
          createdAt: Date.now(),
        },
      });
      const draftConversation = ctx.dm.getConversation(ownerUserId, conversationId);
      const draftPeer = draftConversation.participants.find(
        (participant) => participant.id !== ownerUserId,
      );
      if (
        ctx.events.subscriberCount(ownerUserId) === 0 &&
        !ctx.dm.isMuted(ownerUserId, conversationId)
      ) {
        void ctx.push
          .notifyUsers([ownerUserId], {
            title: "hl · 主 Bot 草稿",
            body: content.slice(0, 120),
            url: draftPeer ? `/?dm=${encodeURIComponent(draftPeer.id)}` : "/",
            tag: `draft-${conversationId}`,
          })
          .catch(() => undefined);
      }
      ctx.sendJson(res, 201, { ok: true });
      return true;
    }

    return false;
  };
}

/** Convenience wrapper matching the accounts/transport route helper style. */
export function handleGatewayDmRequest(
  ctx: GatewayDmRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return createGatewayDmRoutes(ctx)(req, res, url, pathname, method);
}
