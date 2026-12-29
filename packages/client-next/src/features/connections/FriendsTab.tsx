import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  MessageCircle,
  Search,
  ShieldAlert,
  UserPlus,
  Users,
} from "lucide-react";
import type { FriendContactView, FriendGroupView, FriendRequestView, User } from "@hl/contracts";
import { gatewayApi } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  EmptyState,
  FieldLabel,
  IconButton,
  Input,
  Select,
  cn,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { classifyGatewayError, conversationTimeLabel, errorMessage, roleLabel } from "./utils.ts";
import { ResizeHandle, resizablePaneClass, useResizablePane } from "./resizable.tsx";

const COLLAPSED_GROUPS_KEY = "hl.connections.collapsedFriendGroups";

function readCollapsedGroups(): string[] {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_GROUPS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writeCollapsedGroups(groups: string[]): void {
  try {
    window.localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(groups));
  } catch {
    // 本地存储不可用时只保留内存状态
  }
}

type FriendsDetail =
  | { kind: "friend"; id: string }
  | { kind: "requests" }
  | { kind: "blocks" }
  | null;

function PendingCount({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[10px] font-semibold leading-none text-white",
        className,
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function FriendsTab({
  friends,
  groups,
  incoming,
  outgoing,
  blocks,
  onRefresh,
  onOpenDm,
  focusFriendId,
  autoOpenAdd,
  onAutoOpenAddHandled,
}: {
  friends: FriendContactView[];
  groups: FriendGroupView[];
  incoming: FriendRequestView[];
  outgoing: FriendRequestView[];
  blocks: User[];
  onRefresh: () => Promise<void>;
  onOpenDm: (friend: FriendContactView) => void;
  focusFriendId?: string | null;
  autoOpenAdd?: boolean;
  onAutoOpenAddHandled?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() => readCollapsedGroups());
  const [detail, setDetail] = useState<FriendsDetail>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [blockTarget, setBlockTarget] = useState<FriendContactView | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addHandle, setAddHandle] = useState("");
  const [addMessage, setAddMessage] = useState("");
  const [searchResult, setSearchResult] = useState<User | null>(null);
  const [searching, setSearching] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const [editTarget, setEditTarget] = useState<FriendContactView | null>(null);
  const [editRemark, setEditRemark] = useState("");
  const [editGroupId, setEditGroupId] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const { containerRef, paneStyle, handleProps, dragging } = useResizablePane({
    storageKey: "hl.connections.friendsListWidth",
    defaultWidth: 320,
    minWidth: 240,
    maxWidth: 480,
    minDetailWidth: 360,
  });

  const resetAddDialog = useCallback((): void => {
    setAddHandle("");
    setAddMessage("");
    setSearchResult(null);
    setSearching(false);
    setAdding(false);
    setAddError(null);
  }, []);

  useEffect(() => {
    if (focusFriendId) setDetail({ kind: "friend", id: focusFriendId });
  }, [focusFriendId]);

  useEffect(() => {
    if (!autoOpenAdd) return;
    resetAddDialog();
    setAddOpen(true);
    onAutoOpenAddHandled?.();
  }, [autoOpenAdd, onAutoOpenAddHandled, resetAddDialog]);

  const run = async (key: string, action: () => Promise<void>, success?: string): Promise<void> => {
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

  const submitSearch = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const handle = addHandle.trim();
    if (!handle || searching) return;
    setSearching(true);
    setAddError(null);
    setSearchResult(null);
    try {
      const data = await gatewayApi.searchUser(handle);
      setSearchResult(data.user);
    } catch (caught) {
      setAddError(errorMessage(caught, "未找到该用户"));
    } finally {
      setSearching(false);
    }
  };

  const submitAdd = async (): Promise<void> => {
    if (!searchResult || adding) return;
    setAdding(true);
    setAddError(null);
    try {
      const result = await gatewayApi.sendFriendRequest({
        handle: searchResult.name,
        ...(addMessage.trim() ? { message: addMessage.trim() } : {}),
      });
      if (result.autoAccepted) {
        toast.success(`已添加 ${result.autoAccepted.remark || result.autoAccepted.user.name} 为好友`);
      } else {
        toast.success("好友请求已发送");
      }
      setAddOpen(false);
      resetAddDialog();
      await onRefresh();
    } catch (caught) {
      setAddError(errorMessage(caught, "发送好友请求失败"));
    } finally {
      setAdding(false);
    }
  };

  const submitEdit = async (): Promise<void> => {
    if (!editTarget || savingEdit) return;
    setSavingEdit(true);
    try {
      const remark = editRemark.trim();
      await gatewayApi.updateFriend(editTarget.user.id, {
        remark: remark ? remark : null,
        groupId: editGroupId ? editGroupId : null,
      });
      toast.success("已保存好友资料");
      setEditTarget(null);
      await onRefresh();
    } catch (caught) {
      toast.error(errorMessage(caught, "保存失败"));
    } finally {
      setSavingEdit(false);
    }
  };

  const confirmBlock = async (): Promise<void> => {
    if (!blockTarget || busy) return;
    const target = blockTarget;
    setBusy(`block:${target.user.id}`);
    try {
      await gatewayApi.blockUser(target.user.id);
      toast.success(`已拉黑 ${target.user.name}`);
      setBlockTarget(null);
      if (detail?.kind === "friend" && detail.id === target.user.id) setDetail(null);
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
      return (
        (friend.remark ?? "").toLowerCase().includes(keyword) ||
        friend.user.name.toLowerCase().includes(keyword)
      );
    });
  }, [friends, onlineOnly, query]);

  const onlineCount = friends.reduce((count, friend) => count + (friend.online ? 1 : 0), 0);
  const keyword = query.trim();

  const grouped = useMemo(() => {
    const byGroup = new Map<string, FriendContactView[]>();
    const knownIds = new Set(groups.map((group) => group.id));
    for (const friend of filtered) {
      const key = friend.groupId && knownIds.has(friend.groupId) ? friend.groupId : "__ungrouped";
      byGroup.set(key, [...(byGroup.get(key) ?? []), friend]);
    }
    const ordered = [...groups]
      .sort((a, b) => a.order - b.order)
      .map((group) => ({ id: group.id, name: group.name, items: byGroup.get(group.id) ?? [] }))
      .filter((group) => group.items.length > 0);
    const ungrouped = byGroup.get("__ungrouped") ?? [];
    return { ordered, ungrouped };
  }, [filtered, groups]);

  const toggleGroup = (groupId: string): void => {
    setCollapsedGroups((current) => {
      const next = current.includes(groupId)
        ? current.filter((id) => id !== groupId)
        : [...current, groupId];
      writeCollapsedGroups(next);
      return next;
    });
  };

  const groupName = (groupId?: string): string =>
    groupId ? groups.find((group) => group.id === groupId)?.name ?? "未分组" : "未分组";

  const selectedFriend =
    detail?.kind === "friend" ? friends.find((friend) => friend.user.id === detail.id) ?? null : null;

  const openAddDialog = (): void => {
    resetAddDialog();
    setAddOpen(true);
  };

  const openEditDialog = (friend: FriendContactView): void => {
    setEditTarget(friend);
    setEditRemark(friend.remark ?? "");
    setEditGroupId(friend.groupId ?? "");
  };

  const renderFriendRow = (friend: FriendContactView) => {
    const name = friend.remark || friend.user.name;
    const active = detail?.kind === "friend" && detail.id === friend.user.id;
    return (
      <button
        key={friend.user.id}
        type="button"
        title="单击查看资料，双击发消息"
        onClick={() => setDetail({ kind: "friend", id: friend.user.id })}
        onDoubleClick={() => onOpenDm(friend)}
        className={cn(
          "relative flex w-full items-center gap-2.5 px-3 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]",
          active
            ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
            : "hover:bg-[var(--surface-2)]",
        )}
      >
        {active ? (
          <span className="absolute left-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-r bg-[var(--accent)]" />
        ) : null}
        <div className="relative shrink-0">
          <Avatar name={name} seed={friend.user.id} size={36} />
          <span
            className={cn(
              "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--surface-1)]",
              friend.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]",
            )}
            title={friend.online ? "在线" : "离线"}
          />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-[var(--text-1)]">{name}</div>
          <div className="truncate text-[11px] text-[var(--text-3)]">
            {friend.online ? "在线" : "离线"}
            {friend.remark ? ` · 昵称 ${friend.user.name}` : ""}
          </div>
        </div>
      </button>
    );
  };

  return (
    <>
      <div
        ref={containerRef}
        style={paneStyle}
        className="flex min-h-0 flex-1 overflow-hidden max-md:flex-col"
      >
        <aside
          className={cn(
            resizablePaneClass("flex min-h-0 min-w-0 shrink-0 flex-col bg-[var(--surface-1)]"),
            detail ? "max-md:hidden" : "",
          )}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] px-3 py-2.5">
            <div className="relative min-w-0 flex-1">
              <Search
                size={13}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
              />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setQuery("");
                  }
                }}
                placeholder="搜索好友"
                aria-label="搜索好友"
                className="h-8 w-full rounded-lg border border-transparent bg-[var(--surface-2)] pl-8 pr-2 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] transition focus:border-[var(--focus)] focus:bg-[var(--surface-1)] focus:outline-none"
              />
            </div>
            <IconButton
              label="添加好友"
              tooltip="添加好友"
              size="sm"
              variant="secondary"
              onClick={openAddDialog}
            >
              <UserPlus size={15} />
            </IconButton>
          </div>

          <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
            <button
              type="button"
              onClick={() => setDetail({ kind: "requests" })}
              className={cn(
                "flex w-full items-center gap-2.5 border-b border-[var(--hairline)] px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]",
                detail?.kind === "requests"
                  ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                  : "hover:bg-[var(--surface-2)]",
              )}
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]">
                <Users size={17} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-[var(--text-1)]">
                  新的朋友
                </span>
                <span className="block truncate text-[11px] text-[var(--text-3)]">
                  {incoming.length > 0 ? `${incoming.length} 条待处理请求` : "好友请求与通知"}
                </span>
              </span>
              <PendingCount count={incoming.length} />
            </button>

            <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2">
              <span className="text-[11px] font-medium text-[var(--text-3)]">
                好友 · {friends.length}
              </span>
              <button
                type="button"
                onClick={() => setOnlineOnly((value) => !value)}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[10.5px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
                  onlineOnly
                    ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[var(--accent)]"
                    : "border-[var(--hairline)] text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]",
                )}
              >
                仅看在线
                {onlineCount > 0 ? <span className="tabular-nums">· {onlineCount}</span> : null}
              </button>
            </div>

            {friends.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-3)]">
                  <MessageCircle size={18} />
                </div>
                <div className="text-[13px] font-medium text-[var(--text-1)]">还没有好友</div>
                <p className="text-[11.5px] leading-5 text-[var(--text-3)]">
                  点击右上角添加好友，输入对方 Gateway 用户名。
                </p>
                <Button variant="secondary" size="xs" onClick={openAddDialog}>
                  添加好友
                </Button>
              </div>
            ) : filtered.length === 0 ? (
              <div className="px-4 py-8 text-center text-[12px] text-[var(--text-3)]">
                {onlineOnly && !keyword ? "当前没有在线好友" : "没有匹配的好友"}
              </div>
            ) : (
              <div className="pb-3">
                {grouped.ordered.map((group) => {
                  const collapsed = !keyword && collapsedGroups.includes(group.id);
                  return (
                    <section key={group.id}>
                      <button
                        type="button"
                        onClick={() => toggleGroup(group.id)}
                        className="flex w-full items-center gap-1 px-3 py-1.5 text-left text-[11px] font-medium text-[var(--text-3)] transition hover:text-[var(--text-2)]"
                      >
                        <ChevronRight
                          size={12}
                          className={cn("transition-transform", !collapsed && "rotate-90")}
                        />
                        <span className="truncate">{group.name}</span>
                        <span className="tabular-nums opacity-70">· {group.items.length}</span>
                      </button>
                      {collapsed ? null : group.items.map(renderFriendRow)}
                    </section>
                  );
                })}
                {grouped.ordered.length > 0 && grouped.ungrouped.length > 0 ? (
                  <div className="px-3 pb-0.5 pt-1.5 text-[11px] font-medium text-[var(--text-3)]">
                    未分组 · {grouped.ungrouped.length}
                  </div>
                ) : null}
                {grouped.ungrouped.map(renderFriendRow)}
              </div>
            )}

            {blocks.length > 0 ? (
              <button
                type="button"
                onClick={() => setDetail({ kind: "blocks" })}
                className={cn(
                  "flex w-full items-center gap-2.5 border-t border-[var(--hairline)] px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]",
                  detail?.kind === "blocks"
                    ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                    : "hover:bg-[var(--surface-2)]",
                )}
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-3)]">
                  <ShieldAlert size={15} />
                </span>
                <span className="min-w-0 flex-1 text-[13px] font-medium text-[var(--text-1)]">
                  黑名单
                </span>
                <span className="text-[11px] tabular-nums text-[var(--text-3)]">{blocks.length}</span>
              </button>
            ) : null}
          </div>
        </aside>

        <ResizeHandle handleProps={handleProps} dragging={dragging} />

        <section
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-2)]",
            !detail ? "max-md:hidden" : "",
          )}
        >
          {!detail ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<Users size={20} />}
                title="选择一位好友查看资料"
                description="点击左侧好友查看资料，或直接发起私聊。"
              />
            </div>
          ) : detail.kind === "requests" ? (
            <>
              <header className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 sm:px-4">
                <IconButton
                  label="返回通讯录"
                  size="sm"
                  className="md:hidden"
                  onClick={() => setDetail(null)}
                >
                  <ArrowLeft size={16} />
                </IconButton>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                    新的朋友
                  </div>
                  <div className="text-[11px] text-[var(--text-3)]">
                    接受好友请求后即可开始私聊
                  </div>
                </div>
                <Badge tone={incoming.length > 0 ? "brand" : "neutral"}>{incoming.length}</Badge>
              </header>
              <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
                <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4">
                  <section className="overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)]">
                    <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-2.5">
                      <span className="text-[12.5px] font-semibold text-[var(--text-1)]">
                        收到的好友请求
                      </span>
                      <span className="text-[11px] tabular-nums text-[var(--text-3)]">
                        {incoming.length}
                      </span>
                    </div>
                    {incoming.length === 0 ? (
                      <div className="px-4 py-6 text-center text-[12px] text-[var(--text-3)]">
                        暂无收到的好友请求
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--hairline)]">
                        {incoming.map((request) => (
                          <div key={request.id} className="flex items-start gap-2.5 px-4 py-3">
                            <Avatar name={request.from.name} seed={request.from.id} size={36} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="min-w-0 break-words text-[13px] font-medium text-[var(--text-1)]">
                                  {request.from.name}
                                </span>
                                <span className="text-[11px] text-[var(--text-3)]">
                                  {roleLabel(request.from.role)} ·{" "}
                                  {conversationTimeLabel(request.createdAt)}
                                </span>
                              </div>
                              {request.message ? (
                                <div className="mt-1 break-words rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11.5px] leading-4 text-[var(--text-2)]">
                                  {request.message}
                                </div>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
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
                  </section>

                  <section className="overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)]">
                    <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-2.5">
                      <span className="text-[12.5px] font-semibold text-[var(--text-1)]">
                        已发送的请求
                      </span>
                      <span className="text-[11px] tabular-nums text-[var(--text-3)]">
                        {outgoing.length}
                      </span>
                    </div>
                    {outgoing.length === 0 ? (
                      <div className="px-4 py-6 text-center text-[12px] text-[var(--text-3)]">
                        暂无待处理的请求
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--hairline)]">
                        {outgoing.map((request) => (
                          <div key={request.id} className="flex items-center gap-2.5 px-4 py-3">
                            <Avatar name={request.to.name} seed={request.to.id} size={34} />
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
                  </section>
                </div>
              </div>
            </>
          ) : detail.kind === "blocks" ? (
            <>
              <header className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 sm:px-4">
                <IconButton
                  label="返回通讯录"
                  size="sm"
                  className="md:hidden"
                  onClick={() => setDetail(null)}
                >
                  <ArrowLeft size={16} />
                </IconButton>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                    黑名单
                  </div>
                  <div className="text-[11px] text-[var(--text-3)]">
                    被拉黑的用户无法向你发送好友请求或私聊
                  </div>
                </div>
                <Badge tone="neutral">{blocks.length}</Badge>
              </header>
              <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
                <div className="mx-auto w-full max-w-[720px] overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)]">
                  <div className="divide-y divide-[var(--hairline)]">
                    {blocks.map((blocked) => (
                      <div key={blocked.id} className="flex items-center gap-2.5 px-4 py-3">
                        <Avatar name={blocked.name} seed={blocked.id} size={34} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] text-[var(--text-1)]">
                            {blocked.name}
                          </div>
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
                </div>
              </div>
            </>
          ) : selectedFriend ? (
            <>
              <header className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 sm:px-4">
                <IconButton
                  label="返回通讯录"
                  size="sm"
                  className="md:hidden"
                  onClick={() => setDetail(null)}
                >
                  <ArrowLeft size={16} />
                </IconButton>
                <div className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--text-1)]">
                  详细资料
                </div>
              </header>
              <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
                <div className="mx-auto flex w-full max-w-[520px] flex-col gap-3">
                  <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] px-5 pb-5 pt-6 text-center shadow-[var(--shadow-1)]">
                    <div className="relative mx-auto inline-flex">
                      <Avatar
                        name={selectedFriend.remark || selectedFriend.user.name}
                        seed={selectedFriend.user.id}
                        size={64}
                      />
                      <span
                        className={cn(
                          "absolute bottom-0.5 right-0.5 h-3.5 w-3.5 rounded-full border-2 border-[var(--surface-1)]",
                          selectedFriend.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]",
                        )}
                      />
                    </div>
                    <div className="mt-3 text-[16px] font-semibold text-[var(--text-1)]">
                      {selectedFriend.remark || selectedFriend.user.name}
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                      @{selectedFriend.user.name}
                    </div>
                    <div className="mt-2 flex items-center justify-center gap-1.5">
                      <Badge tone={selectedFriend.online ? "success" : "neutral"}>
                        {selectedFriend.online ? "在线" : "离线"}
                      </Badge>
                      <Badge tone="outline">{roleLabel(selectedFriend.user.role)}</Badge>
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)]">
                    <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline)] px-4 py-2.5 text-[12.5px]">
                      <span className="text-[var(--text-3)]">备注</span>
                      <span className="truncate text-[var(--text-1)]">
                        {selectedFriend.remark || "未设置"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline)] px-4 py-2.5 text-[12.5px]">
                      <span className="text-[var(--text-3)]">好友分组</span>
                      <span className="truncate text-[var(--text-1)]">
                        {groupName(selectedFriend.groupId)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-[12.5px]">
                      <span className="text-[var(--text-3)]">成为好友</span>
                      <span className="truncate text-[var(--text-1)]">
                        {new Date(selectedFriend.friendSince).toLocaleDateString("zh-CN")}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2">
                    <Button
                      variant="primary"
                      size="md"
                      className="w-full"
                      icon={<MessageCircle size={14} />}
                      onClick={() => onOpenDm(selectedFriend)}
                    >
                      发消息
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        className="flex-1"
                        onClick={() => openEditDialog(selectedFriend)}
                      >
                        编辑备注与分组
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => setBlockTarget(selectedFriend)}
                      >
                        拉黑
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<Users size={20} />}
                title="好友资料不存在"
                description="该好友可能已被删除或拉黑。"
              />
            </div>
          )}
        </section>
      </div>

      <Modal
        open={addOpen}
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) resetAddDialog();
        }}
        title="添加好友"
        description="通过对方的 Gateway 用户名搜索并发送好友请求"
        size="sm"
        footer={
          searchResult ? (
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setSearchResult(null);
                  setAddMessage("");
                  setAddError(null);
                }}
                disabled={adding}
              >
                重新搜索
              </Button>
              <Button variant="primary" loading={adding} onClick={() => void submitAdd()}>
                发送请求
              </Button>
            </>
          ) : null
        }
      >
        {searchResult ? (
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
              <Avatar name={searchResult.name} seed={searchResult.id} size={42} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-[var(--text-1)]">
                  {searchResult.name}
                </div>
                <div className="text-[11.5px] text-[var(--text-3)]">
                  @{searchResult.name} · {roleLabel(searchResult.role)}
                </div>
              </div>
              <Check size={16} className="text-[var(--success)]" />
            </div>
            <label className="block">
              <FieldLabel htmlFor="add-friend-message">验证消息（可选）</FieldLabel>
              <Input
                id="add-friend-message"
                value={addMessage}
                onChange={(event) => setAddMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitAdd();
                  }
                }}
                placeholder="我是…"
                autoComplete="off"
                disabled={adding}
              />
            </label>
            {addError ? (
              <div className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-2 text-[11.5px] text-[var(--danger)]">
                {addError}
              </div>
            ) : null}
          </div>
        ) : (
          <form onSubmit={(event) => void submitSearch(event)} className="space-y-3">
            <label className="block">
              <FieldLabel htmlFor="add-friend-handle">Gateway 用户名</FieldLabel>
              <Input
                id="add-friend-handle"
                value={addHandle}
                onChange={(event) => {
                  setAddHandle(event.target.value);
                  setAddError(null);
                }}
                placeholder="例如 bob"
                autoComplete="off"
                disabled={searching}
                autoFocus
              />
            </label>
            {addError ? (
              <div className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-2 text-[11.5px] text-[var(--danger)]">
                {addError}
              </div>
            ) : null}
            <div className="flex justify-end">
              <Button
                type="submit"
                variant="primary"
                loading={searching}
                disabled={!addHandle.trim() || searching}
              >
                搜索用户
              </Button>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open && !savingEdit) setEditTarget(null);
        }}
        title="编辑好友资料"
        description={editTarget ? `@${editTarget.user.name}` : undefined}
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setEditTarget(null)}
              disabled={savingEdit}
            >
              取消
            </Button>
            <Button variant="primary" loading={savingEdit} onClick={() => void submitEdit()}>
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="block">
            <FieldLabel htmlFor="edit-friend-remark">备注名</FieldLabel>
            <Input
              id="edit-friend-remark"
              value={editRemark}
              onChange={(event) => setEditRemark(event.target.value)}
              placeholder={editTarget?.user.name ?? ""}
              autoComplete="off"
              disabled={savingEdit}
            />
          </label>
          <label className="block">
            <FieldLabel htmlFor="edit-friend-group">好友分组</FieldLabel>
            <Select
              id="edit-friend-group"
              value={editGroupId}
              onChange={(event) => setEditGroupId(event.target.value)}
              disabled={savingEdit}
            >
              <option value="">未分组</option>
              {[...groups]
                .sort((a, b) => a.order - b.order)
                .map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))}
            </Select>
          </label>
        </div>
      </Modal>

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
    </>
  );
}
