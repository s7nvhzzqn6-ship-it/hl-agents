import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Blocks,
  Bot,
  ChevronDown,
  Library,
  ListTodo,
  MessageCircle,
  Plus,
  Repeat,
  Search,
  Settings,
  Sparkles,
  Sun,
  Users,
  X,
} from "lucide-react";
import type { BotSummary, FriendContactView, RoomSummary, SharedRoomSummary } from "@hl/contracts";
import { useLocation, useNavigate } from "react-router-dom";
import {
  api,
  gatewayApi,
  rememberCurrentBotId,
  useCurrentBotId,
  useGatewayEvent,
  useGatewayEventVersion,
  useHostEvent,
} from "../core/index.ts";
import { SidebarRow, SidebarSection } from "../ui/layout/index.ts";
import { Avatar, Badge, Spinner } from "../ui/kit/index.ts";
import { ThemeToggle } from "../ui/theme.tsx";
import { TransportStatusBadge } from "./TransportStatusBadge.tsx";

const NAV_ITEMS = [
  { path: "/chats", label: "对话", icon: MessageCircle, match: (p: string) => p === "/chats" || p.startsWith("/rooms/") },
  { path: "/today", label: "今天", icon: Sun, match: (p: string) => p === "/today" },
  { path: "/agents", label: "我的助理", icon: Bot, match: (p: string) => p === "/agents" || p.startsWith("/agents/") },
  { path: "/connections", label: "连接", icon: Users, match: (p: string) => p === "/connections" },
  { path: "/capabilities", label: "能力", icon: Sparkles, match: (p: string) => ["/capabilities", "/templates", "/skills", "/mcp", "/connectors"].includes(p) },
  { path: "/plugins", label: "插件", icon: Blocks, match: (p: string) => p === "/plugins" },
  { path: "/library", label: "资源库", icon: Library, match: (p: string) => ["/library", "/knowledge", "/memory", "/documents", "/vault", "/sites"].includes(p) },
  { path: "/routines", label: "例行任务", icon: Repeat, match: (p: string) => ["/routines", "/scheduled", "/workflows", "/webjobs", "/inbox"].includes(p) },
  { path: "/settings", label: "设置", icon: Settings, match: (p: string) => p === "/settings" },
] as const;

const OTHER_COLLAPSED_KEY = "hl.sidebar.otherCollapsed";
const COLLAPSED_GROUPS_KEY = "hl.sidebar.collapsedGroups";
const COLLAPSED_FRIEND_GROUPS_KEY = "hl.sidebar.collapsedFriendGroups";
const FRIENDS_COLLAPSED_KEY = "hl.sidebar.friendsCollapsed";

function readBool(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function readStringArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writeValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 忽略隐私模式/存储不可用
  }
}

