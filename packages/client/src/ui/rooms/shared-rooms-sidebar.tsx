import { useEffect, useMemo, useState } from "react";
import type { SharedRoomSummary } from "@hl/contracts";
import { ChevronDownIcon, InboxIcon, PlusIcon } from "../icons.tsx";

const COLLAPSE_KEY = "hl.sidebar.sharedRoomsCollapsed";

function timeLabel(at: number): string {
  const date = new Date(at);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function sharedStatusTone(status: SharedRoomSummary["primaryStatus"]): string {
  if (status === "approval") return "bg-amber-500/15 text-amber-700";
  if (status === "error") return "bg-rose-500/15 text-rose-700";
  if (status === "working") return "bg-[color-mix(in_srgb,var(--accent)_15%,transparent)] text-[var(--accent)]";
  return "bg-black/[0.05] text-zinc-500";
}

function SharedRoomRailButton({
  room,
  active,
  onOpen,
}: {
  room: SharedRoomSummary;
  active: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`${room.name}（共享群聊）`}
      className={
        "relative flex h-9 w-9 items-center justify-center rounded-xl text-[12px] font-semibold text-white transition " +
        (active ? "ring-2 ring-[var(--accent)] ring-offset-1" : "opacity-85 hover:opacity-100")
      }
      style={{ background: "linear-gradient(135deg, #0ea5e9, #6366f1)" }}
    >
      {(room.name || "群").slice(0, 1)}
      {room.unreadCount > 0 ? (
        <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-semibold text-white">
          {room.unreadCount > 99 ? "99+" : room.unreadCount}
        </span>
      ) : room.needsYouCount > 0 ? (
        <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-400 ring-2 ring-[var(--canvas)]" />
      ) : null}
    </button>
  );
}

