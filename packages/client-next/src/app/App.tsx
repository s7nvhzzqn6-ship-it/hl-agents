import { useEffect, useState } from "react";
import { QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { BrowserRouter, useNavigate } from "react-router-dom";
import { ApiError, GatewayEventsProvider, api, queryClient } from "../core/index.ts";
import { AppShell } from "../ui/layout/index.ts";
import { Button, ErrorState, TooltipProvider } from "../ui/kit/index.ts";
import { Spinner } from "../ui/kit/Feedback.tsx";
import { Toaster } from "../ui/overlays/index.ts";
import { ThemeEffect } from "../ui/theme.tsx";
import { AppSidebar } from "./Sidebar.tsx";
import { AuthScreen } from "./AuthScreen.tsx";
import { CreateLocalRoomModal } from "./CreateLocalRoomModal.tsx";
import { CreateSharedRoomModal } from "./CreateSharedRoomModal.tsx";
import { PwaBridge, PwaInstallBanner } from "../features/platform/index.ts";
import { AppRoutes } from "./routes.tsx";

function BootScreen({ label = "正在连接工作台…" }: { label?: string }) {
  return (
    <div className="flex min-h-dvh items-center justify-center gap-2 bg-[var(--canvas)] text-[12.5px] text-[var(--text-3)]">
      <Spinner size={16} />
      {label}
    </div>
  );
}

function AppInner() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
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
      <div className="flex min-h-dvh items-center justify-center bg-[var(--canvas)] p-6">
        <ErrorState
          title="无法连接工作台"
          message={message}
          onRetry={() => void metaQuery.refetch()}
        />
      </div>
    );
  }

  const meta = metaQuery.data;
  if (!meta) return <BootScreen />;
  const bots = botsQuery.data ?? [];
  const gatewayMode = meta.gatewayMode !== false;

  const shellValue = {
    sidebarCollapsed,
    mobileSidebarOpen,
    toggleSidebar,
    openMobileSidebar: () => setMobileSidebarOpen(true),
    closeMobileSidebar: () => setMobileSidebarOpen(false),
    closePage: () => navigate("/chats"),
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
      <div className="flex min-h-0 flex-1 flex-col">
        {gatewayMode ? <PwaInstallBanner /> : null}
        {bots.length === 0 && !botsQuery.isLoading ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="text-[14px] font-semibold text-[var(--text-1)]">还没有 Bot</div>
            <div className="max-w-sm text-[12.5px] leading-5 text-[var(--text-3)]">
              当前账号下还没有可用的 Bot。请到「助理团队」创建第一个 Bot，或等待主电脑完成初始化。
            </div>
            <Button variant="primary" onClick={() => navigate("/agents")}>
              前往助理团队
            </Button>
          </div>
        ) : (
          <AppRoutes />
        )}
      </div>
      <CreateLocalRoomModal
        open={createLocalRoomOpen}
        bots={bots}
        onOpenChange={setCreateLocalRoomOpen}
        onCreated={(roomId) => {
          void queryClient.invalidateQueries({ queryKey: ["local-rooms"] });
          navigate(`/rooms/local/${encodeURIComponent(roomId)}`);
        }}
      />
      {gatewayMode ? (
        <CreateSharedRoomModal
          open={createSharedRoomOpen}
          onOpenChange={setCreateSharedRoomOpen}
          onCreated={(roomId) => {
            void queryClient.invalidateQueries({ queryKey: ["shared-rooms"] });
            navigate(`/rooms/shared/${encodeURIComponent(roomId)}`);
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
