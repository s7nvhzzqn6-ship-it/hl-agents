import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Spinner } from "../ui/kit/index.ts";
import { UiKitPage } from "./UiKitPage.tsx";

function lazyNamed<TModule extends Record<string, unknown>>(
  loader: () => Promise<TModule>,
  name: keyof TModule,
) {
  return lazy(async () => {
    const module = await loader();
    return { default: module[name] as ComponentType };
  });
}

const ChatPage = lazyNamed(() => import("../features/chat/index.tsx"), "ChatPage");
const TodayPage = lazyNamed(() => import("../features/today/index.tsx"), "TodayPage");
const AgentsPage = lazyNamed(() => import("../features/bots/index.tsx"), "AgentsPage");
const AgentDetailPage = lazyNamed(() => import("../features/bots/index.tsx"), "AgentDetailPage");
const LocalRoomPage = lazyNamed(() => import("../features/rooms/index.tsx"), "LocalRoomPage");
const SharedRoomPage = lazyNamed(() => import("../features/rooms/index.tsx"), "SharedRoomPage");
const ConnectionsPage = lazyNamed(() => import("../features/connections/index.tsx"), "ConnectionsPage");
const GatewayPage = lazyNamed(() => import("../features/connections/index.tsx"), "GatewayPage");
const PwaPage = lazyNamed(() => import("../features/connections/index.tsx"), "PwaPage");
const RemoteHostsPage = lazyNamed(() => import("../features/connections/index.tsx"), "RemoteHostsPage");
const RemoteBotsPage = lazyNamed(() => import("../features/connections/index.tsx"), "RemoteBotsPage");
const CapabilitiesPage = lazyNamed(() => import("../features/capabilities/index.tsx"), "CapabilitiesPage");
const TemplatesPage = lazyNamed(() => import("../features/capabilities/index.tsx"), "TemplatesPage");
const SkillsPage = lazyNamed(() => import("../features/capabilities/index.tsx"), "SkillsPage");
const McpPage = lazyNamed(() => import("../features/capabilities/index.tsx"), "McpPage");
const ConnectorsPage = lazyNamed(() => import("../features/capabilities/index.tsx"), "ConnectorsPage");
const PluginsPage = lazyNamed(() => import("../features/plugins/index.tsx"), "PluginsPage");
const PluginHostPage = lazyNamed(() => import("../features/plugins/index.tsx"), "PluginHostPage");
const LibraryPage = lazyNamed(() => import("../features/library/index.tsx"), "LibraryPage");
const KnowledgePage = lazyNamed(() => import("../features/library/index.tsx"), "KnowledgePage");
const MemoryPage = lazyNamed(() => import("../features/library/index.tsx"), "MemoryPage");
const DocumentsPage = lazyNamed(() => import("../features/library/index.tsx"), "DocumentsPage");
const VaultPage = lazyNamed(() => import("../features/library/index.tsx"), "VaultPage");
const SitesPage = lazyNamed(() => import("../features/library/index.tsx"), "SitesPage");
const RoutinesPage = lazyNamed(() => import("../features/routines/index.tsx"), "RoutinesPage");
const ScheduledPage = lazyNamed(() => import("../features/routines/index.tsx"), "ScheduledPage");
const WorkflowsPage = lazyNamed(() => import("../features/routines/index.tsx"), "WorkflowsPage");
const WebJobsPage = lazyNamed(() => import("../features/routines/index.tsx"), "WebJobsPage");
const InboxPage = lazyNamed(() => import("../features/routines/index.tsx"), "InboxPage");
const SettingsPage = lazyNamed(() => import("../features/settings/index.tsx"), "SettingsPage");

