import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  Library,
  ListTodo,
  MessageCircle,
  Plus,
  Repeat,
  Settings,
  Sparkles,
  Sun,
  Users,
} from "lucide-react";
import type { BotSummary, RoomSummary, SharedRoomSummary } from "@hl/contracts";
import { useLocation, useNavigate } from "react-router-dom";
import { api, gatewayApi, useGatewayEvent, useGatewayEventVersion, useHostEvent } from "../core/index.ts";
import { SidebarRow, SidebarSection } from "../ui/layout/index.ts";
import { Avatar, Badge, Spinner } from "../ui/kit/index.ts";
import { ThemeToggle } from "../ui/theme.tsx";

const NAV_ITEMS = [
  { path: "/chats", label: "对话", icon: MessageCircle, match: (p: string) => p === "/chats" || p.startsWith("/rooms/") },
  { path: "/today", label: "今天", icon: Sun, match: (p: string) => p === "/today" },
  { path: "/agents", label: "我的助理", icon: Bot, match: (p: string) => p === "/agents" || p.startsWith("/agents/") },
  { path: "/connections", label: "连接", icon: Users, match: (p: string) => p === "/connections" },
  { path: "/capabilities", label: "能力", icon: Sparkles, match: (p: string) => ["/capabilities", "/templates", "/skills", "/mcp", "/connectors", "/plugins"].includes(p) },
  { path: "/library", label: "资源库", icon: Library, match: (p: string) => ["/library", "/knowledge", "/memory", "/documents", "/vault", "/sites"].includes(p) },
  { path: "/routines", label: "例行任务", icon: Repeat, match: (p: string) => ["/routines", "/scheduled", "/workflows", "/webjobs", "/inbox"].includes(p) },
  { path: "/settings", label: "设置", icon: Settings, match: (p: string) => p === "/settings" },
] as const;

