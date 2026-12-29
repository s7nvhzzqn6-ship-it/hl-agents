import { useMemo, useState, type FormEvent } from "react";
import { MessageCircle, UserPlus } from "lucide-react";
import type { FriendContactView, FriendRequestView, User } from "@hl/contracts";
import { gatewayApi } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  FieldLabel,
  Input,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import { classifyGatewayError, errorMessage, roleLabel } from "./utils.ts";

export function FriendsTab({
  friends,
  incoming,
  outgoing,
  blocks,
  onRefresh,
  onOpenDm,
}: {
  friends: FriendContactView[];
  incoming: FriendRequestView[];
  outgoing: FriendRequestView[];
  blocks: User[];
  onRefresh: () => Promise<void>;
  onOpenDm: (friend: FriendContactView) => void;
}) {
  const [query, setQuery] = useState("");
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [addHandle, setAddHandle] = useState("");
  const [addMessage, setAddMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [blockTarget, setBlockTarget] = useState<FriendContactView | null>(null);

  const run = async (
    key: string,
    action: () => Promise<void>,
    success?: string,
  ): Promise<void> => {
    if (busy) return;
    setBusy(key);
    try {
      await action();
      if (success) toast.success(success);
      await onRefresh();
    } catch (caught) {
      if (classifyGatewayError(caught)) await onRefresh();
      else toast.error(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const submitAdd = (event: FormEvent): void => {
    event.preventDefault();
    const handle = addHandle.trim();
    if (!handle || busy) return;
    void run("add", async () => {
      const result = await gatewayApi.sendFriendRequest({
        handle,
        ...(addMessage.trim() ? { message: addMessage.trim() } : {}),
      });
      setAddHandle("");
      setAddMessage("");
      if (result.autoAccepted) {
        toast.success(
          `已添加 ${result.autoAccepted.remark || result.autoAccepted.user.name} 为好友`,
        );
      } else {
        toast.success("好友请求已发送");
      }
    });
  };

  const confirmBlock = async (): Promise<void> => {
    if (!blockTarget || busy) return;
    const target = blockTarget;
    setBusy(`block:${target.user.id}`);
    try {
      await gatewayApi.blockUser(target.user.id);
      toast.success(`已拉黑 ${target.user.name}`);
      setBlockTarget(null);
      await onRefresh();
    } catch (caught) {
      if (classifyGatewayError(caught)) await onRefresh();
      else toast.error(errorMessage(caught));
      setBlockTarget(null);
    } finally {
      setBusy(null);
    }
  };

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return friends.filter((friend) => {
      if (onlineOnly && !friend.online) return false;
      if (!keyword) return true;
      return (friend.remark ?? friend.user.name).toLowerCase().includes(keyword);
    });
  }, [friends, onlineOnly, query]);
  const onlineCount = friends.reduce((count, friend) => count + (friend.online ? 1 : 0), 0);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>添加好友</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              通过对方精确的 Gateway 用户名发送好友请求。
            </p>
          </div>
          <UserPlus size={16} className="text-[var(--text-3)]" />
        </CardHeader>
        <CardContent>
          <form onSubmit={submitAdd} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="block">
              <FieldLabel htmlFor="add-friend-handle">用户名 / handle</FieldLabel>
              <Input
                id="add-friend-handle"
                value={addHandle}
                onChange={(event) => setAddHandle(event.target.value)}
                placeholder="例如 bob"
                autoComplete="off"
                disabled={busy !== null}
              />
            </label>
            <label className="block">
              <FieldLabel htmlFor="add-friend-message">验证消息（可选）</FieldLabel>
              <Input
                id="add-friend-message"
                value={addMessage}
                onChange={(event) => setAddMessage(event.target.value)}
                placeholder="我是…"
                autoComplete="off"
                disabled={busy !== null}
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              loading={busy === "add"}
              disabled={busy !== null || !addHandle.trim()}
            >
              发送请求
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>收到的好友请求</CardTitle>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                接受后双方成为好友，可开始私聊
              </p>
            </div>
            <Badge tone={incoming.length > 0 ? "brand" : "neutral"}>{incoming.length}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            {incoming.length === 0 ? (
              <div className="px-4 py-5 text-center text-[12px] text-[var(--text-3)]">
                暂无收到的好友请求
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {incoming.map((request) => (
                  <div key={request.id} className="flex flex-wrap items-center gap-2.5 px-4 py-3">
                    <Avatar name={request.from.name} seed={request.from.id} size={32} />
                    <div className="min-w-[120px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="min-w-0 break-words text-[13px] font-medium text-[var(--text-1)]">
                          {request.from.name}
                        </span>
                        <span className="text-[11px] text-[var(--text-3)]">
                          {roleLabel(request.from.role)}
                        </span>
                      </div>
                      {request.message ? (
                        <div className="mt-1 break-words rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11.5px] leading-4 text-[var(--text-2)]">
                          {request.message}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="primary"
                        size="xs"
                        loading={busy === `accept:${request.id}`}
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `accept:${request.id}`,
                            async () => {
                              await gatewayApi.acceptFriendRequest(request.id);
                            },
                            "已接受好友请求",
                          )
                        }
                      >
                        接受
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={busy === `reject:${request.id}`}
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `reject:${request.id}`,
                            async () => {
                              await gatewayApi.rejectFriendRequest(request.id);
                            },
                            "已拒绝好友请求",
                          )
                        }
                      >
                        拒绝
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>已发送的请求</CardTitle>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">等待对方处理的请求</p>
            </div>
            <Badge tone={outgoing.length > 0 ? "brand" : "neutral"}>{outgoing.length}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            {outgoing.length === 0 ? (
              <div className="px-4 py-5 text-center text-[12px] text-[var(--text-3)]">
                暂无待处理的请求
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {outgoing.map((request) => (
                  <div key={request.id} className="flex items-center gap-2.5 px-4 py-3">
                    <Avatar name={request.to.name} seed={request.to.id} size={32} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-[var(--text-1)]">
                        {request.to.name}
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-3)]">
                        {roleLabel(request.to.role)} · 等待对方验证
                      </div>
                    </div>
                    <Button
                      variant="secondary"
                      size="xs"
                      loading={busy === `cancel:${request.id}`}
                      disabled={busy !== null}
                      onClick={() =>
                        void run(
                          `cancel:${request.id}`,
                          async () => {
                            await gatewayApi.cancelFriendRequest(request.id);
                          },
                          "已撤回好友请求",
                        )
                      }
                    >
                      撤回
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex-wrap">
          <div>
            <CardTitle>好友</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              {friends.length} 位好友 · {onlineCount} 位在线
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索好友…"
              aria-label="搜索好友"
              className="h-8 w-36 sm:w-44"
            />
            <Button
              variant={onlineOnly ? "primary" : "secondary"}
              size="xs"
              onClick={() => setOnlineOnly((value) => !value)}
            >
              仅看在线{onlineCount > 0 ? ` · ${onlineCount}` : ""}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {filtered.length === 0 ? (
            <div className="p-4">
              <EmptyState
                icon={<MessageCircle size={18} />}
                title={
                  friends.length === 0
                    ? "还没有好友"
                    : onlineOnly
                      ? "当前没有在线好友"
                      : "没有匹配的好友"
                }
                description={
                  friends.length === 0
                    ? "在上方输入对方的 Gateway 用户名发送好友请求。"
                    : "调整搜索或筛选条件后再试。"
                }
              />
            </div>
          ) : (
            <div className="divide-y divide-[var(--hairline)]">
              {filtered.map((friend) => {
                const name = friend.remark || friend.user.name;
                return (
                  <div key={friend.user.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <div className="relative shrink-0">
                      <Avatar name={name} seed={friend.user.id} size={38} />
                      <span
                        className={
                          "absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[var(--surface-1)] " +
                          (friend.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]")
                        }
                        title={friend.online ? "在线" : "离线"}
                      />
                    </div>
                    <div className="min-w-[140px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                          {name}
                        </span>
                        <Badge tone={friend.online ? "success" : "neutral"}>
                          {friend.online ? "在线" : "离线"}
                        </Badge>
                        <span className="text-[11px] text-[var(--text-3)]">
                          {roleLabel(friend.user.role)}
                        </span>
                      </div>
                      {friend.remark ? (
                        <div className="truncate text-[11.5px] text-[var(--text-3)]">
                          昵称：{friend.user.name}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button variant="primary" size="xs" onClick={() => onOpenDm(friend)}>
                        私聊
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => setBlockTarget(friend)}
                      >
                        拉黑
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {blocks.length > 0 ? (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>黑名单</CardTitle>
              <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                被拉黑的用户无法向你发送好友请求或私聊
              </p>
            </div>
            <Badge tone="neutral">{blocks.length}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-[var(--hairline)]">
              {blocks.map((blocked) => (
                <div key={blocked.id} className="flex items-center gap-3 px-4 py-3">
                  <Avatar name={blocked.name} seed={blocked.id} size={30} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-[var(--text-1)]">{blocked.name}</div>
                    <div className="text-[11px] text-[var(--text-3)]">
                      {roleLabel(blocked.role)}
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="xs"
                    loading={busy === `unblock:${blocked.id}`}
                    disabled={busy !== null}
                    onClick={() =>
                      void run(
                        `unblock:${blocked.id}`,
                        async () => {
                          await gatewayApi.unblockUser(blocked.id);
                        },
                        "已解除拉黑",
                      )
                    }
                  >
                    解除拉黑
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      <ConfirmDialog
        open={blockTarget !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setBlockTarget(null);
        }}
        title={`拉黑 ${blockTarget ? blockTarget.remark || blockTarget.user.name : ""}？`}
        description="拉黑后对方无法向你发送好友请求或私聊，你可以随时在黑名单中解除。"
        confirmLabel="拉黑"
        destructive
        busy={blockTarget ? busy === `block:${blockTarget.user.id}` : false}
        onConfirm={confirmBlock}
      />
    </div>
  );
}