function timeText(at: number): string {
  const d = new Date(at);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function isPrimaryBot(bot: BotSummary): boolean {
  return bot.primary === true || bot.id === "main" || bot.alias === "main";
}

function sortGroupNames(names: string[]): string[] {
  return names.sort((a, b) => {
    if (a === "未分组") return 1;
    if (b === "未分组") return -1;
    return a.localeCompare(b, "zh-CN");
  });
}

function matchesQuery(query: string, ...values: Array<string | undefined>): boolean {
  if (!query) return true;
  return values.some((value) => (value ?? "").toLowerCase().includes(query));
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  if (!lower.includes(query)) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchAt = lower.indexOf(query, cursor);
  let key = 0;
  while (matchAt !== -1) {
    if (matchAt > cursor) parts.push(text.slice(cursor, matchAt));
    parts.push(
      <mark
        key={key++}
        className="rounded-sm bg-[color-mix(in_srgb,var(--accent)_22%,transparent)] px-0.5 text-[var(--text-1)]"
      >
        {text.slice(matchAt, matchAt + query.length)}
      </mark>,
    );
    cursor = matchAt + query.length;
    matchAt = lower.indexOf(query, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

const SEARCH_GROUPS = [
  { key: "bots", label: "助理" },
  { key: "local", label: "本地群聊" },
  { key: "shared", label: "共享群聊" },
  { key: "friends", label: "好友" },
] as const;

type SearchGroupKey = (typeof SEARCH_GROUPS)[number]["key"];

interface SidebarSearchRow {
  key: string;
  group: SearchGroupKey;
  icon: ReactNode;
  title: string;
  subtitle?: string;
  meta?: string;
  badge?: ReactNode;
  active: boolean;
  ariaLabel: string;
  onSelect: () => void;
}

function friendGroupName(friend: FriendContactView, groups: Array<{ id: string; name: string }>): string {
  return friend.groupId ? groups.find((group) => group.id === friend.groupId)?.name ?? "未分组" : "未分组";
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

  const [search, setSearch] = useState("");
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const activeSearchRowRef = useRef<HTMLDivElement | null>(null);
  const [otherCollapsed, setOtherCollapsed] = useState(() => readBool(OTHER_COLLAPSED_KEY));
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() => readStringArray(COLLAPSED_GROUPS_KEY));
  const [friendsCollapsed, setFriendsCollapsed] = useState(() => readBool(FRIENDS_COLLAPSED_KEY));
  const [collapsedFriendGroups, setCollapsedFriendGroups] = useState<string[]>(() =>
    readStringArray(COLLAPSED_FRIEND_GROUPS_KEY),
  );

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
  const friendsQuery = useQuery({
    queryKey: ["sidebar-friends"],
    queryFn: () => gatewayApi.friends(),
    enabled: gatewayMode,
    staleTime: 20_000,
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
  useGatewayEvent("*", (event) => {
    if (event.type.startsWith("friend.")) {
      void queryClient.invalidateQueries({ queryKey: ["sidebar-friends"] });
    }
  });
  void eventVersion;

  const query = search.trim().toLowerCase();
  const activeBotFromUrl = new URLSearchParams(location.search).get("bot");
  const rememberedBotId = useCurrentBotId();
  const activeBotId = bots.some((bot) => bot.id === activeBotFromUrl)
    ? activeBotFromUrl
    : bots.some((bot) => bot.id === rememberedBotId)
      ? rememberedBotId
      : (bots[0]?.id ?? null);

  const go = (to: string): void => {
    void navigate(to);
    onNavigate?.();
  };

  const rooms = localRooms.data?.rooms ?? [];
  const shared = sharedRooms.data?.rooms ?? [];
  const inviteCount = sharedInvites.data?.incoming.length ?? 0;

  const filteredBots = useMemo(
    () =>
      bots.filter((bot) =>
        matchesQuery(query, bot.name, bot.id, bot.alias, bot.group, bot.purpose),
      ),
    [bots, query],
  );
  const primaryBots = filteredBots.filter(isPrimaryBot);
  const otherBots = filteredBots.filter((bot) => !isPrimaryBot(bot));
  const hasBotGroups = bots.some((bot) => Boolean(bot.group?.trim()));
  const botGroups = useMemo(() => {
    const map = new Map<string, BotSummary[]>();
    for (const bot of otherBots) {
      const group = bot.group?.trim() || "未分组";
      map.set(group, [...(map.get(group) ?? []), bot]);
    }
    return sortGroupNames([...map.keys()]).map((group) => [group, map.get(group) ?? []] as const);
  }, [otherBots]);

  const filteredRooms = useMemo(
    () =>
      rooms.filter((room) =>
        matchesQuery(
          query,
          room.name,
          room.statusText,
          room.lastReply?.nickname,
          room.lastReply?.snippet,
          ...room.members.map((member) => member.nickname),
        ),
      ),
    [rooms, query],
  );
  const filteredShared = useMemo(
    () =>
      shared.filter((room: SharedRoomSummary) =>
        matchesQuery(query, room.name, room.statusText, room.lastMessage?.authorName, room.lastMessage?.text),
      ),
    [shared, query],
  );

  const friendData = friendsQuery.data;
  const friends = friendData?.friends ?? [];
  const friendGroups = friendData?.groups ?? [];
  const filteredFriends = useMemo(
    () =>
      friends.filter((friend: FriendContactView) =>
        matchesQuery(query, friend.remark, friend.user.name, friendGroupName(friend, friendGroups)),
      ),
    [friends, friendGroups, query],
  );
  const groupedFriends = useMemo(() => {
    const map = new Map<string, FriendContactView[]>();
    for (const friend of filteredFriends) {
      const groupName = friendGroupName(friend, friendGroups);
      map.set(groupName, [...(map.get(groupName) ?? []), friend]);
    }
    const preferred = [...friendGroups].sort((a, b) => a.order - b.order).map((group) => group.name);
    const rest = sortGroupNames([...map.keys()].filter((name) => !preferred.includes(name)));
    const order = [...preferred.filter((name) => map.has(name)), ...rest];
    return order.map((name) => [name, map.get(name) ?? []] as const);
  }, [filteredFriends, friendGroups]);

  const searchRows: SidebarSearchRow[] = [
    ...[...primaryBots, ...otherBots].map((bot) => {
      const groupName = bot.group?.trim();
      const baseSubtitle = bot.purpose || (bot.status === "active" ? "活跃" : bot.status);
      return {
        key: `bot:${bot.id}`,
        group: "bots" as const,
        icon: <Avatar name={bot.name} seed={bot.id} size={24} />,
        title: bot.name,
        subtitle: groupName ? `${groupName} · ${baseSubtitle}` : baseSubtitle,
        badge:
          bot.unread > 0 ? (
            <Badge tone="brand" className="min-w-[1.1rem] justify-center">
              {bot.unread > 99 ? "99+" : bot.unread}
            </Badge>
          ) : null,
        active: location.pathname === "/chats" && bot.id === activeBotId,
        ariaLabel: `打开 Bot ${bot.name}`,
        onSelect: () => {
          rememberCurrentBotId(bot.id);
          go(`/chats?bot=${encodeURIComponent(bot.id)}`);
        },
      };
    }),
    ...filteredRooms.map((room: RoomSummary) => ({
      key: `local:${room.id}`,
      group: "local" as const,
      icon: <MessageCircle size={14} className="text-[var(--text-2)]" />,
      title: room.name,
      subtitle:
        room.statusText ??
        (room.lastReply ? `${room.lastReply.nickname}：${room.lastReply.snippet}` : `${room.members.length} 个 Bot`),
      meta: timeText(room.lastActivityAt),
      badge:
        room.unreadCount > 0 ? (
          <Badge tone="brand">{room.unreadCount > 99 ? "99+" : room.unreadCount}</Badge>
        ) : room.needsYouCount > 0 ? (
          <Badge tone="warning">!</Badge>
        ) : null,
      active: location.pathname === `/rooms/local/${room.id}`,
      ariaLabel: `打开本地群聊 ${room.name}`,
      onSelect: () => go(`/rooms/local/${room.id}`),
    })),
    ...(gatewayMode
      ? filteredShared.map((room: SharedRoomSummary) => ({
          key: `shared:${room.id}`,
          group: "shared" as const,
          icon: <Users size={14} className="text-sky-600" />,
          title: room.name,
          subtitle:
            room.statusText ??
            (room.lastMessage
              ? `${room.lastMessage.authorName}：${room.lastMessage.text}`
              : `${room.memberCount} 人 · ${room.botCount} 个 Bot`),
          meta: timeText(room.lastActivityAt),
          badge:
            room.unreadCount > 0 ? (
              <Badge tone="brand">{room.unreadCount > 99 ? "99+" : room.unreadCount}</Badge>
            ) : null,
          active: location.pathname === `/rooms/shared/${room.id}`,
          ariaLabel: `打开共享群聊 ${room.name}`,
          onSelect: () => go(`/rooms/shared/${room.id}`),
        }))
      : []),
    ...(gatewayMode
      ? filteredFriends.map((friend: FriendContactView) => {
          const label = friend.remark || friend.user.name;
          const groupLabel = friendGroupName(friend, friendGroups);
          return {
            key: `friend:${friend.user.id}`,
            group: "friends" as const,
            icon: (
              <span className="relative inline-flex">
                <Avatar name={label} seed={friend.user.id} size={22} />
                <span
                  className={
                    "absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--sidebar)] " +
                    (friend.online ? "bg-emerald-500" : "bg-zinc-300")
                  }
                />
              </span>
            ),
            title: label,
            subtitle: `${groupLabel} · ${friend.online ? "在线" : "离线"}`,
            active:
              location.pathname === "/connections" &&
              new URLSearchParams(location.search).get("dm") === friend.user.id,
            ariaLabel: `打开私聊 ${label}`,
            onSelect: () => go(`/connections?dm=${encodeURIComponent(friend.user.id)}`),
          };
        })
      : []),
  ];
  const activeSearchIndex =
    searchRows.length === 0 ? -1 : Math.min(searchActiveIndex, searchRows.length - 1);

  useEffect(() => {
    if (!query) return;
    activeSearchRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [query, activeSearchIndex]);

  const toggleOtherCollapsed = (): void => {
    setOtherCollapsed((current) => {
      const next = !current;
      writeValue(OTHER_COLLAPSED_KEY, next ? "1" : "0");
      return next;
    });
  };

  const toggleGroup = (group: string): void => {
    setCollapsedGroups((current) => {
      const next = current.includes(group) ? current.filter((item) => item !== group) : [...current, group];
      writeValue(COLLAPSED_GROUPS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const toggleFriendsCollapsed = (): void => {
    setFriendsCollapsed((current) => {
      const next = !current;
      writeValue(FRIENDS_COLLAPSED_KEY, next ? "1" : "0");
      return next;
    });
  };

  const toggleFriendGroup = (group: string): void => {
    setCollapsedFriendGroups((current) => {
      const next = current.includes(group) ? current.filter((item) => item !== group) : [...current, group];
      writeValue(COLLAPSED_FRIEND_GROUPS_KEY, JSON.stringify(next));
      return next;
    });
  };

  const renderBotRow = (bot: BotSummary, indent = false): React.ReactNode => (
    <SidebarRow
      key={bot.id}
      className={indent ? "ml-1.5" : undefined}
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
      onClick={() => {
        rememberCurrentBotId(bot.id);
        go(`/chats?bot=${encodeURIComponent(bot.id)}`);
      }}
      ariaLabel={`打开 Bot ${bot.name}`}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 pb-2 pt-3">
        <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent)] text-[13px] font-bold text-[var(--accent-text)]">
          HL
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight text-[var(--text-1)]">hl-agents</div>
          <div className="text-[10.5px] text-[var(--text-3)]">个人助手</div>
        </div>
        <TransportStatusBadge />
        <ThemeToggle />
      </div>

      <div className="shrink-0 px-2 pb-2">
        <div className="relative">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]" />
          <input
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setSearchActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (!query) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (searchRows.length > 0) {
                  setSearchActiveIndex((index) => Math.min(index + 1, searchRows.length - 1));
                }
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setSearchActiveIndex((index) => Math.max(index - 1, 0));
              } else if (event.key === "Enter") {
                const row = searchRows[activeSearchIndex];
                if (row) {
                  event.preventDefault();
                  row.onSelect();
                }
              } else if (event.key === "Escape") {
                event.preventDefault();
                setSearch("");
                setSearchActiveIndex(0);
              }
            }}
            placeholder="搜索 Bot、分组、群聊…"
            aria-label="搜索侧栏"
            spellCheck={false}
            className="h-8 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] pl-8 pr-7 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:border-[var(--focus)] focus:outline-none"
          />
          {search ? (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => setSearch("")}
              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]"
            >
              <X size={11} />
            </button>
          ) : null}
        </div>
      </div>

      {query ? (
        <div
          className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-4"
          data-testid="sidebar-search-results"
        >
          {searchRows.length === 0 ? (
            <div className="mt-2 rounded-xl border border-dashed border-[var(--hairline)] px-3 py-6 text-center">
              <div className="text-[12px] font-medium text-[var(--text-2)]">
                没有找到“{search.trim()}”
              </div>
              <div className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
                试试搜索 Bot 名称、分组、群聊或好友
              </div>
            </div>
          ) : (
            <>
              <div className="sticky top-0 z-10 -mx-2 flex items-center justify-between gap-2 bg-[var(--sidebar)] px-3 py-1.5 text-[10.5px] text-[var(--text-3)]">
                <span>找到 {searchRows.length} 项</span>
                <span className="truncate">↑↓ 选择 · Enter 打开 · Esc 清除</span>
              </div>
              {SEARCH_GROUPS.map((group) => {
                const entries = searchRows
                  .map((row, index) => ({ row, index }))
                  .filter(({ row }) => row.group === group.key);
                if (entries.length === 0) return null;
                return (
                  <section key={group.key} className="mb-2">
                    <div className="flex items-center gap-1 px-2 pb-0.5 pt-1.5 text-[11px] font-medium text-[var(--text-3)]">
                      <span>{group.label}</span>
                      <span className="text-[10px] tabular-nums">· {entries.length}</span>
                    </div>
                    <div className="space-y-0.5">
                      {entries.map(({ row, index }) => {
                        const selected = index === activeSearchIndex;
                        return (
                          <div
                            key={row.key}
                            ref={selected ? activeSearchRowRef : undefined}
                            onMouseEnter={() => setSearchActiveIndex(index)}
                          >
                            <SidebarRow
                              icon={row.icon}
                              title={<Highlight text={row.title} query={query} />}
                              subtitle={
                                row.subtitle ? <Highlight text={row.subtitle} query={query} /> : undefined
                              }
                              meta={row.meta}
                              badge={row.badge}
                              active={row.active}
                              ariaLabel={row.ariaLabel}
                              onClick={row.onSelect}
                              className={
                                selected
                                  ? "bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)]"
                                  : undefined
                              }
                            />
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </>
          )}
        </div>
      ) : (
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

        <SidebarSection title="Bots" count={filteredBots.length}>
          {bots.length === 0 ? (
            <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">还没有 Bot</div>
          ) : filteredBots.length === 0 ? (
            <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">没有匹配的 Bot</div>
          ) : (
            <>
              {primaryBots.map((bot) => renderBotRow(bot))}
              {otherBots.length > 0 ? (
                primaryBots.length > 0 ? (
                  <div className="pt-0.5">
                    <button
                      type="button"
                      onClick={toggleOtherCollapsed}
                      aria-expanded={!otherCollapsed || Boolean(query)}
                      title={otherCollapsed ? "展开其他 Bot" : "折叠其他 Bot"}
                      className="mb-0.5 flex w-full items-center gap-1 rounded-md px-2 py-1 text-left transition hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
                    >
                      <ChevronDown
                        size={10}
                        className={
                          "shrink-0 text-[var(--text-3)] transition " +
                          (!query && otherCollapsed ? "-rotate-90" : "")
                        }
                      />
                      <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-[var(--text-3)]">
                        其他 Bot · {otherBots.length}
                        {hasBotGroups ? `（${botGroups.length} 组）` : ""}
                      </span>
                    </button>
                    {query || !otherCollapsed
                      ? hasBotGroups
                        ? botGroups.map(([group, items]) => {
                            const groupCollapsed =
                              !query &&
                              collapsedGroups.includes(group) &&
                              !items.some((bot) => bot.id === activeBotId);
                            return (
                              <div key={group} className="mb-0.5">
                                <button
                                  type="button"
                                  onClick={() => toggleGroup(group)}
                                  aria-expanded={!groupCollapsed}
                                  title={groupCollapsed ? "展开分组" : "折叠分组"}
                                  className="mb-0.5 flex w-full items-center gap-1 rounded-md px-2 py-1 text-left transition hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
                                >
                                  <ChevronDown
                                    size={9}
                                    className={
                                      "shrink-0 text-[var(--text-3)] transition " +
                                      (groupCollapsed ? "-rotate-90" : "")
                                    }
                                  />
                                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-[var(--text-2)]">
                                    {group}
                                  </span>
                                  <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px text-[10px] text-[var(--text-3)]">
                                    {items.length} 个
                                  </span>
                                </button>
                                {!groupCollapsed ? items.map((bot) => renderBotRow(bot, true)) : null}
                              </div>
                            );
                          })
                        : otherBots.map((bot) => renderBotRow(bot))
                      : null}
                  </div>
                ) : hasBotGroups ? (
                  botGroups.map(([group, items]) => {
                    const groupCollapsed =
                      !query &&
                      collapsedGroups.includes(group) &&
                      !items.some((bot) => bot.id === activeBotId);
                    return (
                      <div key={group} className="mb-0.5">
                        <button
                          type="button"
                          onClick={() => toggleGroup(group)}
                          aria-expanded={!groupCollapsed}
                          title={groupCollapsed ? "展开分组" : "折叠分组"}
                          className="mb-0.5 flex w-full items-center gap-1 rounded-md px-2 py-1 text-left transition hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
                        >
                          <ChevronDown
                            size={9}
                            className={
                              "shrink-0 text-[var(--text-3)] transition " +
                              (groupCollapsed ? "-rotate-90" : "")
                            }
                          />
                          <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-[var(--text-2)]">
                            {group}
                          </span>
                          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px text-[10px] text-[var(--text-3)]">
                            {items.length} 个
                          </span>
                        </button>
                        {!groupCollapsed ? items.map((bot) => renderBotRow(bot, true)) : null}
                      </div>
                    );
                  })
                ) : (
                  otherBots.map((bot) => renderBotRow(bot))
                )
              ) : null}
            </>
          )}
        </SidebarSection>

        <SidebarSection
          title="群聊"
          count={filteredRooms.length}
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
          ) : filteredRooms.length === 0 ? (
            <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
              {rooms.length === 0 ? "还没有本地群聊" : "没有匹配的群聊"}
            </div>
          ) : (
            filteredRooms.map((room: RoomSummary) => (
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
                ariaLabel={`打开本地群聊 ${room.name}`}
              />
            ))
          )}
        </SidebarSection>

        {gatewayMode ? (
          <SidebarSection
            title="共享群聊"
            count={filteredShared.length}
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
            ) : filteredShared.length === 0 ? (
              <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
                {shared.length === 0 ? "还没有共享群聊" : "没有匹配的群聊"}
              </div>
            ) : (
              filteredShared.map((room: SharedRoomSummary) => (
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
                  ariaLabel={`打开共享群聊 ${room.name}`}
                />
              ))
            )}
          </SidebarSection>
        ) : null}

        {gatewayMode ? (
          <div className="mb-2">
            <div className="mb-1 flex items-center gap-1 px-1">
              <button
                type="button"
                onClick={toggleFriendsCollapsed}
                aria-expanded={!friendsCollapsed || Boolean(query)}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
              >
                <ChevronDown
                  size={10}
                  className={
                    "shrink-0 text-[var(--text-3)] transition " +
                    (!query && friendsCollapsed ? "-rotate-90" : "")
                  }
                />
                <span className="truncate text-[11.5px] font-medium text-[var(--text-3)]">
                  好友{filteredFriends.length > 0 ? ` · ${filteredFriends.length}` : ""}
                </span>
              </button>
            </div>
            {query || !friendsCollapsed ? (
              friendsQuery.isLoading ? (
                <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
                  <Spinner size={12} /> 加载中…
                </div>
              ) : filteredFriends.length === 0 ? (
                <div className="px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
                  {friends.length === 0 ? "还没有好友" : "没有匹配的好友"}
                </div>
              ) : (
                groupedFriends.map(([group, items]) => {
                  const groupCollapsed = !query && collapsedFriendGroups.includes(group);
                  return (
                    <div key={group} className="mb-0.5">
                      <button
                        type="button"
                        onClick={() => toggleFriendGroup(group)}
                        aria-expanded={!groupCollapsed}
                        className="mb-0.5 flex w-full items-center gap-1 rounded-md px-2 py-1 text-left transition hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
                      >
                        <ChevronDown
                          size={9}
                          className={
                            "shrink-0 text-[var(--text-3)] transition " +
                            (groupCollapsed ? "-rotate-90" : "")
                          }
                        />
                        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-[var(--text-2)]">
                          {group}
                        </span>
                        <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px text-[10px] text-[var(--text-3)]">
                          {items.length} 个
                        </span>
                      </button>
                      {!groupCollapsed
                        ? items.map((friend) => {
                            const label = friend.remark || friend.user.name;
                            return (
                              <SidebarRow
                                key={friend.user.id}
                                className="ml-1.5"
                                icon={
                                  <span className="relative inline-flex">
                                    <Avatar name={label} seed={friend.user.id} size={22} />
                                    <span
                                      className={
                                        "absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--sidebar)] " +
                                        (friend.online ? "bg-emerald-500" : "bg-zinc-300")
                                      }
                                      title={friend.online ? "在线" : "离线"}
                                    />
                                  </span>
                                }
                                title={label}
                                subtitle={friend.online ? "在线" : "离线"}
                                active={
                                  location.pathname === "/connections" &&
                                  new URLSearchParams(location.search).get("dm") === friend.user.id
                                }
                                onClick={() => go(`/connections?dm=${encodeURIComponent(friend.user.id)}`)}
                                ariaLabel={`打开私聊 ${label}`}
                              />
                            );
                          })
                        : null}
                    </div>
                  );
                })
              )
            ) : null}
          </div>
        ) : null}
        </div>
      )}
    </div>
  );
}