/** 侧栏「共享群聊」分区：群主/成员共享、悬停显示状态与邀请中心入口。 */
export function SidebarSharedRoomsSection({
  rooms,
  activeRoomId,
  search,
  rail = false,
  inviteCount = 0,
  onOpenRoom,
  onCreateRoom,
  onOpenInviteCenter,
}: {
  rooms: SharedRoomSummary[];
  activeRoomId: string | null;
  search: string;
  rail?: boolean;
  inviteCount?: number;
  onOpenRoom: (roomId: string) => void;
  onCreateRoom: () => void;
  onOpenInviteCenter: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(COLLAPSE_KEY) === "1");
    } catch {
      // ignore
    }
  }, []);

  const toggleCollapsed = (): void => {
    setCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  const query = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!query) return rooms;
    return rooms.filter(
      (room) =>
        room.name.toLowerCase().includes(query) ||
        (room.lastMessage?.text ?? "").toLowerCase().includes(query) ||
        (room.lastMessage?.authorName ?? "").toLowerCase().includes(query) ||
        (room.statusText ?? "").toLowerCase().includes(query),
    );
  }, [rooms, query]);

  const sorted = useMemo(() => {
    const rank = (room: SharedRoomSummary): number => {
      if (room.needsYouCount > 0) return 0;
      if (room.primaryStatus === "working") return 1;
      return 2;
    };
    return [...filtered].sort((a, b) => {
      const diff = rank(a) - rank(b);
      return diff !== 0 ? diff : b.lastActivityAt - a.lastActivityAt;
    });
  }, [filtered]);

  const attentionTotal = filtered.reduce((sum, room) => sum + room.needsYouCount, 0);
  const showList = rail || !collapsed || Boolean(query);

  if (rail) {
    return (
      <div className="mb-2 flex flex-col items-center gap-1.5">
        {sorted.slice(0, 8).map((room) => (
          <SharedRoomRailButton
            key={room.id}
            room={room}
            active={room.id === activeRoomId}
            onOpen={() => onOpenRoom(room.id)}
          />
        ))}
        <button
          type="button"
          onClick={onOpenInviteCenter}
          title={inviteCount > 0 ? `共享群聊邀请中心（${inviteCount} 条新邀请）` : "共享群聊邀请中心"}
          aria-label="共享群聊邀请中心"
          className="relative flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-black/[0.15] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
        >
          <InboxIcon size={13} />
          {inviteCount > 0 ? (
            <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[9px] font-semibold text-white">
              {inviteCount > 99 ? "99+" : inviteCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={onCreateRoom}
          title="新建共享群聊"
          aria-label="新建共享群聊"
          className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-black/[0.15] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
        >
          <PlusIcon size={13} />
        </button>
      </div>
    );
  }

  return (
    <div className="mb-2" data-testid="sidebar-shared-rooms">
      <div className="mb-1 flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed || Boolean(query)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition hover:bg-black/[0.04]"
        >
          <ChevronDownIcon size={10} className={"shrink-0 text-zinc-500 transition " + (!showList ? "-rotate-90" : "")} />
          <span className="truncate text-[12px] font-medium text-zinc-500">
            共享群聊{rooms.length > 0 ? ` · ${filtered.length}` : ""}
          </span>
          {!showList && attentionTotal > 0 ? (
            <span className="inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-amber-500/15 px-1 text-[10.5px] font-semibold leading-4 text-amber-700">
              {attentionTotal > 99 ? "99+" : attentionTotal}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={onOpenInviteCenter}
          title={inviteCount > 0 ? `邀请中心（${inviteCount} 条新邀请）` : "邀请中心"}
          aria-label="共享群聊邀请中心"
          className="relative flex h-7 w-7 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
        >
          <InboxIcon size={12} />
          {inviteCount > 0 ? (
            <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[9px] font-semibold text-white">
              {inviteCount > 99 ? "99+" : inviteCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={onCreateRoom}
          className="flex h-7 w-7 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
          aria-label="新建共享群聊"
          title="新建共享群聊"
        >
          <PlusIcon size={12} />
        </button>
      </div>

      {showList ? (
        sorted.length === 0 ? (
          query ? (
            <div className="px-2.5 py-1.5 text-[11.5px] text-zinc-400">没有匹配的共享群聊</div>
          ) : (
            <button
              type="button"
              onClick={onCreateRoom}
              className="w-full rounded-lg px-2.5 py-2 text-left text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
            >
              新建共享群聊，邀请好友和各自的 Bot
            </button>
          )
        ) : (
          <div className="space-y-0.5">
            {sorted.map((room) => (
              <button
                key={room.id}
                type="button"
                onClick={() => onOpenRoom(room.id)}
                data-shared-room-row={room.id}
                className={
                  "group flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition " +
                  (room.id === activeRoomId ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                }
              >
                <span
                  className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[12px] font-semibold text-white"
                  style={{ background: "linear-gradient(135deg, #0ea5e9, #6366f1)" }}
                >
                  {(room.name || "群").slice(0, 1)}
                  {room.primaryStatus === "approval" ? (
                    <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-amber-400 ring-2 ring-[var(--canvas)]" />
                  ) : room.primaryStatus === "error" ? (
                    <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-rose-500 ring-2 ring-[var(--canvas)]" />
                  ) : room.primaryStatus === "working" ? (
                    <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 animate-pulse rounded-full bg-emerald-400 ring-2 ring-[var(--canvas)]" />
                  ) : null}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1">
                    <span className="truncate text-[12.5px] font-medium text-zinc-800">{room.name}</span>
                    <span className="shrink-0 rounded-full bg-sky-500/10 px-1 text-[9.5px] font-medium text-sky-700">共享</span>
                    <span className="ml-auto shrink-0 text-[10.5px] text-zinc-400">
                      {timeLabel(room.lastActivityAt)}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-1">
                    <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
                      {room.statusText && room.primaryStatus !== "idle"
                        ? room.statusText
                        : room.lastMessage
                          ? `${room.lastMessage.authorName}：${room.lastMessage.text}`
                          : `${room.memberCount} 人 · ${room.botCount} 个 Bot`}
                    </span>
                    {room.statusText && room.primaryStatus !== "idle" ? (
                      <span
                        className={
                          "shrink-0 rounded-full px-1.5 py-px text-[9.5px] font-medium " +
                          sharedStatusTone(room.primaryStatus)
                        }
                      >
                        {room.primaryStatus === "approval"
                          ? "审批"
                          : room.primaryStatus === "error"
                            ? "异常"
                            : "处理中"}
                      </span>
                    ) : null}
                    {room.unreadCount > 0 ? (
                      <span className="inline-flex min-w-[1.05rem] shrink-0 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[9.5px] font-semibold leading-4 text-white">
                        {room.unreadCount > 99 ? "99+" : room.unreadCount}
                      </span>
                    ) : null}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