const LEGACY_PAGE_ROUTES: Record<string, string> = {
  today: "/today",
  agents: "/agents",
  agent: "/agents",
  agentSettings: "/agents",
  connections: "/connections",
  gateway: "/gateway",
  pwa: "/pwa",
  remoteHosts: "/remote-hosts",
  remoteBots: "/remote-bots",
  capabilities: "/capabilities",
  templates: "/templates",
  skills: "/skills",
  mcp: "/mcp",
  connectors: "/connectors",
  plugins: "/plugins",
  library: "/library",
  knowledge: "/knowledge",
  memory: "/memory",
  documents: "/documents",
  vault: "/vault",
  sites: "/sites",
  routines: "/routines",
  scheduled: "/scheduled",
  workflows: "/workflows",
  webjobs: "/webjobs",
  inbox: "/inbox",
  settings: "/settings",
};

/** 旧深链兼容：`#?p=knowledge` → `/knowledge`，保留原有 query；`?dm=` → `/connections?dm=`。 */
function legacyTarget(location: { pathname: string; search: string }): string | null {
  const hash = typeof window !== "undefined" ? window.location.hash : "";
  const legacy = /^#\?p=([^&]+)/.exec(hash);
  if (legacy) {
    const target = LEGACY_PAGE_ROUTES[decodeURIComponent(legacy[1]!)] ?? "/chats";
    const params = new URLSearchParams(hash.split("?")[1] ?? "");
    params.delete("p");
    const query = params.toString();
    return target + (query ? `?${query}` : "");
  }
  const search = new URLSearchParams(location.search);
  const dm = search.get("dm");
  if (dm && location.pathname !== "/connections") {
    return `/connections?dm=${encodeURIComponent(dm)}`;
  }
  return null;
}

function RootRedirect() {
  const location = useLocation();
  return <Navigate to={"/chats" + location.search} replace />;
}

function RouteFallback() {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-[12.5px] text-[var(--text-3)]">
      <Spinner size={16} />
      正在加载页面…
    </div>
  );
}

export function AppRoutes() {
  const location = useLocation();
  const redirect = legacyTarget(location);
  if (redirect) return <Navigate to={redirect} replace />;
  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
          <Route path="/" element={<RootRedirect />} />
          <Route path="/chats" element={<ChatPage />} />
          <Route path="/today" element={<TodayPage />} />
          <Route path="/agents" element={<AgentsPage />} />
          <Route path="/agents/:botId" element={<AgentDetailPage />} />
          <Route path="/rooms/local/:roomId" element={<LocalRoomPage />} />
          <Route path="/rooms/shared/:roomId" element={<SharedRoomPage />} />
          <Route path="/connections" element={<ConnectionsPage />} />
          <Route path="/gateway" element={<GatewayPage />} />
          <Route path="/pwa" element={<PwaPage />} />
          <Route path="/remote-hosts" element={<RemoteHostsPage />} />
          <Route path="/remote-bots" element={<RemoteBotsPage />} />
          <Route path="/capabilities" element={<CapabilitiesPage />} />
          <Route path="/templates" element={<TemplatesPage />} />
          <Route path="/skills" element={<SkillsPage />} />
          <Route path="/mcp" element={<McpPage />} />
          <Route path="/connectors" element={<ConnectorsPage />} />
          <Route path="/plugins" element={<PluginsPage />} />
          <Route path="/plugins/:pluginId" element={<PluginHostPage />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/memory" element={<MemoryPage />} />
          <Route path="/documents" element={<DocumentsPage />} />
          <Route path="/vault" element={<VaultPage />} />
          <Route path="/sites" element={<SitesPage />} />
          <Route path="/routines" element={<RoutinesPage />} />
          <Route path="/scheduled" element={<ScheduledPage />} />
          <Route path="/workflows" element={<WorkflowsPage />} />
          <Route path="/webjobs" element={<WebJobsPage />} />
          <Route path="/inbox" element={<InboxPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/ui-kit" element={<UiKitPage />} />
          <Route path="*" element={<Navigate to="/chats" replace />} />
        </Routes>
    </Suspense>
  );
}
