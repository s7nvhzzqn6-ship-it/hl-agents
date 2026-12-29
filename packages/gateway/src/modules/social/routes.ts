/**
 * Gateway social HTTP routes: user search, friend invites, friends,
 * friend requests, blocks, friend groups and contact preferences.
 *
 * Extracted from `server.ts` with the same context/handler shape as the
 * accounts and DM route modules. Framework-free: the handler reads and writes
 * node:http request/response objects through the injected context.
 *
 * Notes on parity with the original inline handlers:
 * - No audit entries are written by these routes in `server.ts`; an optional
 *   `recordAudit` hook is accepted for callers that want to wire auditing later.
 * - Presence and privacy decisions live inside `SocialStore` (and the accounts
 *   module owns `/api/me/privacy`), so no separate presence dependency is needed.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FriendContactView,
  FriendGroupView,
  FriendInviteSummary,
  FriendInviteView,
  FriendRequestView,
  GatewayEvent,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { AuditInput } from "../../audit.ts";

export interface GatewaySocialStoreView {
  searchByHandle(actorUserId: string, handle: string): User | null;
  createFriendInvite(
    userId: string,
    input?: { expiresInMs?: number; maxUses?: number },
  ): Promise<FriendInviteView>;
  listFriendInvites(userId: string): FriendInviteSummary[];
  acceptFriendInvite(userId: string, token: string): Promise<FriendContactView>;
  revokeFriendInvite(userId: string, inviteId: string): Promise<FriendInviteSummary>;
  listFriends(userId: string): FriendContactView[];
  listGroups(userId: string): FriendGroupView[];
  listRequests(userId: string): { incoming: FriendRequestView[]; outgoing: FriendRequestView[] };
  sendRequest(
    fromUserId: string,
    input: { userId?: string; handle?: string; message?: string },
  ): Promise<{ request: FriendRequestView; autoAccepted?: FriendContactView }>;
  acceptRequest(userId: string, requestId: string): Promise<FriendContactView>;
  rejectRequest(userId: string, requestId: string): Promise<FriendRequestView>;
  cancelRequest(userId: string, requestId: string): Promise<FriendRequestView>;
  listBlocks(userId: string): User[];
  blockUser(userId: string, targetUserId: string): Promise<void>;
  unblockUser(userId: string, targetUserId: string): Promise<void>;
  updateContact(
    userId: string,
    friendUserId: string,
    input: {
      remark?: string | null;
      groupId?: string | null;
      pinned?: boolean;
      order?: number | null;
    },
  ): Promise<FriendContactView>;
  removeFriend(userId: string, friendUserId: string): Promise<void>;
  createGroup(userId: string, name: string): Promise<FriendGroupView>;
  reorderGroups(userId: string, groupIds: string[]): Promise<FriendGroupView[]>;
  renameGroup(userId: string, groupId: string, name: string): Promise<FriendGroupView>;
  deleteGroup(userId: string, groupId: string): Promise<void>;
}

export interface GatewaySocialEventsView {
  publish(userId: string, event: GatewayEvent): void;
}

export interface GatewaySocialRateLimitView {
  consume(userId: string): void;
}

export interface GatewaySocialRouteContext {
  accounts: {
    requireUser(cookieHeader: string | undefined): User;
  };
  social: GatewaySocialStoreView;
  events: GatewaySocialEventsView;
  /** Friend request rate limiter (`friendRequestLimiter.consume(userId)`). */
  friendRequestRateLimit: GatewaySocialRateLimitView;
  /** Friend invite creation rate limiter (`friendInviteLimiter.consume(userId)`). */
  friendInviteRateLimit: GatewaySocialRateLimitView;
  /** Optional audit hook (no social route currently writes an audit entry). */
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

export type GatewaySocialRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
  method: string,
) => Promise<boolean>;

const USERS_SEARCH_PATH = "/api/users/search";
const FRIEND_INVITES_PATH = "/api/friend-invites";
const FRIEND_INVITE_ACCEPT_RE = /^\/api\/friend-invites\/([^/]+)\/accept$/;
const FRIEND_INVITE_RE = /^\/api\/friend-invites\/([^/]+)$/;
const FRIENDS_PATH = "/api/friends";
const FRIEND_REQUESTS_PATH = "/api/friends/requests";
const FRIEND_REQUEST_ACTION_RE = /^\/api\/friends\/requests\/([^/]+)\/(accept|reject|cancel)$/;
const FRIEND_BLOCKS_PATH = "/api/friends/blocks";
const FRIEND_BLOCK_RE = /^\/api\/friends\/blocks\/([^/]+)$/;
const FRIEND_RE = /^\/api\/friends\/([^/]+)$/;
const FRIEND_GROUPS_PATH = "/api/friend-groups";
const FRIEND_GROUPS_REORDER_PATH = "/api/friend-groups/reorder";
const FRIEND_GROUP_RE = /^\/api\/friend-groups\/([^/]+)$/;