function timeText(at: number): string {
  const d = new Date(at);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function AppSidebar({
  bots,
  gatewayMode,
  onNavigate,
  onCreateLocalRoom,
  onCreateSharedRoom,
}: {
  bots: BotSummary[];
  gatewayMode: boolean;
  onNavigate?: () => void;
  onCreateLocalRoom?: () => void;
  onCreateSharedRoom?: () => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const eventVersion = useGatewayEventVersion();

  const localRooms = useQuery({
    queryKey: ["local-rooms"],
    queryFn: () => api.rooms(),
    staleTime: 10_000,
  });
  const sharedRooms = useQuery({
    queryKey: ["shared-rooms"],
    queryFn: () => gatewayApi.sharedRooms(),
    enabled: gatewayMode,
    staleTime: 10_000,
  });
  const sharedInvites = useQuery({
    queryKey: ["shared-room-invites"],
    queryFn: () => gatewayApi.sharedRoomInvites(),
    enabled: gatewayMode,
    staleTime: 10_000,
  });

  useHostEvent("room.changed", () => {
    void queryClient.invalidateQueries({ queryKey: ["local-rooms"] });
  });
  useGatewayEvent("room.changed", () => {
    void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
    void queryClient.invalidateQueries({ queryKey: ["shared-room-invites"] });
  });
  useGatewayEvent("room.timeline", () => {
    void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
  });
  useGatewayEvent("room.invite", () => {
    void queryClient.invalidateQueries({ queryKey: ["shared-room-invites"] });
  });
  void eventVersion;

  const activeBotFromUrl = new URLSearchParams(location.search).get("bot");
  const activeBotId = bots.some((bot) => bot.id === activeBotFromUrl) ? activeBotFromUrl : (bots[0]?.id ?? null);

  const go = (to: string): void => {
    navigate(to);
    onNavigate?.();
  };

  const rooms = localRooms.data?.rooms ?? [];
  const shared = sharedRooms.data?.rooms ?? [];
  const inviteCount = sharedInvites.data?.incoming.length ?? 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 pb-2 pt-3">
        <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent)] text-[13px] font-bold text-[var(--accent-text)]">
          HL
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight text-[var(--text-1)]">hl-agents</div>
          <div className="text-[10.5px] text-[var(--text-3)]">工作台</div>
        </div>
        <ThemeToggle />
      </div>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <nav className="mb-3 space-y-0.5" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <SidebarRow
                key={item.path}
                icon={<Icon size={15} className="text-[var(--text-2)]" />}
                title={item.label}
                active={item.match(location.pathname)}
                onClick={() => go(item.path)}
              />
            );
          })}
        </nav>

        <SidebarSection title="Bots" count={bots.length}>
          {bots.length === 0 ? (
            <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">还没有 Bot</div>
          ) : (
            bots.map((bot) => (
              <SidebarRow
                key={bot.id}
                icon={<Avatar name={bot.name} seed={bot.id} size={24} />}
                title={bot.name}
                subtitle={bot.purpose || (bot.status === "active" ? "活跃" : bot.status)}
                badge={
                  bot.unread > 0 ? (
                    <Badge tone="brand" className="min-w-[1.1rem] justify-center">
                      {bot.unread > 99 ? "99+" : bot.unread}
                    </Badge>
                  ) : null
                }
                active={location.pathname === "/chats" && bot.id === activeBotId}
                onClick={() => go(`/chats?bot=${encodeURIComponent(bot.id)}`)}
                ariaLabel={`打开 Bot ${bot.name}`}
              />
            ))
          )}
        </SidebarSection>

        <SidebarSection
          title="群聊"
          count={rooms.length}
          action={
            onCreateLocalRoom ? (
              <button
                type="button"
                onClick={onCreateLocalRoom}
                className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]"
                title="新建本地群聊"
                aria-label="新建本地群聊"
              >
                <Plus size={12} />
              </button>
            ) : null
          }
        >
          {localRooms.isLoading ? (
            <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
              <Spinner size={12} /> 加载中…
            </div>
          ) : rooms.length === 0 ? (
            <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">还没有本地群聊</div>
          ) : (
            rooms.map((room: RoomSummary) => (
              <SidebarRow
                key={room.id}
                icon={<MessageCircle size={14} className="text-[var(--text-2)]" />}
                title={room.name}
                subtitle={room.statusText ?? (room.lastReply ? `${room.lastReply.nickname}：${room.lastReply.snippet}` : `${room.members.length} 个 Bot`)}
                meta={timeText(room.lastActivityAt)}
                badge={
                  room.unreadCount > 0 ? (
                    <Badge tone="brand">{room.unreadCount > 99 ? "99+" : room.unreadCount}</Badge>
                  ) : room.needsYouCount > 0 ? (
                    <Badge tone="warning">!</Badge>
                  ) : null
                }
                active={location.pathname === `/rooms/local/${room.id}`}
                onClick={() => go(`/rooms/local/${room.id}`)}
              />
            ))
          )}
        </SidebarSection>

        {gatewayMode ? (
          <SidebarSection
            title="共享群聊"
            count={shared.length}
            action={
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => go("/connections?tab=invites")}
                  className="relative flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]"
                  title="共享群聊邀请中心"
                  aria-label="共享群聊邀请中心"
                >
                  <ListTodo size={12} />
                  {inviteCount > 0 ? (
                    <span className="absolute -right-1 -top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[var(--accent)] px-0.5 text-[9px] font-semibold text-[var(--accent-text)]">
                      {inviteCount > 9 ? "9+" : inviteCount}
                    </span>
                  ) : null}
                </button>
                {onCreateSharedRoom ? (
                  <button
                    type="button"
                    onClick={onCreateSharedRoom}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]"
                    title="新建共享群聊"
                    aria-label="新建共享群聊"
                  >
                    <Plus size={12} />
                  </button>
                ) : null}
              </div>
            }
          >
            {sharedRooms.isLoading ? (
              <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
                <Spinner size={12} /> 加载中…
              </div>
            ) : shared.length === 0 ? (
              <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">还没有共享群聊</div>
            ) : (
              shared.map((room: SharedRoomSummary) => (
                <SidebarRow
                  key={room.id}
                  icon={<Users size={14} className="text-sky-600" />}
                  title={room.name}
                  subtitle={room.statusText ?? (room.lastMessage ? `${room.lastMessage.authorName}：${room.lastMessage.text}` : `${room.memberCount} 人 · ${room.botCount} 个 Bot`)}
                  meta={timeText(room.lastActivityAt)}
                  badge={
                    room.unreadCount > 0 ? (
                      <Badge tone="brand">{room.unreadCount > 99 ? "99+" : room.unreadCount}</Badge>
                    ) : null
                  }
                  active={location.pathname === `/rooms/shared/${room.id}`}
                  onClick={() => go(`/rooms/shared/${room.id}`)}
                />
              ))
            )}
          </SidebarSection>
        ) : null}
      </div>
    </div>
  );
}

