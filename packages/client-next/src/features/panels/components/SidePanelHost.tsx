import {
  Suspense,
  lazy,
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import {
  FileText,
  FolderTree,
  Globe,
  Monitor,
  Terminal,
  X,
} from "lucide-react";
import { ErrorState, IconButton, LoadingState, cn } from "../../../ui/kit/index.ts";
import { Modal } from "../../../ui/overlays/index.ts";
import {
  SIDE_PANEL_LABELS,
  SIDE_PANEL_MIN_WIDTH,
  readPanelWidth,
  writePanelWidth,
  type SidePanelKind,
  type SidePanelPayload,
} from "../types.ts";
import { useIsMobile } from "../hooks/use-media-query.ts";
import { useOptionalSidePanel } from "../hooks/use-side-panel.tsx";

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

function PanelIcon({ kind }: { kind: SidePanelKind }) {
  if (kind === "workspace") return <FolderTree size={14} />;
  if (kind === "artifact") return <FileText size={14} />;
  if (kind === "browser") return <Globe size={14} />;
  if (kind === "terminal") return <Terminal size={14} />;
  return <Monitor size={14} />;
}

function stringPayload(payload: SidePanelPayload | null, ...keys: string[]): string | undefined {
  if (!payload) return undefined;
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function PanelBody({
  kind,
  botId,
  payload,
}: {
  kind: SidePanelKind;
  botId: string | null;
  payload: SidePanelPayload | null;
}) {
  if (!botId) {
    return (
      <ErrorState
        title="未选择 Bot"
        message="请先选择 Bot，再使用工作区、终端或远程桌面等面板。"
        className="m-auto"
      />
    );
  }
  if (kind === "workspace") {
    return <LazyWorkspacePanel botId={botId} initialPath={stringPayload(payload, "path", "initialPath")} />;
  }
  if (kind === "artifact") {
    return (
      <LazyArtifactPanel
        botId={botId}
        files={Array.isArray(payload?.files) ? payload.files : undefined}
        path={stringPayload(payload, "path", "initialPath")}
      />
    );
  }
  if (kind === "browser") {
    return (
      <LazyBrowserPanel
        botId={botId}
        initialUrl={stringPayload(payload, "url", "initialUrl")}
      />
    );
  }
  if (kind === "terminal") {
    return <LazyTerminalPanel botId={botId} />;
  }
  return <LazyRemoteDesktopPanel botId={botId} />;
}

function PanelSurface({
  kind,
  botId,
  payload,
  onClose,
  containerRef,
  className,
}: {
  kind: SidePanelKind;
  botId: string | null;
  payload: SidePanelPayload | null;
  onClose: () => void;
  containerRef?: RefObject<HTMLDivElement | null>;
  className?: string;
}) {
  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      role="region"
      aria-label={SIDE_PANEL_LABELS[kind]}
      data-testid={`side-panel-${kind}`}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--surface-1)] text-[var(--text-1)] outline-none",
        className,
      )}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3">
        <span className="shrink-0 text-[var(--text-2)]">
          <PanelIcon kind={kind} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold">
          {SIDE_PANEL_LABELS[kind]}
        </span>
        <IconButton label="关闭面板" tooltip="关闭（Esc）" size="sm" onClick={onClose}>
          <X size={14} />
        </IconButton>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Suspense fallback={<LoadingState label="正在加载面板…" className="h-full" />}>
          <PanelBody kind={kind} botId={botId} payload={payload} />
        </Suspense>
      </div>
    </div>
  );
}

