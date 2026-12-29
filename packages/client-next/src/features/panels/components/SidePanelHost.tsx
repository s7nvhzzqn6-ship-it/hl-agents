import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { ErrorState, LoadingState, cn } from "../../../ui/kit/index.ts";
import { Modal } from "../../../ui/overlays/index.ts";
import { WindowControls } from "../../platform/index.ts";
import {
  SIDE_PANEL_MAX_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  readPanelWidth,
  writePanelWidth,
  type SidePanelKind,
  type SidePanelPayload,
  type SidePanelTab,
} from "../types.ts";
import { useIsMobile } from "../hooks/use-media-query.ts";
import { useOptionalSidePanel } from "../hooks/use-side-panel.tsx";
import { NewTabPicker } from "./NewTabPicker.tsx";
import { PanelTabBar } from "./PanelTabBar.tsx";

const LazyWorkspacePanel = lazy(() =>
  import("./WorkspacePanel.tsx").then((module) => ({ default: module.WorkspacePanel })),
);
const LazyArtifactPanel = lazy(() =>
  import("./ArtifactPanel.tsx").then((module) => ({ default: module.ArtifactPanel })),
);
const LazyBrowserPanel = lazy(() =>
  import("./BrowserPanel.tsx").then((module) => ({ default: module.BrowserPanel })),
);
const LazyTerminalPanel = lazy(() =>
  import("./TerminalPanel.tsx").then((module) => ({ default: module.TerminalPanel })),
);
const LazyRemoteDesktopPanel = lazy(() =>
  import("./RemoteDesktopPanel.tsx").then((module) => ({ default: module.RemoteDesktopPanel })),
);