function isSocialRoutePath(pathname: string): boolean {
  return (
    pathname === USERS_SEARCH_PATH ||
    pathname === FRIEND_INVITES_PATH ||
    FRIEND_INVITE_ACCEPT_RE.test(pathname) ||
    FRIEND_INVITE_RE.test(pathname) ||
    pathname === FRIENDS_PATH ||
    pathname === FRIEND_REQUESTS_PATH ||
    FRIEND_REQUEST_ACTION_RE.test(pathname) ||
    pathname === FRIEND_BLOCKS_PATH ||
    FRIEND_BLOCK_RE.test(pathname) ||
    FRIEND_RE.test(pathname) ||
    pathname === FRIEND_GROUPS_PATH ||
    pathname === FRIEND_GROUPS_REORDER_PATH ||
    FRIEND_GROUP_RE.test(pathname)
  );
}

export function createGatewaySocialRoutes(ctx: GatewaySocialRouteContext): GatewaySocialRequestHandler {
  return async (req, res, url, pathname, method) => {
    const normalizedPath = (pathname || url.pathname).replace(/\/+$/, "") || "/";
    if (!isSocialRoutePath(normalizedPath)) return false;

    if (!["GET", "HEAD", "OPTIONS"].includes(method)) ctx.assertSameOrigin(req);

    if (method === "GET" && normalizedPath === USERS_SEARCH_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const found = ctx.social.searchByHandle(user.id, url.searchParams.get("handle") ?? "");
      if (!found) throw new HttpError(404, "USER_NOT_FOUND", "未找到可添加的用户");
      ctx.sendJson(res, 200, { user: found });
      return true;
    }

    // ---- 好友邀请 ----
    if (method === "POST" && normalizedPath === FRIEND_INVITES_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.friendInviteRateLimit.consume(user.id);
      const body = await ctx.readJson(req);
      const invite = await ctx.social.createFriendInvite(user.id, {
        ...(typeof body.expiresInMs === "number" ? { expiresInMs: body.expiresInMs } : {}),
        ...(typeof body.maxUses === "number" ? { maxUses: body.maxUses } : {}),
      });
      ctx.sendJson(res, 201, { invite });
      return true;
    }
    if (method === "GET" && normalizedPath === FRIEND_INVITES_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { invites: ctx.social.listFriendInvites(user.id) });
      return true;
    }
    const friendInviteAccept = FRIEND_INVITE_ACCEPT_RE.exec(normalizedPath);
    if (method === "POST" && friendInviteAccept) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const friend = await ctx.social.acceptFriendInvite(
        user.id,
        decodeURIComponent(friendInviteAccept[1]!),
      );
      const ownerId = friend.user.id;
      ctx.events.publish(ownerId, {
        type: "friend.accepted",
        friend:
          ctx.social.listFriends(ownerId).find((entry) => entry.user.id === user.id) ?? friend,
      });
      ctx.sendJson(res, 200, { friend });
      return true;
    }
    const friendInviteMatch = FRIEND_INVITE_RE.exec(normalizedPath);
    if (method === "DELETE" && friendInviteMatch) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const invite = await ctx.social.revokeFriendInvite(
        user.id,
        decodeURIComponent(friendInviteMatch[1]!),
      );
      ctx.sendJson(res, 200, { invite });
      return true;
    }

    // ---- 好友相关 ----
    if (method === "GET" && normalizedPath === FRIENDS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, {
        friends: ctx.social.listFriends(user.id),
        groups: ctx.social.listGroups(user.id),
      });
      return true;
    }
    if (method === "GET" && normalizedPath === FRIEND_REQUESTS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, ctx.social.listRequests(user.id));
      return true;
    }
    if (method === "POST" && normalizedPath === FRIEND_REQUESTS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.friendRequestRateLimit.consume(user.id);
      const body = await ctx.readJson(req);
      const result = await ctx.social.sendRequest(user.id, {
        ...(typeof body.userId === "string" ? { userId: body.userId } : {}),
        ...(typeof body.handle === "string" ? { handle: body.handle } : {}),
        ...(typeof body.message === "string" ? { message: body.message } : {}),
      });
      if (result.autoAccepted) {
        // 对方之前已经发过请求：直接成为好友，双方各自收到 accepted 事件
        const targetId = result.autoAccepted.user.id;
        ctx.events.publish(targetId, {
          type: "friend.accepted",
          friend:
            ctx.social.listFriends(targetId).find((entry) => entry.user.id === user.id) ??
            result.autoAccepted,
        });
        const myContact = ctx.social
          .listFriends(user.id)
          .find((entry) => entry.user.id === targetId);
        if (myContact) ctx.events.publish(user.id, { type: "friend.accepted", friend: myContact });
      } else {
        ctx.events.publish(result.request.to.id, {
          type: "friend.request",
          request: result.request,
        });
      }
      ctx.sendJson(res, 201, result);
      return true;
    }
    const requestAction = FRIEND_REQUEST_ACTION_RE.exec(normalizedPath);
    if (method === "POST" && requestAction) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const requestId = decodeURIComponent(requestAction[1]!);
      const action = requestAction[2]!;
      if (action === "accept") {
        const friend = await ctx.social.acceptRequest(user.id, requestId);
        ctx.events.publish(friend.user.id, {
          type: "friend.accepted",
          friend:
            ctx.social.listFriends(friend.user.id).find((f) => f.user.id === user.id) ?? friend,
        });
        ctx.sendJson(res, 200, { friend });
        return true;
      }
      const request =
        action === "reject"
          ? await ctx.social.rejectRequest(user.id, requestId)
          : await ctx.social.cancelRequest(user.id, requestId);
      ctx.sendJson(res, 200, { request });
      return true;
    }
    if (method === "GET" && normalizedPath === FRIEND_BLOCKS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { blocks: ctx.social.listBlocks(user.id) });
      return true;
    }
    if (method === "POST" && normalizedPath === FRIEND_BLOCKS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const body = await ctx.readJson(req);
      const targetId = ctx.requireString(body.userId, "userId", 128);
      await ctx.social.blockUser(user.id, targetId);
      ctx.events.publish(targetId, { type: "friend.blocked", userId: user.id });
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }
    const blockMatch = FRIEND_BLOCK_RE.exec(normalizedPath);
    if (method === "DELETE" && blockMatch) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      await ctx.social.unblockUser(user.id, decodeURIComponent(blockMatch[1]!));
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }
    const friendMatch = FRIEND_RE.exec(normalizedPath);
    if (method === "PATCH" && friendMatch) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const friendId = decodeURIComponent(friendMatch[1]!);
      const body = await ctx.readJson(req);
      const friend = await ctx.social.updateContact(user.id, friendId, {
        ...(body.remark !== undefined
          ? { remark: body.remark === null ? null : String(body.remark) }
          : {}),
        ...(body.groupId !== undefined
          ? { groupId: body.groupId === null ? null : String(body.groupId) }
          : {}),
        ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
        ...(body.order !== undefined
          ? { order: body.order === null ? null : Number(body.order) }
          : {}),
      });
      ctx.sendJson(res, 200, { friend });
      return true;
    }
    if (method === "DELETE" && friendMatch) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const friendId = decodeURIComponent(friendMatch[1]!);
      await ctx.social.removeFriend(user.id, friendId);
      ctx.events.publish(friendId, { type: "friend.removed", userId: user.id });
      ctx.sendJson(res, 200, { ok: true });
      return true;
    }

    // ---- 好友分组 ----
    if (method === "GET" && normalizedPath === FRIEND_GROUPS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      ctx.sendJson(res, 200, { groups: ctx.social.listGroups(user.id) });
      return true;
    }
    if (method === "POST" && normalizedPath === FRIEND_GROUPS_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const body = await ctx.readJson(req);
      const group = await ctx.social.createGroup(
        user.id,
        ctx.requireString(body.name, "name", 64),
      );
      ctx.sendJson(res, 201, { group });
      return true;
    }
    if (method === "POST" && normalizedPath === FRIEND_GROUPS_REORDER_PATH) {
      const user = ctx.accounts.requireUser(req.headers.cookie);
      const body = await ctx.readJson(req);
      if (
        !Array.isArray(body.groupIds) ||
        !body.groupIds.every((id) => typeof id === "string")
      ) {
        throw new HttpError(422, "INVALID_GROUP_ORDER", "groupIds 必须是字符串数组");
      }
      const groups = await ctx.social.reorderGroups(user.id, body.groupIds);
      ctx.sendJson(res, 200, { groups });
      return true;
    }
    const groupMatch = FRIEND_GROUP_RE.exec(normalizedPath);
    if (groupMatch) {
      const userId = ctx.accounts.requireUser(req.headers.cookie).id;
      const groupId = decodeURIComponent(groupMatch[1]!);
      if (method === "PATCH") {
        const body = await ctx.readJson(req);
        const group = await ctx.social.renameGroup(
          userId,
          groupId,
          ctx.requireString(body.name, "name", 64),
        );
        ctx.sendJson(res, 200, { group });
        return true;
      }
      if (method === "DELETE") {
        await ctx.social.deleteGroup(userId, groupId);
        ctx.sendJson(res, 200, { ok: true });
        return true;
      }
    }

    return false;
  };
}

/** Convenience wrapper matching the accounts/DM route helper style. */
export function handleGatewaySocialRequest(
  ctx: GatewaySocialRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return createGatewaySocialRoutes(ctx)(req, res, url, pathname, method);
}