/**
 * 统一右侧面板宿主：桌面端使用 react-resizable-panels v4 的 Group/Panel/Separator
 * 分栏并可拖拽调宽；移动端自动降级为底部 Sheet（Modal）。Esc 关闭、关闭后焦点归还触发元素，
 * 面板内容按需懒加载。
 *
 * 用法一（布局模式）：把主内容作为 children 传入，宿主负责主区 + 右侧面板分栏。
 * 用法二（浮层模式）：不传 children，面板以右侧浮层形式固定在工作台右侧。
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
  const { activeKind, payload, isOpen, close } = context;
  const effectiveBotId = botId ?? context.botId;
  const isMobile = useIsMobile();
  const hasLayout = children !== undefined;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const closeRef = useRef(close);
  closeRef.current = close;

  const kind = activeKind;
  const width = kind ? readPanelWidth(effectiveBotId, kind) : SIDE_PANEL_MIN_WIDTH;

  // 打开时记录触发焦点并聚焦面板；关闭时归还焦点。
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const focused = document.activeElement;
      previousFocusRef.current = focused instanceof HTMLElement ? focused : null;
      if (!isMobile) {
        const timer = window.setTimeout(() => {
          panelRef.current?.focus({ preventScroll: true });
        }, 30);
        wasOpenRef.current = isOpen;
        return () => window.clearTimeout(timer);
      }
    } else if (!isOpen && wasOpenRef.current) {
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    }
    wasOpenRef.current = isOpen;
    return undefined;
  }, [isOpen, isMobile, activeKind]);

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

  // 桌面端 Escape 关闭面板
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

  const panelSurface =
    kind !== null ? (
      <PanelSurface
        key={`${effectiveBotId ?? "none"}:${kind}`}
        kind={kind}
        botId={effectiveBotId}
        payload={payload}
        onClose={close}
        containerRef={panelRef}
      />
    ) : null;

  if (isMobile) {
    return (
      <>
        {children}
        <Modal
          open={isOpen && kind !== null}
          onOpenChange={(next) => {
            if (!next) close();
          }}
          title={kind ? SIDE_PANEL_LABELS[kind] : "面板"}
          size="lg"
          className="sm:max-w-[720px]"
        >
          <div className="-mx-4 -my-4 flex h-[68dvh] min-h-[240px] flex-col overflow-hidden sm:-mx-5">
            {panelSurface}
          </div>
        </Modal>
      </>
    );
  }

  const saveWidth = (kindValue: SidePanelKind) => (size: { inPixels: number }) => {
    if (Number.isFinite(size.inPixels) && size.inPixels > 0) {
      writePanelWidth(effectiveBotId, kindValue, size.inPixels);
    }
  };

  if (hasLayout) {
    return (
      <Group
        orientation="horizontal"
        id="side-panel-group"
        className={cn("flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden", className)}
      >
        <Panel id="side-panel-main" minSize="25%" className="h-full min-h-0 min-w-0 overflow-hidden">
          {children}
        </Panel>
        {isOpen && kind !== null ? (
          <>
            <Separator
              id="side-panel-separator"
              aria-label="调整侧面板宽度"
              className="w-1.5 shrink-0 cursor-col-resize bg-[var(--hairline)] transition hover:bg-[var(--accent)]"
            />
            <Panel
              key={`${effectiveBotId ?? "none"}:${kind}`}
              id="side-panel-side"
              defaultSize={width}
              minSize={SIDE_PANEL_MIN_WIDTH}
              maxSize="75%"
              groupResizeBehavior="preserve-pixel-size"
              onResize={saveWidth(kind)}
              className="h-full min-h-0 min-w-0 overflow-hidden"
            >
              {panelSurface}
            </Panel>
          </>
        ) : null}
      </Group>
    );
  }

  return (
    <div className="pointer-events-none fixed inset-0 z-40">
      <Group orientation="horizontal" id="side-panel-overlay-group" className="pointer-events-none h-full w-full">
        <Panel id="side-panel-spacer" className="pointer-events-none min-w-0" />
        {isOpen && kind !== null ? (
          <>
            <Separator
              id="side-panel-overlay-separator"
              aria-label="调整侧面板宽度"
              className="pointer-events-auto w-1.5 shrink-0 cursor-col-resize bg-[var(--hairline)] transition hover:bg-[var(--accent)]"
            />
            <Panel
              key={`${effectiveBotId ?? "none"}:${kind}`}
              id="side-panel-overlay-side"
              defaultSize={width}
              minSize={SIDE_PANEL_MIN_WIDTH}
              maxSize="85%"
              groupResizeBehavior="preserve-pixel-size"
              onResize={saveWidth(kind)}
              className="pointer-events-auto min-h-0 min-w-0"
            >
              <aside
                aria-label={SIDE_PANEL_LABELS[kind]}
                className="pointer-events-auto flex h-full min-h-0 flex-col overflow-hidden border-l border-[var(--hairline)] bg-[var(--surface-1)] shadow-[var(--shadow-3)]"
              >
                {panelSurface}
              </aside>
            </Panel>
          </>
        ) : null}
      </Group>
    </div>
  );
}
