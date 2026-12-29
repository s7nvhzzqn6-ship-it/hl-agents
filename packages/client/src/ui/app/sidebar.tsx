import { useEffect, useState } from "react";
import type { BotSummary, FriendContactView, RoomSummary, SharedRoomSummary } from "@hl/contracts";
import type { GatewaySocialController } from "./use-gateway-social.ts";
import { BotAvatar } from "../bot-avatar.tsx";
import { BrandMark } from "../brand.tsx";
import {
  ChevronDownIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  XIcon,
} from "../icons.tsx";
import { OtherBotRow, UnreadBadge } from "./components.tsx";
import { NavStrip } from "./shell/nav-rail.tsx";
import { SidebarRoomsSection } from "../rooms/sidebar-rooms.tsx";
import { SidebarSharedRoomsSection } from "../rooms/shared-rooms-sidebar.tsx";
import type { NavDestination } from "./navigation.ts";
import {
  botPresence,
  displayPhaseOf,
  presenceDotClass,
  presenceLabel,
  shouldAnimateSidebarAvatar,
  statusLabel,
  type Connection,
} from "./helpers.ts";
import { SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "./sidebar-width.ts";
import type { SidebarController } from "./use-sidebar.ts";

function friendTimeLabel(ts: number): string {
  const date = new Date(ts);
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

export function Sidebar({
  sidebar,
  bots,
  botId,
  connection,
  onSwitchBot,
  onOpenBotSettings,
  onPrefetchBot,
  onOpenSettings,
  onCreateBot,
  warmSettings,
  social,
  gatewayEnabled = true,
  onOpenGatewayFriends,
  onOpenGatewayDm,
  mode = "classic",
  destination,
  onNavigate,
  todayCount = 0,
  rooms = [],
  activeRoomId = null,
  onOpenRoom,
  onCreateRoom,
  sharedRooms = [],
  activeSharedRoomId = null,
  sharedInviteCount = 0,
  onOpenSharedRoom,
  onCreateSharedRoom,
  onOpenSharedInviteCenter,
}: {
  rooms?: RoomSummary[];
  activeRoomId?: string | null;
  onOpenRoom?: (roomId: string) => void;
  onCreateRoom?: () => void;
  sharedRooms?: SharedRoomSummary[];
  activeSharedRoomId?: string | null;
  sharedInviteCount?: number;
  onOpenSharedRoom?: (roomId: string) => void;
  onCreateSharedRoom?: () => void;
  onOpenSharedInviteCenter?: () => void;
  mode?: "workspace" | "classic";
  destination?: NavDestination;
  onNavigate?: (destination: NavDestination) => void;
  todayCount?: number;
  sidebar: SidebarController;
  bots: BotSummary[];
  botId: string;
  connection: Connection;
  onSwitchBot: (botId: string) => void;
  onOpenBotSettings: (botId: string) => void;
  onPrefetchBot: (botId: string) => void;
  onOpenSettings: () => void;
  onCreateBot: () => void;
  warmSettings: { onPointerEnter: () => void; onFocus: () => void };
  social: GatewaySocialController;
  /** 本地匿名模式为 false：隐藏好友/私聊入口，不显示“未配置 Gateway” */
  gatewayEnabled?: boolean;
  onOpenGatewayFriends: () => void;
  onOpenGatewayDm: (friend: FriendContactView) => void;
}) {
  const [friendsCollapsed, setFriendsCollapsed] = useState(false);
  const [collapsedFriendGroups, setCollapsedFriendGroups] = useState<string[]>([]);
  useEffect(() => {
    try {
      setFriendsCollapsed(localStorage.getItem("hl.sidebar.friendsCollapsed") === "1");
      const raw = localStorage.getItem("hl.sidebar.collapsedFriendGroups");
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          setCollapsedFriendGroups(parsed.filter((item): item is string => typeof item === "string"));
        }
      }
    } catch {
      // ignore
    }
  }, []);
  function toggleFriendsCollapsed(): void {
    setFriendsCollapsed((current) => {
      const next = !current;
      try { localStorage.setItem("hl.sidebar.friendsCollapsed", next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  }
  function toggleFriendGroup(name: string): void {
    setCollapsedFriendGroups((current) => {
      const next = current.includes(name) ? current.filter((item) => item !== name) : [...current, name];
      try { localStorage.setItem("hl.sidebar.collapsedFriendGroups", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }
  const {
    drawerOpen,
    closeDrawer,
    collapsed,
    setCollapsed,
    sidebarWidth,
    sidebarResizing,
    botSearch,
    setBotSearch,
    otherCollapsed,
    collapsedGroups,
    toggleOtherCollapsed,
    toggleGroup,
    startSidebarResize,
    resetSidebarWidth,
    nudgeSidebarWidth,
    rail: sidebarRail,
  } = sidebar;
  const workspaceMode = mode === "workspace";
  // 新壳已有 52px 导航轨，不再把 Bot 侧栏折叠成第二条图标轨；经典壳保留旧行为。
  const rail = !workspaceMode && sidebarRail;

  const isPrimary = (entry: (typeof bots)[number]): boolean => entry.primary === true || entry.id === "main";
  const mainBotEntry = bots.find(isPrimary) ?? null;
  const otherBots = bots.filter((entry) => !isPrimary(entry));
  const mainPhase = mainBotEntry ? displayPhaseOf(mainBotEntry) : "idle";
  const mainPresence = mainBotEntry ? botPresence(mainBotEntry, connection) : "offline";
  const search = botSearch.trim().toLowerCase();
  const filteredOtherBots = search
    ? otherBots.filter(
        (entry) =>
          entry.name.toLowerCase().includes(search) ||
          entry.id.toLowerCase().includes(search) ||
          (entry.group ?? "").toLowerCase().includes(search),
      )
    : otherBots;
  const hasBotGroups = otherBots.some((entry) => Boolean(entry.group?.trim()));
  const botGroupCount = new Set(
    otherBots.map((entry) => entry.group?.trim() || "未分组"),
  ).size;
  const groupedOtherBots: Array<[string, BotSummary[]]> = (() => {
    const groups = new Map<string, BotSummary[]>();
    for (const entry of filteredOtherBots) {
      const key = entry.group?.trim() || "未分组";
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    return [...groups.entries()].sort(([a], [b]) => {
      if (a === "未分组") return 1;
      if (b === "未分组") return -1;
      return a.localeCompare(b, "zh-CN");
    });
  })();

  // 新壳隐藏 Bot 侧栏时直接让出全部宽度，只保留最左侧 NavRail
  if (workspaceMode && collapsed && !drawerOpen) return null;

  return (
    <>
      {drawerOpen ? (
        <button
          type="button"
          aria-label="关闭侧栏"
          onClick={() => closeDrawer()}
          className="fixed inset-0 z-30 bg-black/25 backdrop-blur-sm md:hidden"
        />
      ) : null}

      <aside
        style={{ "--sidebar-width": sidebarWidth + "px" } as React.CSSProperties}
        className={
          "app-sidebar fixed inset-y-0 left-0 z-40 flex w-[min(286px,85vw)] shrink-0 flex-col border-r md:relative md:z-auto md:translate-x-0 " +
          (sidebarResizing ? "transition-none" : "transition-[width,transform] duration-300 ease-out") +
          " " +
          (rail ? "md:w-[60px]" : "md:w-[var(--sidebar-width)]") +
          " " +
          (drawerOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full")
        }
      >
        <div className="titlebar desktop-drag flex shrink-0 items-center gap-2 px-3">
          {!rail ? (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <BrandMark size={20} />
              <span className="sidebar-label min-w-0 truncate">HL Agents</span>
            </div>
          ) : null}
          {(
            <button
              type="button"
              onClick={() => setCollapsed(!collapsed)}
              className="hidden h-8 w-8 shrink-0 items-center justify-center self-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 md:flex"
              aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
              title={collapsed ? "展开侧栏（Ctrl/⌘ + B）" : "收起侧栏（Ctrl/⌘ + B）"}
            >
              {collapsed ? <PanelLeftOpenIcon size={16} /> : <PanelLeftCloseIcon size={16} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => closeDrawer()}
            className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 md:hidden"
            aria-label="关闭侧栏"
          >
            <XIcon size={16} />
          </button>
        </div>

        {workspaceMode && destination && onNavigate ? (
          <NavStrip destination={destination} onNavigate={onNavigate} badges={{ today: todayCount }} />
        ) : null}

        <div className={"min-h-0 flex-1 overflow-y-auto " + (rail ? "px-2" : "px-3")}>
          {/* 主 Bot 固定在侧栏最上方 */}
          {mainBotEntry ? (
            rail ? (
              <button
                type="button"
                title={"主 Bot · " + mainBotEntry.name + " · " + statusLabel(mainPhase)}
                onClick={() => onSwitchBot(mainBotEntry.id)}
                onPointerEnter={() => onPrefetchBot(mainBotEntry.id)}
                onPointerDown={() => onPrefetchBot(mainBotEntry.id)}
                onFocus={() => onPrefetchBot(mainBotEntry.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onOpenBotSettings(mainBotEntry.id);
                }}
                className={
                  "relative mx-auto mb-1 flex h-10 w-10 items-center justify-center rounded-2xl border border-black/[0.14] bg-black/[0.05] " +
                  (!activeRoomId && mainBotEntry.id === botId ? "source-rail-active" : "")
                }
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full">
                  <BotAvatar
                    name={mainBotEntry.name}
                    seed={mainBotEntry.id}
                    avatar={mainBotEntry.avatar}
                    phase={mainPhase}
                    size={32}
                    animated={shouldAnimateSidebarAvatar(!activeRoomId && mainBotEntry.id === botId, mainPhase)}
                  />
                </span>
                <span
                  title={presenceLabel(mainPresence)}
                  className={
                    "presence-ring absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full " +
                    presenceDotClass(mainPresence)
                  }
                />
                <UnreadBadge count={mainBotEntry.unread} className="absolute -right-1 -top-1" />
              </button>
            ) : (
              <div
                role="button"
                tabIndex={0}
                onClick={() => onSwitchBot(mainBotEntry.id)}
                onPointerEnter={() => onPrefetchBot(mainBotEntry.id)}
                onPointerDown={() => onPrefetchBot(mainBotEntry.id)}
                onFocus={() => onPrefetchBot(mainBotEntry.id)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onSwitchBot(mainBotEntry.id);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onOpenBotSettings(mainBotEntry.id);
                }}
                className={
                  "source-row group relative mb-1 w-full px-2.5 py-2 text-left transition " +
                  (!activeRoomId && mainBotEntry.id === botId ? "source-row-active" : "")
                }
              >
                <div className="relative flex items-center gap-2.5">
                  <div className="relative shrink-0">
                    <div className="flex h-9 w-9 items-center justify-center rounded-full">
                      <BotAvatar
                        name={mainBotEntry.name}
                        seed={mainBotEntry.id}
                        avatar={mainBotEntry.avatar}
                        phase={mainPhase}
                        size={36}
                        animated={shouldAnimateSidebarAvatar(!activeRoomId && mainBotEntry.id === botId, mainPhase)}
                      />
                    </div>
                  </div>
                  <div className="min-w-0 flex-1 pr-[44px] md:pr-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[14px] font-semibold">
                        {mainBotEntry.name}
                      </span>
                      <span className="source-chip rounded-full bg-black/[0.08] px-1.5 py-px text-[12px] text-zinc-700">
                        主
                      </span>
                      {mainBotEntry.needsYou ? (
                        <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700">
                          {mainBotEntry.needsYou} 件等你决定
                        </span>
                      ) : (
                        <UnreadBadge count={mainBotEntry.unread} />
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 text-[13px] text-zinc-500">
                      <span className="min-w-0 flex-1 truncate">
                        {mainBotEntry.needsYou
                          ? `有 ${mainBotEntry.needsYou} 件事需要你决定`
                          : mainBotEntry.currentMatter?.title
                            ? `${mainBotEntry.currentMatter.status === "waiting" ? "在等结果" : "在跟进"}：${mainBotEntry.currentMatter.title}`
                            : statusLabel(mainPhase)}
                        {!mainBotEntry.needsYou && !mainBotEntry.currentMatter ? (
                          <span className="hidden sm:inline"> · 和你的主对话</span>
                        ) : null}
                      </span>
                      <span
                        title={presenceLabel(mainPresence)}
                        className="ml-auto flex shrink-0 items-center gap-1 text-[11.5px] text-zinc-500 transition-opacity md:group-hover:opacity-0 md:group-focus-within:opacity-0"
                      >
                        <span
                          className={
                            "h-1.5 w-1.5 rounded-full " + presenceDotClass(mainPresence)
                          }
                        />
                        {presenceLabel(mainPresence)}
                      </span>
                    </div>
                  </div>
                  <div className="pointer-events-auto absolute right-0 top-1/2 z-10 flex -translate-y-1/2 items-center transition-opacity md:pointer-events-none md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:opacity-100">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onOpenBotSettings(mainBotEntry.id);
                      }}
                      className="source-action flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-7 md:w-7"
                      aria-label={"配置 " + mainBotEntry.name}
                      title="Bot 配置（右键）"
                    >
                      <SettingsIcon size={12} />
                    </button>
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-2 text-[12px] text-zinc-500">
                    {mainBotEntry.currentActivity?.title && !mainBotEntry.needsYou && !mainBotEntry.currentMatter ? (
                      <span className="min-w-0 flex-1 truncate text-zinc-600">
                        · {mainBotEntry.currentActivity.title}
                      </span>
                    ) : null}
                    {mainBotEntry.queuedTasks ? (
                      <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 text-[10px] text-amber-700">
                        排队 {mainBotEntry.queuedTasks}
                      </span>
                    ) : null}
                </div>
              </div>
            )
          ) : null}

          {!rail ? (
            <div className="relative mb-2 px-1">
              <SearchIcon
                size={12}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400"
              />
              <input
                value={botSearch}
                onChange={(event) => setBotSearch(event.target.value)}
                placeholder="搜索 Bot、群聊…"
                aria-label="搜索 Bot 或群聊"
                spellCheck={false}
                className="field h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-8 pr-7 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none"
              />
              {botSearch ? (
                <button
                  type="button"
                  onClick={() => setBotSearch("")}
                  className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
                  aria-label="清除搜索"
                >
                  <XIcon size={10} />
                </button>
              ) : null}
            </div>
          ) : null}

          {gatewayEnabled && onOpenSharedRoom && onCreateSharedRoom && onOpenSharedInviteCenter ? (
            <SidebarSharedRoomsSection
              rooms={sharedRooms}
              activeRoomId={activeSharedRoomId}
              search={botSearch}
              rail={rail}
              inviteCount={sharedInviteCount}
              onOpenRoom={(roomId) => {
                closeDrawer();
                onOpenSharedRoom(roomId);
              }}
              onCreateRoom={() => {
                closeDrawer();
                onCreateSharedRoom();
              }}
              onOpenInviteCenter={() => {
                closeDrawer();
                onOpenSharedInviteCenter();
              }}
            />
          ) : null}

          {onOpenRoom && onCreateRoom ? (
            <SidebarRoomsSection
              rooms={rooms}
              activeRoomId={activeRoomId}
              search={botSearch}
              rail={rail}
              onOpenRoom={(roomId) => {
                closeDrawer();
                onOpenRoom(roomId);
              }}
              onCreateRoom={() => {
                closeDrawer();
                onCreateRoom();
              }}
            />
          ) : null}

          {gatewayEnabled && !rail ? (() => {
            const friendGroups = (() => {
              const map = new Map<string, FriendContactView[]>();
              for (const friend of social.friends) {
                const groupName = friend.groupId
                  ? social.groups.find((group) => group.id === friend.groupId)?.name ?? "未分组"
                  : "未分组";
                const label = friend.remark || friend.user.name;
                if (search && ![label, friend.user.name, groupName].some((value) => value.toLowerCase().includes(search))) {
                  continue;
                }
                map.set(groupName, [...(map.get(groupName) ?? []), friend]);
              }
              const order = [...social.groups.map((group) => group.name), "未分组"];
              return [...map.entries()].sort(([a], [b]) => {
                if (a === "未分组") return 1;
                if (b === "未分组") return -1;
                return order.indexOf(a) - order.indexOf(b);
              });
            })();
            const pending = social.incoming.length;
            const onlineFriends = social.friends.filter((friend) => friend.online).length;
            return (
              <div className="mb-2">
                <div className="mb-1 flex items-center gap-1 px-1">
                  <button
                    type="button"
                    onClick={toggleFriendsCollapsed}
                    aria-expanded={!friendsCollapsed}
                    className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition hover:bg-black/[0.04]"
                  >
                    <ChevronDownIcon size={10} className={"shrink-0 text-zinc-500 transition " + (friendsCollapsed ? "-rotate-90" : "")} />
                    <span className="truncate text-[12px] font-medium text-zinc-500">
                      好友{social.status === "ready" ? ` · ${social.friends.length}` : ""}
                    </span>
                    {onlineFriends > 0 ? (
                      <span
                        className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-zinc-400"
                        title={`${onlineFriends} 位好友在线`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        {onlineFriends}
                      </span>
                    ) : null}
                    {pending > 0 ? (
                      <span className="rounded-full bg-rose-500 px-1.5 py-px text-[10px] font-semibold text-white">{pending}</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={onOpenGatewayFriends}
                    aria-label="好友管理与添加好友"
                    title="好友管理 / 添加好友"
                    className="flex h-7 w-7 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
                  >
                    <PlusIcon size={12} />
                  </button>
                </div>
                {!friendsCollapsed ? (
                  social.status === "ready" ? (
                    <div className="pl-1">
                      {pending > 0 ? (
                        <button
                          type="button"
                          onClick={onOpenGatewayFriends}
                          className="source-row relative mb-0.5 flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
                        >
                          <span className="h-2 w-2 shrink-0 rounded-full bg-rose-500" />
                          <span className="min-w-0 flex-1 truncate text-[12.5px] text-zinc-700">好友请求</span>
                          <span className="rounded-full bg-rose-500/10 px-1.5 py-px text-[10.5px] font-medium text-rose-600">{pending}</span>
                        </button>
                      ) : null}
                      {social.friends.length === 0 ? (
                        <button
                          type="button"
                          onClick={onOpenGatewayFriends}
                          className="w-full rounded-lg px-2.5 py-2 text-left text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
                        >
                          还没有好友 · 点击添加
                        </button>
                      ) : null}
                      {friendGroups.map(([groupName, items]) => {
                        const groupCollapsed = !search && collapsedFriendGroups.includes(groupName);
                        return (
                          <div key={groupName} className="mb-0.5">
                            <button
                              type="button"
                              onClick={() => toggleFriendGroup(groupName)}
                              aria-expanded={!groupCollapsed}
                              className="flex w-full items-center gap-1 rounded-md px-1.5 py-1 text-left transition hover:bg-black/[0.04]"
                            >
                              <ChevronDownIcon size={9} className={"shrink-0 text-zinc-500 transition " + (groupCollapsed ? "-rotate-90" : "")} />
                              <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-zinc-500">{groupName}</span>
                              <span className="text-[10.5px] text-zinc-400">{items.length}</span>
                            </button>
                            {!groupCollapsed ? (
                              <div className="space-y-0.5">
                                {items.map((friend) => {
                                  const label = friend.remark || friend.user.name;
                                  const conversation = social.conversations.find((entry) =>
                                    entry.participants.some((participant) => participant.id === friend.user.id),
                                  );
                                  const unread = conversation?.unread ?? 0;
                                  const last = conversation?.lastMessage;
                                  const preview = last
                                    ? (last.senderType === "bot" ? "AI 助手：" : "") +
                                      last.content.replace(/\s+/g, " ").trim()
                                    : "";
                                  return (
                                    <button
                                      key={friend.user.id}
                                      type="button"
                                      onClick={() => onOpenGatewayDm(friend)}
                                      aria-label={`打开私聊 ${label}`}
                                      className="source-row group relative flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left"
                                    >
                                      <span
                                        className={
                                          "relative mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-black/[0.05] text-[11px] font-semibold text-zinc-600 " +
                                          (friend.online ? "ring-2 ring-emerald-500/15" : "")
                                        }
                                      >
                                        {(label.trim()[0] || "?").toUpperCase()}
                                        {friend.online ? (
                                          <span
                                            aria-label="在线"
                                            title="在线"
                                            className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--sidebar)] bg-emerald-500"
                                          />
                                        ) : null}
                                      </span>
                                      <span className="min-w-0 flex-1">
                                        <span className="flex items-center gap-1.5">
                                          <span className="truncate text-[13px] font-medium text-zinc-800">{label}</span>
                                          {last ? (
                                            <span className="ml-auto shrink-0 text-[10.5px] text-zinc-400">
                                              {friendTimeLabel(last.createdAt)}
                                            </span>
                                          ) : null}
                                        </span>
                                        {preview ? (
                                          <span className="mt-0.5 block truncate text-[11.5px] text-zinc-500">
                                            {preview}
                                          </span>
                                        ) : friend.online ? (
                                          <span className="mt-0.5 block text-[11px] text-emerald-600/80">在线</span>
                                        ) : null}
                                      </span>
                                      {unread > 0 ? <UnreadBadge count={unread} /> : null}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : social.status === "unconfigured" ? (
                    <button
                      type="button"
                      onClick={onOpenGatewayFriends}
                      className="w-full rounded-lg px-2.5 py-2 text-left text-[11.5px] text-zinc-500 transition hover:bg-black/[0.04]"
                    >
                      未配置 Gateway
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onOpenGatewayFriends}
                      className="w-full rounded-lg px-2.5 py-2 text-left text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
                    >
                      {social.status === "loading" ? "好友加载中…" : "登录 Gateway 使用好友/私聊"}
                    </button>
                  )
                ) : null}
              </div>
            );
          })() : null}

          {!rail ? (
            <div className="mb-2 flex items-center gap-1 px-1">
              <button
                type="button"
                onClick={toggleOtherCollapsed}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-1 text-left transition hover:bg-black/[0.04]"
                aria-expanded={!otherCollapsed}
                title={otherCollapsed ? "展开其他 Bot" : "折叠其他 Bot"}
              >
                <ChevronDownIcon
                  size={10}
                  className={
                    "shrink-0 text-zinc-500 transition " +
                    (otherCollapsed ? "-rotate-90" : "")
                  }
                />
                <span className="truncate text-[12px] font-medium text-zinc-500">
                  {hasBotGroups
                    ? `其他 Bot · ${otherBots.length}（${botGroupCount} 组）`
                    : `其他 Bot · ${otherBots.length}`}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onCreateBot()}
                className="flex h-7 w-7 items-center justify-center rounded-md bg-black/[0.03] text-zinc-500 transition hover:bg-black/[0.07] hover:text-zinc-800"
                aria-label="新建 Bot"
                title="新建 Bot"
              >
                <PlusIcon size={12} />
              </button>
            </div>
          ) : null}
          {rail
            ? otherBots.map((item) => (
                <OtherBotRow
                  key={item.id}
                  item={item}
                  active={!activeRoomId && item.id === botId}
                  phase={displayPhaseOf(item)}
                  presence={botPresence(item, connection)}
                  rail
                  onSwitchBot={onSwitchBot}
                  onOpenBotSettings={onOpenBotSettings}
                  onPrefetchBot={onPrefetchBot}
                />
              ))
            : !otherCollapsed
              ? hasBotGroups
                ? filteredOtherBots.length === 0
                  ? (
                      <p className="px-2 py-4 text-center text-[12px] text-zinc-500">
                        {search ? "没有匹配的 Bot" : "还没有其他 Bot"}
                      </p>
                    )
                  : groupedOtherBots.map(([group, items]) => {
                      const groupCollapsed =
                        !search &&
                        collapsedGroups.includes(group) &&
                        !items.some((entry) => entry.id === botId);
                      return (
                        <div key={group} className="mb-1">
                          <button
                            type="button"
                            onClick={() => toggleGroup(group)}
                            className="mb-0.5 flex w-full items-center gap-1 rounded-md px-2 py-1 text-left transition hover:bg-black/[0.04]"
                            aria-expanded={!groupCollapsed}
                            title={groupCollapsed ? "展开分组" : "折叠分组"}
                          >
                            <ChevronDownIcon
                              size={9}
                              className={
                                "shrink-0 text-zinc-500 transition " +
                                (groupCollapsed ? "-rotate-90" : "")
                              }
                            />
                            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-600">
                              {group}
                            </span>
                            <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-px text-[11.5px] text-zinc-500">
                              {items.length} 个
                            </span>
                          </button>
                          {!groupCollapsed
                            ? items.map((item) => (
                                <OtherBotRow
                                  key={item.id}
                                  item={item}
                                  active={!activeRoomId && item.id === botId}
                                  phase={displayPhaseOf(item)}
                                  presence={botPresence(item, connection)}
                                  onSwitchBot={onSwitchBot}
                                  onOpenBotSettings={onOpenBotSettings}
                                  onPrefetchBot={onPrefetchBot}
                                />
                              ))
                            : null}
                        </div>
                      );
                    })
                : filteredOtherBots.length === 0
                  ? (
                      <p className="px-2 py-4 text-center text-[12px] text-zinc-500">
                        {search ? "没有匹配的 Bot" : "还没有其他 Bot"}
                      </p>
                    )
                  : filteredOtherBots.map((item) => (
                      <OtherBotRow
                        key={item.id}
                        item={item}
                        active={!activeRoomId && item.id === botId}
                        phase={displayPhaseOf(item)}
                        presence={botPresence(item, connection)}
                        onSwitchBot={onSwitchBot}
                        onOpenBotSettings={onOpenBotSettings}
                        onPrefetchBot={onPrefetchBot}
                      />
                    ))
              : null}
        </div>

        {workspaceMode ? null : (
          <div className="mt-auto border-t border-black/[0.07] px-3 py-3">
            {rail ? (
              <button
                type="button"
                onClick={() => void onOpenSettings()}
                {...warmSettings}
                className="mx-auto flex h-9 w-9 items-center justify-center rounded-xl bg-black/[0.03] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-800"
                aria-label="全局设置"
                title="全局设置"
              >
                <SettingsIcon size={15} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void onOpenSettings()}
                {...warmSettings}
                className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition hover:bg-black/[0.045]"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-black/[0.03] text-zinc-500">
                  <SettingsIcon size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-700">全局设置</span>
                <span className="text-[12px] text-zinc-500">›</span>
              </button>
            )}
          </div>
        )}

        {!rail ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整侧栏宽度"
            aria-valuenow={sidebarWidth}
            aria-valuemin={SIDEBAR_WIDTH_MIN}
            aria-valuemax={SIDEBAR_WIDTH_MAX}
            tabIndex={0}
            title="拖动调整宽度，双击恢复默认"
            onPointerDown={startSidebarResize}
            onDoubleClick={resetSidebarWidth}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                nudgeSidebarWidth(-16);
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                nudgeSidebarWidth(16);
              }
            }}
            className="group absolute inset-y-0 -right-1 z-20 hidden w-2 cursor-col-resize touch-none focus:outline-none md:block"
          >
            <span
              className={
                "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors " +
                (sidebarResizing
                  ? "bg-[var(--accent)]"
                  : "bg-transparent group-hover:bg-[var(--accent)] group-focus-visible:bg-[var(--accent)]")
              }
            />
          </div>
        ) : null}
      </aside>
    </>
  );
}
