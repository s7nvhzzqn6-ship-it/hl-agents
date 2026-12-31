import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Globe2, MessagesSquare, Plus } from "lucide-react";
import type { RoomSummary, SharedRoomSummary } from "@hl/contracts";
import { api, gatewayApi, useGatewayEvent, useHostEvent } from "../../core/index.ts";
import { Badge, Button, EmptyState, ErrorState, LoadingState } from "../../ui/kit/index.ts";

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

function RoomIcon({ shared }: { shared?: boolean }) {
  return (
    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-2))] text-[var(--accent)]">
      {shared ? <Globe2 size={16} /> : <MessagesSquare size={16} />}
    </span>
  );
}

function RoomListRow({
  title,
  subtitle,
  time,
  unread,
  shared,
  onClick,
}: {
  title: string;
  subtitle: string;
  time: string;
  unread: number;
  shared?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full min-w-0 items-center gap-3 rounded-xl border border-transparent px-3 py-2.5 text-left transition hover:border-[var(--hairline)] hover:bg-[var(--surface-1)]"
    >
      <RoomIcon shared={shared} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium text-[var(--text-1)]">{title}</span>
          {unread > 0 ? <Badge tone="brand">{unread > 99 ? "99+" : unread}</Badge> : null}
        </div>
        <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-3)]">{subtitle}</div>
      </div>
      {time ? <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--text-3)]">{time}</span> : null}
    </button>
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
  const rooms: RoomSummary[] = query.data?.rooms ?? [];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold text-[var(--text-1)]">群聊</h2>
          <p className="mt-0.5 text-[11px] text-[var(--text-3)]">
            {rooms.length > 0 ? `${rooms.length} 个本地群聊` : "和多个助理一起讨论"}
          </p>
        </div>
        <Button variant="primary" size="sm" icon={<Plus size={13} />} onClick={onCreate}>
          新建群聊
        </Button>
      </div>
      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3">
        {query.isLoading ? (
          <LoadingState label="正在加载群聊…" />
        ) : query.isError ? (
          <ErrorState
            title="无法加载群聊"
            message={query.error instanceof Error ? query.error.message : String(query.error)}
            onRetry={() => void query.refetch()}
          />
        ) : rooms.length === 0 ? (
          <EmptyState
            fill
            icon={<MessagesSquare size={20} />}
            title="还没有群聊"
            description="点击右上角「新建群聊」，让多个助理一起参与讨论。"
          />
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-1">
            {rooms.map((room: RoomSummary) => (
              <RoomListRow
                key={room.id}
                title={room.name}
                subtitle={
                  room.statusText ??
                  (room.lastReply
                    ? `${room.lastReply.nickname}：${room.lastReply.snippet}`
                    : `${room.members.length} 个助理`)
                }
                time={formatRoomTime(room.lastActivityAt)}
                unread={room.unreadCount}
                onClick={() => navigate(`/rooms/local/${encodeURIComponent(room.id)}`)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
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
  const rooms: SharedRoomSummary[] = query.data?.rooms ?? [];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold text-[var(--text-1)]">共享群聊</h2>
          <p className="mt-0.5 text-[11px] text-[var(--text-3)]">
            {rooms.length > 0 ? `${rooms.length} 个共享群聊` : "和其他成员及助理一起聊天"}
          </p>
        </div>
        <Button variant="primary" size="sm" icon={<Plus size={13} />} onClick={onCreate}>
          新建共享群聊
        </Button>
      </div>
      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3">
        {query.isLoading ? (
          <LoadingState label="正在加载共享群聊…" />
        ) : query.isError ? (
          <ErrorState
            title="无法加载共享群聊"
            message={query.error instanceof Error ? query.error.message : String(query.error)}
            onRetry={() => void query.refetch()}
          />
        ) : rooms.length === 0 ? (
          <EmptyState
            fill
            icon={<Globe2 size={20} />}
            title="还没有共享群聊"
            description="点击右上角「新建共享群聊」，邀请其他成员和各自的助理一起参与。"
          />
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-1">
            {rooms.map((room: SharedRoomSummary) => (
              <RoomListRow
                key={room.id}
                shared
                title={room.name}
                subtitle={
                  room.statusText ??
                  (room.lastMessage
                    ? `${room.lastMessage.authorName}：${room.lastMessage.text}`
                    : `${room.memberCount} 人 · ${room.botCount} 个助理`)
                }
                time={formatRoomTime(room.lastActivityAt)}
                unread={room.unreadCount}
                onClick={() => navigate(`/rooms/shared/${encodeURIComponent(room.id)}`)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
