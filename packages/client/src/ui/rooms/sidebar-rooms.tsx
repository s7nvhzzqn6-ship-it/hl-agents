import { useEffect, useMemo, useState } from "react";
import type { RoomSummary } from "@hl/contracts";
import { ChevronDownIcon, PlusIcon, SettingsIcon } from "../icons.tsx";
import { RoomFaceTile } from "./room-face.tsx";

const PIN_KEY = "hl.rooms.pinned";
const COLLAPSE_KEY = "hl.sidebar.roomsCollapsed";

function readPinned(): string[] {
  try {
    const raw = localStorage.getItem(PIN_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function savePinned(ids: string[]): void {
  try {
    localStorage.setItem(PIN_KEY, JSON.stringify(ids));
  } catch {
    // ignore
  }
}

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

/** 侧栏群聊分区：智能排序（置顶 > 需要你 > 处理中 > 最近活动），状态统一放在头像角与行尾。 */
export function SidebarRoomsSection({
  rooms,
  activeRoomId,
  search,
  rail = false,
  onOpenRoom,
  onCreateRoom,
}: {
  rooms: RoomSummary[];
  activeRoomId: string | null;
  search: string;
  rail?: boolean;
  onOpenRoom: (roomId: string) => void;
  onCreateRoom: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [pinned, setPinned] = useState<string[]>([]);
  const [menuRoomId, setMenuRoomId] = useState<string | null>(null);

  useEffect(() => {
    setPinned(readPinned());
    try {
      setCollapsed(localStorage.getItem(COLLAPSE_KEY) === "1");
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!menuRoomId) return;
    const close = (event: MouseEvent): void => {
      if ((event.target as HTMLElement | null)?.closest(`[data-room-menu="${menuRoomId}"]`)) return;
      setMenuRoomId(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menuRoomId]);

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

  const togglePin = (roomId: string): void => {
    setPinned((current) => {
      const next = current.includes(roomId) ? current.filter((id) => id !== roomId) : [roomId, ...current];
      savePinned(next);
      return next;
    });
    setMenuRoomId(null);
  };

  const query = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!query) return rooms;
    return rooms.filter(
      (room) =>
        room.name.toLowerCase().includes(query) ||
        room.members.some((member) => member.nickname.toLowerCase().includes(query)) ||
        (room.lastReply?.snippet ?? "").toLowerCase().includes(query) ||
        (room.statusText ?? "").toLowerCase().includes(query),
    );
  }, [rooms, query]);

  const sorted = useMemo(() => {
    const rank = (room: RoomSummary): number => {
      if (pinned.includes(room.id)) return 0;
      if (room.needsYouCount > 0) return 1;
      if (room.runningCount > 0 || room.queuedCount > 0) return 2;
      return 3;
    };
    const pinOrder = new Map(pinned.map((id, index) => [id, index]));
    return [...filtered].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 0) return (pinOrder.get(a.id) ?? 0) - (pinOrder.get(b.id) ?? 0);
      return b.lastActivityAt - a.lastActivityAt;
    });
  }, [filtered, pinned]);

  const attentionTotal = filtered.reduce((sum, room) => sum + room.needsYouCount, 0);
  const runningTotal = filtered.reduce((sum, room) => sum + room.runningCount + room.queuedCount, 0);
  const showList = rail || !collapsed || Boolean(query);

  if (rail) {
    return (
      <div className="mb-2 flex flex-col items-center gap-1.5">
        {sorted.slice(0, 8).map((room) => (
          <RoomRailButton key={room.id} room={room} active={room.id === activeRoomId} onOpen={() => onOpenRoom(room.id)} />
        ))}
        <button
          type="button"
          onClick={onCreateRoom}
          title="新建群聊"
          aria-label="新建群聊"
          className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-black/[0.15] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
        >
          <PlusIcon size={13} />
        </button>
      </div>
    );
  }

  return (
    <div className="mb-2" data-testid="sidebar-rooms">
      <div className="mb-1 flex items-center gap-1 px-1">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed || Boolean(query)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition hover:bg-black/[0.04]"
        >
          <ChevronDownIcon
            size={10}
            className={"shrink-0 text-zinc-500 transition " + (!showList ? "-rotate-90" : "")}
          />
          <span className="truncate text-[12px] font-medium text-zinc-500">
            群聊{rooms.length > 0 ? ` · ${filtered.length}` : ""}
          </span>
          {!showList && attentionTotal > 0 ? (
            <span className="inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-amber-500/15 px-1 text-[10.5px] font-semibold leading-4 text-amber-700">
              {attentionTotal > 99 ? "99+" : attentionTotal}
            </span>
          ) : null}
          {!showList && runningTotal > 0 ? (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-zinc-400" title={`${runningTotal} 位成员处理中`}>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
              {runningTotal}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={onCreateRoom}
          className="flex h-7 w-7 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
          aria-label="新建群聊"
          title="新建群聊"
        >
          <PlusIcon size={12} />
        </button>
      </div>

      {showList ? (
        sorted.length === 0 ? (
          query ? (
            <div className="px-2.5 py-1.5 text-[11.5px] text-zinc-400">没有匹配的群聊</div>
          ) : (
            <button
              type="button"
              onClick={onCreateRoom}
              className="w-full rounded-lg px-2.5 py-2 text-left text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
            >
              新建群聊，把多位 Bot 拉进同一个对话
            </button>
          )
        ) : (
          <div className="space-y-0.5">
            {sorted.map((room) => (
              <RoomSidebarRow
                key={room.id}
                room={room}
                active={room.id === activeRoomId}
                pinned={pinned.includes(room.id)}
                menuOpen={menuRoomId === room.id}
                onOpen={() => onOpenRoom(room.id)}
                onToggleMenu={() => setMenuRoomId((current) => (current === room.id ? null : room.id))}
                onTogglePin={() => togglePin(room.id)}
              />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}

function RoomStatusCorner({ room }: { room: RoomSummary }) {
  if (room.needsYouCount > 0) {
    return (
      <span
        className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border-2 border-[var(--sidebar)] bg-amber-500 text-[9px] font-bold leading-none text-white"
        title={room.statusText ?? "需要你处理"}
        aria-label={room.statusText ?? "需要你处理"}
      >
        !
      </span>
    );
  }
  if (room.runningCount > 0) {
    return (
      <span
        className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border-2 border-[var(--sidebar)] bg-[var(--surface-1)]"
        title={room.statusText ?? "处理中"}
        aria-label={room.statusText ?? "处理中"}
      >
        <span className="h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-[var(--accent)] border-t-transparent" />
      </span>
    );
  }
  if (room.queuedCount > 0) {
    return (
      <span
        className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[var(--accent)] bg-[var(--sidebar)]"
        title={room.statusText ?? "排队中"}
        aria-label={room.statusText ?? "排队中"}
      />
    );
  }
  return null;
}

function previewLine(room: RoomSummary): string {
  if (room.statusText) return room.statusText;
  if (room.lastReply) return `${room.lastReply.nickname}：${room.lastReply.snippet}`;
  return "还没有消息";
}

function RoomSidebarRow({
  room,
  active,
  pinned,
  menuOpen,
  onOpen,
  onToggleMenu,
  onTogglePin,
}: {
  room: RoomSummary;
  active: boolean;
  pinned: boolean;
  menuOpen: boolean;
  onOpen: () => void;
  onToggleMenu: () => void;
  onTogglePin: () => void;
}) {
  const line = previewLine(room);
  const hasBadge = room.needsYouCount > 0 || room.unreadCount > 0;
  return (
    <div
      className={
        "source-row group relative mb-0.5 w-full px-2.5 py-2 text-left transition " +
        (active ? "source-row-active" : "")
      }
      onContextMenu={(event) => {
        event.preventDefault();
        onToggleMenu();
      }}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? "true" : undefined}
        aria-label={"打开群聊 " + room.name}
        className="absolute inset-0 rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />
      <div className="pointer-events-none relative flex items-start gap-2.5">
        <div className="relative mt-0.5 shrink-0">
          <RoomFaceTile members={room.members} size={32} />
          <RoomStatusCorner room={room} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {pinned ? (
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0 text-zinc-400" aria-label="已置顶">
                <path d="M12 17v5M7 4h10l-1.5 6 3 2v2h-13v-2l3-2L7 4Z" />
              </svg>
            ) : null}
            <span className={"truncate text-[14px] " + (room.unreadCount > 0 ? "font-semibold text-zinc-900" : "font-medium")}>
              {room.name}
            </span>
            <span className="shrink-0 rounded-full bg-black/[0.05] px-1 text-[9.5px] font-medium text-zinc-500">本地</span>
          </div>
          <div
            className={
              "mt-0.5 truncate text-[12.5px] leading-5 " +
              (room.primaryStatus === "approval" || room.primaryStatus === "error"
                ? "text-amber-700"
                : room.primaryStatus === "working"
                  ? "text-zinc-600"
                  : "text-zinc-500")
            }
            title={line}
          >
            {line}
          </div>
        </div>
        <div className="relative ml-auto flex h-5 shrink-0 items-center">
          {room.needsYouCount > 0 ? (
            <span
              className="inline-flex min-w-[1.15rem] items-center justify-center rounded-full bg-amber-500/15 px-1 text-[11px] font-semibold leading-4 text-amber-700 group-hover:opacity-0"
              title={`${room.needsYouCount} 项需要你处理`}
            >
              {room.needsYouCount > 99 ? "99+" : room.needsYouCount}
            </span>
          ) : room.unreadCount > 0 ? (
            <span
              className="inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[11px] font-semibold leading-4 text-white group-hover:opacity-0"
              title={`${room.unreadCount} 条未读`}
            >
              {room.unreadCount > 99 ? "99+" : room.unreadCount}
            </span>
          ) : (
            <span className="text-[10.5px] text-zinc-400 group-hover:opacity-0">{timeLabel(room.lastActivityAt)}</span>
          )}
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onToggleMenu();
            }}
            aria-label={"群聊操作：" + room.name}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-room-menu={room.id}
            className={
              "absolute right-0 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800 " +
              (menuOpen ? "opacity-100" : "opacity-100 md:opacity-0 md:pointer-events-none md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:opacity-100")
            }
          >
            {needsYouCountIcon(hasBadge)}
          </button>
        </div>
      </div>
      {menuOpen ? (
        <div
          role="menu"
          data-room-menu={room.id}
          className="menu-popover absolute right-1 top-8 z-40 w-36 py-1"
        >
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              onTogglePin();
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-zinc-700 hover:bg-black/[0.05]"
          >
            <SettingsIcon size={12} />
            {pinned ? "取消置顶" : "置顶群聊"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function needsYouCountIcon(_hasBadge: boolean) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

function RoomRailButton({ room, active, onOpen }: { room: RoomSummary; active: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`${room.name} · ${previewLine(room)}`}
      aria-label={"打开群聊 " + room.name}
      className={
        "relative flex h-10 w-10 items-center justify-center rounded-2xl transition " +
        (active ? "bg-[color-mix(in_srgb,var(--accent)_13%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--accent)_35%,transparent)]" : "hover:bg-black/[0.05]")
      }
    >
      <RoomFaceTile members={room.members} size={30} />
      <RoomStatusCorner room={room} />
      {room.unreadCount > 0 && room.needsYouCount === 0 ? (
        <span className="absolute -right-1 -top-1 inline-flex min-w-[1rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-semibold leading-4 text-white">
          {room.unreadCount > 99 ? "99+" : room.unreadCount}
        </span>
      ) : null}
    </button>
  );
}