function stringPayload(payload: SidePanelPayload | null, ...keys: string[]): string | undefined {
  if (!payload) return undefined;
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function PanelTabBody({
  tab,
  botId,
  onPickKind,
}: {
  tab: SidePanelTab;
  botId: string | null;
  onPickKind: (kind: SidePanelKind) => void;
}) {
  if (tab.kind === "new") {
    return <NewTabPicker onPick={onPickKind} />;
  }
  if (!botId) {
    return (
      <ErrorState
        title="未选择 Bot"
        message="请先选择 Bot，再使用工作区、终端或远程桌面等面板。"
        className="m-auto"
      />
    );
  }
  if (tab.kind === "workspace") {
    return (
      <LazyWorkspacePanel
        botId={botId}
        initialPath={stringPayload(tab.payload ?? null, "path", "initialPath")}
      />
    );
  }
  if (tab.kind === "artifact") {
    return (
      <LazyArtifactPanel
        botId={botId}
        files={tab.payload?.files}
        path={stringPayload(tab.payload ?? null, "path", "initialPath")}
      />
    );
  }
  if (tab.kind === "browser") {
    return (
      <LazyBrowserPanel
        botId={botId}
        initialUrl={stringPayload(tab.payload ?? null, "url", "initialUrl")}
      />
    );
  }
  if (tab.kind === "terminal") {
    return <LazyTerminalPanel botId={botId} />;
  }
  return <LazyRemoteDesktopPanel botId={botId} />;
}

function SidebarSurface({
  botId,
  tabs,
  activeTabId,
  maximized,
  isMobile,
  asideRef,
  onActivate,
  onCloseTab,
  onAddTab,
  onPickKind,
  onClosePanel,
  onToggleMaximized,
}: {
  botId: string | null;
  tabs: SidePanelTab[];
  activeTabId: string | null;
  maximized: boolean;
  isMobile: boolean;
  asideRef: RefObject<HTMLElement | null>;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  onAddTab: () => void;
  onPickKind: (tabId: string, kind: SidePanelKind) => void;
  onClosePanel: () => void;
  onToggleMaximized: () => void;
}) {
  return (
    <aside
      ref={asideRef}
      tabIndex={-1}
      data-testid="right-sidebar"
      data-maximized={maximized ? "true" : "false"}
      aria-label="右侧边栏"
      className="flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden bg-[var(--surface-1)] text-[var(--text-1)] outline-none"
    >
      <PanelTabBar
        tabs={tabs}
        activeTabId={activeTabId}
        maximized={maximized}
        showMaximize={!isMobile}
        onActivate={onActivate}
        onCloseTab={onCloseTab}
        onAddTab={onAddTab}
        onClosePanel={onClosePanel}
        onToggleMaximized={onToggleMaximized}
        windowControls={!isMobile && maximized ? <WindowControls /> : undefined}
      />
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              data-testid={`side-panel-${tab.kind}`}
              role="region"
              aria-label={tab.title}
              aria-hidden={!active}
              className={
                active
                  ? "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                  : "hidden"
              }
            >
              <Suspense fallback={<LoadingState label="正在加载面板…" className="h-full" />}>
                <PanelTabBody
                  tab={tab}
                  botId={botId}
                  onPickKind={(kind) => onPickKind(tab.id, kind)}
                />
              </Suspense>
            </div>
          );
        })}
        {tabs.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="text-center">
              <div className="text-[13px] font-semibold text-[var(--text-1)]">还没有打开面板</div>
              <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
                点击右上角的 + 新建文件、终端、浏览器、产物或远程桌面标签。
              </p>
            </div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

/**
 * 右侧多标签侧边栏宿主：
 * - 桌面端与主内容并排（旧版工作区效果），可拖拽调宽、最大化/还原、Esc 收起并归还焦点；
 * - 标签统一管理文件/终端/浏览器/产物/远程桌面，非激活标签保持挂载，切换不丢失连接状态；
 * - 移动端降级为底部 Sheet（Modal），内部复用同一标签栏与内容。
 */
export function SidePanelHost({
  botId,
  children,
  className,
}: {
  botId?: string | null;
  children?: ReactNode;
  className?: string;
}) {
  const context = useOptionalSidePanel();
  if (!context) {
    throw new Error("SidePanelHost 必须在 SidePanelProvider 内使用");
  }
  const {
    tabs,
    activeTabId,
    activeTab,
    isOpen,
    maximized,
    close,
    addTab,
    activateTab,
    closeTab,
    setTabKind,
    toggleMaximized,
  } = context;
  const effectiveBotId = botId ?? context.botId;
  const isMobile = useIsMobile();
  const hasLayout = children !== undefined;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const closeRef = useRef(close);
  closeRef.current = close;

  const [width, setWidth] = useState(() => readPanelWidth(effectiveBotId, "workspace"));

  const clampWidth = useCallback((value: number, available?: number) => {
    const total =
      available && available > 0
        ? available
        : containerRef.current?.clientWidth ||
          (typeof window !== "undefined" ? window.innerWidth : 1280);
    const max = Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(SIDE_PANEL_MAX_WIDTH, total - 320));
    return Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(value, max));
  }, []);

  // 挂载/切换 Bot 后用真实主区宽度重新计算默认比例与旧版比例键，避免字号缩放或侧栏折叠时偏差。
  useEffect(() => {
    const total = containerRef.current?.clientWidth;
    setWidth(clampWidth(readPanelWidth(effectiveBotId, "workspace", total), total));
  }, [effectiveBotId, clampWidth]);

  useEffect(() => {
    const onResize = (): void =>
      setWidth((current) => clampWidth(current, containerRef.current?.clientWidth));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampWidth]);

  // 打开时记录触发焦点并聚焦侧栏；关闭时归还焦点。
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const focused = document.activeElement;
      previousFocusRef.current = focused instanceof HTMLElement ? focused : null;
      if (isMobile) return undefined;
      const timer = window.setTimeout(() => {
        asideRef.current?.focus({ preventScroll: true });
      }, 30);
      return () => window.clearTimeout(timer);
    }
    if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    }
    return undefined;
  }, [isOpen, isMobile]);

  // 卸载时尽量归还焦点（例如路由切换导致面板宿主卸载）。
  useEffect(
    () => () => {
      const previous = previousFocusRef.current;
      if (wasOpenRef.current && previous && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    },
    [],
  );

  // 桌面端 Escape 收起面板
  useEffect(() => {
    if (!isOpen || isMobile) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isMobile]);

  const persistWidth = useCallback(
    (value: number) => {
      const next = clampWidth(value);
      setWidth(next);
      writePanelWidth(effectiveBotId, "workspace", next);
      return next;
    },
    [clampWidth, effectiveBotId],
  );

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // 指针捕获不可用仍可依赖 window 监听
      }
      const startX = event.clientX;
      const startWidth = width;
      let next = startWidth;
      const onMove = (moveEvent: PointerEvent): void => {
        next = clampWidth(startWidth - (moveEvent.clientX - startX));
        setWidth(next);
      };
      const cleanup = (): void => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.userSelect = "";
      };
      const onUp = (): void => {
        cleanup();
        writePanelWidth(effectiveBotId, "workspace", next);
      };
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [clampWidth, effectiveBotId, width],
  );

  const onSeparatorKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      persistWidth(width + 24);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      persistWidth(width - 24);
    } else if (event.key === "Home") {
      event.preventDefault();
      persistWidth(SIDE_PANEL_MIN_WIDTH);
    } else if (event.key === "End") {
      event.preventDefault();
      persistWidth(SIDE_PANEL_MAX_WIDTH);
    }
  };

  const sidebarSurface = (
    <SidebarSurface
      botId={effectiveBotId}
      tabs={tabs}
      activeTabId={activeTabId}
      maximized={!isMobile && maximized}
      isMobile={isMobile}
      asideRef={asideRef}
      onActivate={activateTab}
      onCloseTab={closeTab}
      onAddTab={addTab}
      onPickKind={setTabKind}
      onClosePanel={close}
      onToggleMaximized={toggleMaximized}
    />
  );

  if (isMobile) {
    return (
      <>
        {children}
        <Modal
          open={isOpen}
          onOpenChange={(next) => {
            if (!next) close();
          }}
          title={
            activeTab
              ? activeTab.kind === "new"
                ? "右侧边栏"
                : activeTab.title
              : "右侧边栏"
          }
          description="文件、终端、浏览器、产物与远程桌面"
          size="lg"
          className="sm:max-w-[720px]"
        >
          <div className="-mx-4 -my-4 flex h-[68dvh] min-h-[240px] flex-col overflow-hidden sm:-mx-5">
            {isOpen ? sidebarSurface : null}
          </div>
        </Modal>
      </>
    );
  }

  if (hasLayout) {
    const isMaximized = isOpen && maximized;
    return (
      <div
        ref={containerRef}
        className={cn(
          "flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden",
          className,
        )}
      >
        {!isMaximized ? (
          <div
            key="main"
            className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            {children}
          </div>
        ) : null}
        {isOpen ? (
          <>
            {!isMaximized ? (
              <div
                key="separator"
                role="separator"
                aria-orientation="vertical"
                aria-label="调整侧边栏宽度"
                tabIndex={0}
                title="拖动调整宽度"
                onPointerDown={startResize}
                onKeyDown={onSeparatorKeyDown}
                className="group relative w-1.5 shrink-0 cursor-col-resize touch-none bg-[var(--hairline)] outline-none transition hover:bg-[var(--accent)] focus-visible:bg-[var(--accent)]"
              >
                <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent group-hover:bg-[var(--accent)]" />
              </div>
            ) : null}
            <div
              key="sidebar"
              className="flex h-full min-h-0 min-w-0 shrink-0 flex-col overflow-hidden"
              style={
                isMaximized
                  ? { width: "100%" }
                  : { width, maxWidth: "calc(100% - 320px)" }
              }
            >
              {sidebarSurface}
            </div>
          </>
        ) : null}
      </div>
    );
  }

  // 浮层模式（无主内容 children）：右侧固定面板。
  return (
    <div className="pointer-events-none fixed inset-0 z-40 flex justify-end">
      {isOpen ? (
        <div
          key="sidebar-overlay"
          className="pointer-events-auto flex h-full min-h-0 min-w-0 flex-col overflow-hidden border-l border-[var(--hairline)] shadow-[var(--shadow-3)]"
          style={{ width: maximized ? "100%" : width }}
        >
          {sidebarSurface}
        </div>
      ) : null}
    </div>
  );
}
