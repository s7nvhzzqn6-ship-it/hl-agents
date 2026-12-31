import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe2, MessagesSquare, Plus, Search } from "lucide-react";
import type { RoomSummary, SharedRoomSummary } from "@hl/contracts";
import { api, gatewayApi, useGatewayEvent, useHostEvent } from "../../core/index.ts";
import {
  Avatar,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  cn,
} from "../../ui/kit/index.ts";
import { LocalRoomPage } from "../rooms/LocalRoomPage.tsx";
import { SharedRoomPage } from "../rooms/SharedRoomPage.tsx";
import { ResizeHandle, resizablePaneClass, useResizablePane } from "./resizable.tsx";

function formatRoomTime(ts: number | undefined): string {
  if (!ts) return "";
  try {
    const now = new Date();
    const date = new Date(ts);
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) {
      return date.toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    }
    const diffDays = Math.floor((now.getTime() - date.getTime()) / 86400000);
    if (diffDays === 1) return "昨天";
    return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
  } catch {
    return "";
  }
}

interface RoomRowView {
  id: string;
  name: string;
  subtitle: string;
  time: string;
  unread: number;
}

function toLocalRoomView(room: RoomSummary): RoomRowView {
  const lastMessage = room.lastReply
    ? `${room.lastReply.nickname}：${room.lastReply.snippet}`
    : room.statusText ?? "";
  return {
    id: room.id,
    name: room.name,
    subtitle: lastMessage || `${room.members.length} 个助理`,
    time: formatRoomTime(room.lastActivityAt),
    unread: room.unreadCount,
  };
}

function toSharedRoomView(room: SharedRoomSummary): RoomRowView {
  const lastMessage = room.lastMessage
    ? `${room.lastMessage.authorName}：${room.lastMessage.text}`
    : room.statusText ?? "";
  return {
    id: room.id,
    name: room.name,
    subtitle: lastMessage || `${room.memberCount} 人 · ${room.botCount} 个助理`,
    time: formatRoomTime(room.lastActivityAt),
    unread: room.unreadCount,
  };
}

/**
 * IM 内的群聊 / 共享群聊：布局与「私聊」一致——左侧可调整宽度的会话列表 + 右侧占位区；
 * 点击左侧一行直接进入群聊，不再出现中间详情卡片。
 */
