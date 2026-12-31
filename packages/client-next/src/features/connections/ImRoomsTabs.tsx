import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Globe2, MessagesSquare, Plus, Search } from "lucide-react";
import type { RoomSummary, SharedRoomSummary } from "@hl/contracts";
import { api, gatewayApi, useGatewayEvent, useHostEvent } from "../../core/index.ts";
import {
  Avatar,
  ErrorState,
  IconButton,
  LoadingState,
  cn,
} from "../../ui/kit/index.ts";

function formatRoomTime(ts: number | undefined): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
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
 * IM 内的群聊 / 共享群聊目录：与「好友」左侧列表保持一致的观感，
 * 但点击一行直接进入群聊，不再先展示中间详情页。
 */
function RoomDirectory({
  mode,
  rooms,
  loading,
  error,
  onRetry,
  onCreate,
  onEnter,
}: {
  mode: "local" | "shared";
  rooms: RoomRowView[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onCreate: () => void;
  onEnter: (roomId: string) => void;
}) {
  const shared = mode === "shared";
  const [query, setQuery] = useState("");
  const keyword = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      rooms.filter((room) =>
        !keyword ? true : room.name.toLowerCase().includes(keyword),
      ),
    [rooms, keyword],
  );
  const Icon = shared ? Globe2 : MessagesSquare;
  const createLabel = shared ? "新建共享群聊" : "新建群聊";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--surface-1)]">
      <aside className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-1)]">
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
          <div className="flex items-center justify-between gap-2 px-3 pb-1 pt-2">
            <span className="text-[11px] font-medium text-[var(--text-3)]">
              {shared ? "共享群聊" : "群聊"} · {rooms.length}
            </span>
          </div>

          {loading ? (
            <div className="px-4 py-8">
              <LoadingState label={shared ? "正在加载共享群聊…" : "正在加载群聊…"} />
            </div>
          ) : error ? (
            <div className="px-4 py-6">
              <ErrorState title="加载失败" message={error} onRetry={onRetry} />
            </div>
          ) : rooms.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-3)]">
                <Icon size={18} />
              </div>
              <div className="text-[13px] font-medium text-[var(--text-1)]">
                {shared ? "还没有共享群聊" : "还没有群聊"}
              </div>
              <p className="text-[11.5px] leading-5 text-[var(--text-3)]">
                {shared
                  ? "点击右上角新建共享群聊，邀请其他成员和各自的助理一起参与。"
                  : "点击右上角新建群聊，让多个助理一起参与讨论。"}
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12px] text-[var(--text-3)]">
              没有匹配的群聊
            </div>
          ) : (
            <div className="mx-auto w-full max-w-[560px] pb-3">
              {filtered.map((room) => (
                <button
                  key={room.id}
                  type="button"
                  title={`进入${shared ? "共享群聊" : "群聊"}`}
                  onClick={() => onEnter(room.id)}
                  className={cn(
                    "relative flex w-full items-center gap-2.5 px-3 py-2 text-left transition hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]",
                  )}
                >
                  <div className="relative shrink-0">
                    <Avatar name={room.name} seed={room.id} size={36} square={shared} />
                    {room.unread > 0 ? (
                      <span className="absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[9.5px] font-semibold leading-none text-white">
                        {room.unread > 99 ? "99+" : room.unread}
                      </span>
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--text-1)]">
                      {room.name}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-3)]">
                      {room.subtitle}
                    </div>
                  </div>
                  {room.time ? (
                    <span className="shrink-0 self-start pt-0.5 text-[10.5px] tabular-nums text-[var(--text-3)]">
                      {room.time}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}

/** IM → 群聊：本地多助理群聊列表 */
export function LocalRoomsTab({ onCreate }: { onCreate: () => void }) {
  const navigate = useNavigate();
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
      onEnter={(roomId) => navigate(`/rooms/local/${encodeURIComponent(roomId)}`)}
    />
  );
}

/** IM → 共享群聊：Gateway 跨用户群聊列表 */
export function SharedRoomsTab({ onCreate }: { onCreate: () => void }) {
  const navigate = useNavigate();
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
      onEnter={(roomId) => navigate(`/rooms/shared/${encodeURIComponent(roomId)}`)}
    />
  );
}
