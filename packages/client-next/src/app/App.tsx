import { useEffect, useState } from "react";
import { QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { BrowserRouter, useLocation, useNavigate } from "react-router-dom";
import { ApiError, GatewayEventsProvider, api, initClientTransport, queryClient } from "../core/index.ts";
import { AppShell } from "../ui/layout/index.ts";
import { ErrorState, TooltipProvider } from "../ui/kit/index.ts";import { Spinner } from "../ui/kit/Feedback.tsx";
import { Toaster, toast } from "../ui/overlays/index.ts";
import { ThemeEffect } from "../ui/theme.tsx";
import { AppSidebar } from "./Sidebar.tsx";
import { TransportStatusBadge } from "./TransportStatusBadge.tsx";
import { AuthScreen } from "./AuthScreen.tsx";
import { CreateLocalRoomModal } from "./CreateLocalRoomModal.tsx";
import { CreateSharedRoomModal } from "./CreateSharedRoomModal.tsx";
import {
  DesktopWindowChrome,
  PwaBridge,
  PwaInstallBanner,
  WindowControls,
  desktopBridge,
} from "../features/platform/index.ts";
import { AppRoutes } from "./routes.tsx";
import { useMobileViewportKeyboard } from "./mobile-viewport.ts";

function BootScreen({ label = "正在连接个人助手…" }: { label?: string }) {
  return (
    <>
      <DesktopWindowChrome />
      <div className="flex min-h-dvh items-center justify-center gap-2 bg-[var(--canvas)] text-[12.5px] text-[var(--text-3)]">
        <Spinner size={16} />
        {label}
      </div>
    </>
  );
}

function closeWindow(): void {
  const controls = desktopBridge()?.windowControls;
  if (controls?.close) {
    controls.close();
    return;
  }
  try {
    window.close();
  } catch {
    // 浏览器可能禁止脚本关闭
  }
  toast.info("浏览器不允许脚本关闭当前标签页，请使用标签页上的关闭按钮");
}

function AppInner() {
  useMobileViewportKeyboard();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [authRequired, setAuthRequired] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("hl.ui.sidebarCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [createLocalRoomOpen, setCreateLocalRoomOpen] = useState(false);
  const [createSharedRoomOpen, setCreateSharedRoomOpen] = useState(false);

  const metaQuery = useQuery({
    queryKey: ["meta"],
    queryFn: () => api.meta(),
    retry: false,
    staleTime: 30_000,
  });
  const botsQuery = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    retry: false,
    enabled: !authRequired,
    staleTime: 10_000,
  });

  useEffect(() => {
    const onAuth = (): void => setAuthRequired(true);
    window.addEventListener("hl:auth-required", onAuth);
    return () => window.removeEventListener("hl:auth-required", onAuth);
  }, []);

  useEffect(() => {
    const error = metaQuery.error ?? botsQuery.error;
    if (error instanceof ApiError && error.status === 401) setAuthRequired(true);
  }, [metaQuery.error, botsQuery.error]);

  useEffect(() => {
    if (!metaQuery.data) return;
    initClientTransport(metaQuery.data);
  }, [metaQuery.data]);

  const persistSidebar = (collapsed: boolean): void => {
    setSidebarCollapsed(collapsed);
    try {
      localStorage.setItem("hl.ui.sidebarCollapsed", collapsed ? "1" : "0");
    } catch {
      // ignore
    }
  };

  const toggleSidebar = (): void => {
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
      setMobileSidebarOpen((value) => !value);
      return;
    }
    persistSidebar(!sidebarCollapsed);
  };

  if (authRequired) {
    return (
      <AuthScreen
        onSuccess={() => {
          setAuthRequired(false);
          void queryClient.invalidateQueries();
        }}
      />
    );
  }

  if (metaQuery.isLoading && !metaQuery.data) return <BootScreen />;

  if (metaQuery.error && !metaQuery.data) {
    const message = metaQuery.error instanceof Error ? metaQuery.error.message : String(metaQuery.error);
    return (
      <>
        <DesktopWindowChrome />
        <div className="flex min-h-dvh items-center justify-center bg-[var(--canvas)] p-6">
          <ErrorState
            title="无法连接个人助手"
            message={message}
            onRetry={() => void metaQuery.refetch()}
          />
        </div>
      </>
    );
  }

  const meta = metaQuery.data;
  if (!meta) return <BootScreen />;
  const bots = botsQuery.data ?? [];
  const gatewayMode = meta.gatewayMode !== false;
  const isRootPage = location.pathname === "/" || location.pathname === "/chats";
  const isPluginHost = /^\/plugins\/[^/]+\/?$/.test(location.pathname);

  const closeCurrentPage = (): void => {
    if (isRootPage) {
      closeWindow();
      return;
    }
    if (location.key !== "default" && window.history.length > 1) {
      void navigate(-1);
      return;
    }
    void navigate("/chats");
  };

  if (isPluginHost) {
    const host = (
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]">
        <AppRoutes />
      </div>
    );
    return gatewayMode ? <GatewayEventsProvider>{host}</GatewayEventsProvider> : host;
  }

  const hasDesktopWindow = Boolean(desktopBridge()?.windowControls);
  const shellValue = {
    sidebarCollapsed,
    mobileSidebarOpen,
    toggleSidebar,
    openMobileSidebar: () => setMobileSidebarOpen(true),
    closeMobileSidebar: () => setMobileSidebarOpen(false),
    closePage: closeCurrentPage,
    isRootPage,
    mobileStatus: <TransportStatusBadge />,
    windowControls: hasDesktopWindow ? <WindowControls /> : undefined,
    toggleMaximizeWindow: () => desktopBridge()?.windowControls?.maximize?.(),
  };

  const shell = (
    <AppShell
      value={shellValue}
      sidebar={
        <AppSidebar
          bots={bots}
          gatewayMode={gatewayMode}
          onNavigate={() => setMobileSidebarOpen(false)}
          onCreateLocalRoom={() => setCreateLocalRoomOpen(true)}
          onCreateSharedRoom={() => setCreateSharedRoomOpen(true)}
        />
      }
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {gatewayMode ? <PwaInstallBanner /> : null}
        <AppRoutes />
      </div>
      <CreateLocalRoomModal
        open={createLocalRoomOpen}
        bots={bots}
        onOpenChange={setCreateLocalRoomOpen}
        onCreated={(roomId) => {
          void queryClient.invalidateQueries({ queryKey: ["local-rooms"] });
          void navigate(`/rooms/local/${encodeURIComponent(roomId)}`);
        }}
      />
      {gatewayMode ? (
        <CreateSharedRoomModal
          open={createSharedRoomOpen}
          onOpenChange={setCreateSharedRoomOpen}
          onCreated={(roomId) => {
            void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
            void navigate(`/rooms/shared/${encodeURIComponent(roomId)}`);
          }}
        />
      ) : null}
      <PwaBridge enabled={gatewayMode} />
    </AppShell>
  );

  return gatewayMode ? <GatewayEventsProvider>{shell}</GatewayEventsProvider> : shell;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeEffect />
      <TooltipProvider>
        <BrowserRouter>
          <AppInner />
        </BrowserRouter>
        <Toaster position="top-center" richColors closeButton />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