function RoomDirectory({
  mode,
  rooms,
  loading,
  error,
  onRetry,
  onCreate,
  selectedRoomId,
  onSelectRoom,
}: {
  mode: "local" | "shared";
  rooms: RoomRowView[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onCreate: () => void;
  selectedRoomId: string | null;
  onSelectRoom: (roomId: string | null) => void;
}) {
  const shared = mode === "shared";
  const [query, setQuery] = useState("");
  const keyword = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      rooms.filter((room) =>
        !keyword
          ? true
          : room.name.toLowerCase().includes(keyword) ||
            room.subtitle.toLowerCase().includes(keyword),
      ),
    [rooms, keyword],
  );
  const { containerRef, paneStyle, handleProps, dragging } = useResizablePane({
    storageKey: shared ? "hl.connections.sharedRoomsListWidth" : "hl.connections.localRoomsListWidth",
    defaultWidth: 320,
    minWidth: 240,
    maxWidth: 520,
    minDetailWidth: 360,
  });
  const Icon = shared ? Globe2 : MessagesSquare;
  const createLabel = shared ? "新建共享群聊" : "新建群聊";

  return (
    <div
      ref={containerRef}
      style={paneStyle}
      className="flex min-h-0 flex-1 overflow-hidden max-md:flex-col"
    >
      <aside
        className={cn(
          resizablePaneClass("flex min-h-0 min-w-0 shrink-0 flex-col bg-[var(--surface-1)]"),
          selectedRoomId ? "max-md:hidden" : "",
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
                if (event.key === "Enter" && filtered.length > 0) {
                  event.preventDefault();
                  onSelectRoom(filtered[0]!.id);
                }
              }}
              placeholder={shared ? "搜索共享群聊" : "搜索群聊"}
              aria-label={shared ? "搜索共享群聊" : "搜索群聊"}
              className="h-8 w-full rounded-lg border border-transparent bg-[var(--surface-2)] pl-8 pr-2 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] transition focus:border-[var(--focus)] focus:bg-[var(--surface-1)] focus:outline-none"
            />
          </div>
          <IconButton
            label={createLabel}
            tooltip={createLabel}
            size="sm"
            variant="secondary"
            onClick={onCreate}
          >
            <Plus size={15} />
          </IconButton>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="px-4 py-8">
              <LoadingState label={shared ? "正在加载共享群聊…" : "正在加载群聊…"} />
            </div>
          ) : error ? (
            <div className="px-4 py-6">
              <ErrorState title="加载失败" message={error} onRetry={onRetry} />
            </div>
          ) : rooms.length === 0 ? (
            <div className="flex min-h-full flex-col items-center justify-center gap-2.5 px-5 py-10 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-3)]">
                <Icon size={18} />
              </div>
              <div className="text-[13px] font-medium text-[var(--text-1)]">
                {shared ? "还没有共享群聊" : "还没有群聊"}
              </div>
              <p className="text-[11.5px] leading-5 text-[var(--text-3)]">
                {shared
                  ? "点击右上角 + 新建共享群聊，邀请其他成员和各自的助理一起参与。"
                  : "点击右上角 + 新建群聊，让多个助理一起参与讨论。"}
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-4 py-10 text-center text-[12px] text-[var(--text-3)]">
              没有匹配“{query.trim()}”的群聊
            </div>
          ) : (
            <div className="flex flex-col">
              {filtered.map((room) => {
                const active = room.id === selectedRoomId;
                return (
                <button
                  key={room.id}
                  type="button"
                  aria-label={`打开${shared ? "共享群聊" : "群聊"} ${room.name}`}
                  onClick={() => onSelectRoom(room.id)}
                  className={cn(
                    "group relative flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]",
                    active
                      ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                      : "hover:bg-[var(--surface-2)]",
                  )}
                >
                  {active ? (
                    <span className="absolute left-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-r bg-[var(--accent)]" />
                  ) : null}
                  <div className="relative shrink-0">
                    <Avatar name={room.name} seed={room.id} size={40} square={shared} />
                    {room.unread > 0 ? (
                      <span className="absolute -right-1.5 -top-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[9.5px] font-semibold leading-none text-white">
                        {room.unread > 99 ? "99+" : room.unread}
                      </span>
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                        {room.name}
                      </span>
                      <span className="flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums text-[var(--text-3)]">
                        {room.time}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]">
                        {room.subtitle}
                      </div>
                    </div>
                  </div>
                </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      <ResizeHandle handleProps={handleProps} dragging={dragging} />

      <section
        className={cn(
          "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface-2)]",
          !selectedRoomId && "max-md:hidden",
        )}
      >
        {selectedRoomId ? (
          shared ? (
            <SharedRoomPage roomId={selectedRoomId} onExit={() => onSelectRoom(null)} />
          ) : (
            <LocalRoomPage roomId={selectedRoomId} onExit={() => onSelectRoom(null)} />
          )
        ) : (
          <>
            <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 sm:px-4">
              <div className="text-[13px] font-semibold text-[var(--text-1)]">
                {shared ? "共享群聊" : "群聊"}
              </div>
            </header>
            <div className="flex flex-1 items-center justify-center p-4">
              <EmptyState
                icon={<Icon size={20} />}
                title={shared ? "选择一个共享群聊开始聊天" : "选择一个群聊开始聊天"}
                description="点击左侧群聊即可进入会话。"
              />
            </div>
          </>
        )}
      </section>
    </div>
  );
}

/** IM → 群聊：本地多助理群聊列表 */
export function LocalRoomsTab({
  onCreate,
  selectedRoomId,
  onSelectRoom,
}: {
  onCreate: () => void;
  selectedRoomId: string | null;
  onSelectRoom: (roomId: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["local-rooms"],
    queryFn: () => api.rooms(),
    staleTime: 10_000,
  });
  useHostEvent("room.changed", () => {
    void queryClient.invalidateQueries({ queryKey: ["local-rooms"] });
  });
  const rooms = useMemo(
    () => (query.data?.rooms ?? []).map(toLocalRoomView),
    [query.data],
  );
  return (
    <RoomDirectory
      mode="local"
      rooms={rooms}
      loading={query.isLoading}
      error={query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null}
      onRetry={() => void query.refetch()}
      onCreate={onCreate}
      selectedRoomId={selectedRoomId}
      onSelectRoom={onSelectRoom}
    />
  );
}

/** IM → 共享群聊：Gateway 跨用户群聊列表 */
export function SharedRoomsTab({
  onCreate,
  selectedRoomId,
  onSelectRoom,
}: {
  onCreate: () => void;
  selectedRoomId: string | null;
  onSelectRoom: (roomId: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["shared-rooms"],
    queryFn: () => gatewayApi.sharedRooms(),
    staleTime: 10_000,
  });
  useGatewayEvent("room.changed", () => {
    void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
    void queryClient.invalidateQueries({ queryKey: ["shared-room-invites"] });
  });
  useGatewayEvent("room.timeline", () => {
    void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
  });
  const rooms = useMemo(
    () => (query.data?.rooms ?? []).map(toSharedRoomView),
    [query.data],
  );
  return (
    <RoomDirectory
      mode="shared"
      rooms={rooms}
      loading={query.isLoading}
      error={query.isError ? (query.error instanceof Error ? query.error.message : String(query.error)) : null}
      onRetry={() => void query.refetch()}
      onCreate={onCreate}
      selectedRoomId={selectedRoomId}
      onSelectRoom={onSelectRoom}
    />
  );
}
