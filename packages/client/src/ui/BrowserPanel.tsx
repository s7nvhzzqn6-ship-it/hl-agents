import { normalizeBrowserUrl, type BrowserSpaceView } from "@hl/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserBridge, BrowserBounds, BrowserState } from "./desktop-bridge.ts";

const WIDTH_RATIO_KEY = "hl.browser.panel.widthRatio";
const LEGACY_WIDTH_KEY = "hl.browser.panel.width";
const DEFAULT_RATIO = 0.45;
const MIN_WIDTH = 360;
const MIN_CHAT_WIDTH = 380;

function availableWidth(reserved: number): number {
  return Math.max(MIN_WIDTH + MIN_CHAT_WIDTH, window.innerWidth - reserved);
}

function clampWidth(value: number, reserved: number): number {
  const max = Math.max(MIN_WIDTH, availableWidth(reserved) - MIN_CHAT_WIDTH);
  return Math.max(MIN_WIDTH, Math.min(value, max));
}

function clampRatio(ratio: number): number {
  return Math.max(0.15, Math.min(0.85, ratio));
}

function readRatio(reserved: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_RATIO_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) return clampRatio(parsed);
    }
    const legacy = localStorage.getItem(LEGACY_WIDTH_KEY);
    if (legacy) {
      const parsed = Number(legacy);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampRatio(parsed / Math.max(1, window.innerWidth - reserved));
      }
    }
  } catch {
    // 存储不可用时用默认比例
  }
  return DEFAULT_RATIO;
}

function widthFromRatio(ratio: number, reserved: number): number {
  return clampWidth(Math.round(availableWidth(reserved) * ratio), reserved);
}

function persistRatio(ratio: number): void {
  try {
    localStorage.setItem(WIDTH_RATIO_KEY, String(clampRatio(ratio)));
  } catch {
    // 存储不可用时只在本次会话生效
  }
}

function spaceStatusLabel(status: BrowserSpaceView["status"]): string {
  switch (status) {
    case "idle":
      return "空闲";
    case "running":
      return "运行中";
    case "waiting_human":
      return "待接管";
    case "paused":
      return "已暂停";
    case "closed":
      return "已关闭";
  }
}

function displayError(caught: unknown): string {
  const text = caught instanceof Error ? caught.message : String(caught);
  return text
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/i, "")
    .replace(/^Error:\s*/i, "");
}

const EMPTY_STATE: BrowserState = {
  url: "about:blank",
  title: "新标签页",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  open: true,
  tabs: [],
  activeTabId: "",
};

/** 桌面端右侧原生浏览器面板：React 只画工具栏，网页由主进程 WebContentsView 渲染在占位区 */
export function BrowserPanel({
  bridge,
  onClose,
  reservedWidth = 0,
  embedded = false,
}: {
  bridge: BrowserBridge;
  onClose: () => void;
  reservedWidth?: number;
  /** 嵌入工作区“浏览器”标签时使用：占满容器，不再自己管宽度和面板关闭。 */
  embedded?: boolean;
}) {
  const ratioRef = useRef(readRatio(reservedWidth));
  const [width, setWidth] = useState<number>(() => widthFromRatio(ratioRef.current, reservedWidth));
  const [state, setState] = useState<BrowserState>(EMPTY_STATE);
  const [spaces, setSpaces] = useState<BrowserSpaceView[]>([]);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [handoff, setHandoff] = useState<{ id: string; reason: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const widthRef = useRef(width);
  const reservedRef = useRef(reservedWidth);
  const lastUrlRef = useRef("");
  const cleanupResizeRef = useRef<() => void>(() => undefined);
  widthRef.current = width;
  reservedRef.current = reservedWidth;

  const syncBounds = useCallback(() => {
    const element = hostRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const bounds: BrowserBounds = {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
    void bridge.setBounds(bounds);
  }, [bridge]);

  useEffect(() => {
    let alive = true;
    void bridge.open().then(
      (value) => {
        if (alive && value) setState(value);
      },
      (caught: unknown) => {
        if (alive) setError(displayError(caught));
      },
    );
    void bridge.listSpaces().then(
      (value) => {
        if (alive) setSpaces(value);
      },
      (caught: unknown) => {
        if (alive) setError(displayError(caught));
      },
    );
    const offState = bridge.onState((value) => setState(value));
    const offSpaces = bridge.onSpaces((value) => setSpaces(value));
    const offHandoff = bridge.onHandoff((value) => setHandoff(value));
    return () => {
      alive = false;
      offState();
      offSpaces();
      offHandoff();
      cleanupResizeRef.current();
      void bridge.close();
    };
  }, [bridge]);

  useEffect(() => {
    if (!editing && state.url !== lastUrlRef.current) {
      lastUrlRef.current = state.url;
      setDraft(state.url);
    }
  }, [editing, state.url]);

  useEffect(() => {
    const onResize = (): void => {
      setWidth(widthFromRatio(ratioRef.current, reservedRef.current));
      syncBounds();
    };
    window.addEventListener("resize", onResize);
    const observer = new ResizeObserver(syncBounds);
    if (hostRef.current) observer.observe(hostRef.current);
    return () => {
      window.removeEventListener("resize", onResize);
      observer.disconnect();
    };
  }, [syncBounds]);

  useEffect(() => {
    setWidth(widthFromRatio(ratioRef.current, reservedWidth));
  }, [reservedWidth]);

  function startResize(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth = widthRef.current;
    let next = startWidth;
    const cleanup = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      cleanupResizeRef.current = () => undefined;
    };
    const onMove = (move: PointerEvent): void => {
      next = clampWidth(startWidth - (move.clientX - startX), reservedRef.current);
      setWidth(next);
    };
    const onUp = (): void => {
      cleanup();
      const ratio = next / availableWidth(reservedRef.current);
      ratioRef.current = clampRatio(ratio);
      persistRatio(ratio);
    };
    cleanupResizeRef.current = cleanup;
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function nudgeWidth(delta: number): void {
    const next = clampWidth(widthRef.current + delta, reservedRef.current);
    widthRef.current = next;
    setWidth(next);
    const ratio = next / availableWidth(reservedRef.current);
    ratioRef.current = clampRatio(ratio);
    persistRatio(ratio);
  }

  function run<T>(task: () => Promise<T | null>): void {
    setError(null);
    void task().catch((caught: unknown) => setError(displayError(caught)));
  }

  function runState(task: () => Promise<BrowserState | null>): void {
    setError(null);
    void task().then(
      (value) => {
        if (value) setState(value);
      },
      (caught: unknown) => setError(displayError(caught)),
    );
  }

  function commitUrl(): void {
    const value = draft.trim();
    setEditing(false);
    if (!value || value === state.url) return;
    const normalized = normalizeBrowserUrl(value);
    if (!normalized) {
      setError("请输入有效的 http/https 地址或域名");
      return;
    }
    runState(() => bridge.navigate(normalized));
  }

  const activeSpace =
    spaces.find((space) => space.id === state.spaceId) ??
    spaces.find((space) => space.id === "s-default") ??
    spaces[0];

  return (
    <div
      className={
        embedded
          ? "flex h-full w-full min-w-0"
          : "mobile-fullscreen flex h-full shrink-0 items-stretch"
      }
      style={embedded ? undefined : { width }}
    >
      {!embedded ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整浏览器面板宽度"
          aria-valuenow={width}
          aria-valuemin={MIN_WIDTH}
          tabIndex={0}
          onPointerDown={startResize}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              nudgeWidth(24);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              nudgeWidth(-24);
            }
          }}
          className="w-1 shrink-0 cursor-col-resize bg-black/[0.06] transition hover:bg-black/[0.16]"
        />
      ) : null}
      <section className="flex min-w-0 flex-1 flex-col border-l border-black/[0.08] bg-white text-zinc-900 dark:border-white/[0.08] dark:bg-zinc-900 dark:text-zinc-100">
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-black/[0.06] bg-black/[0.015] px-2 dark:border-white/[0.06] dark:bg-white/[0.02]">
          <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
            Space
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {spaces.length === 0 ? (
              <span className="text-[11px] text-zinc-400">暂无任务空间</span>
            ) : (
              spaces.map((space) => {
                const active = space.id === activeSpace?.id;
                return (
                  <div
                    key={space.id}
                    className={`flex h-6 max-w-[160px] shrink-0 items-center gap-1 rounded px-1.5 text-[11px] ${
                      active
                        ? "bg-black/[0.09] text-zinc-900 dark:bg-white/[0.12] dark:text-zinc-50"
                        : "text-zinc-500 hover:bg-black/[0.04] dark:text-zinc-400 dark:hover:bg-white/[0.06]"
                    }`}
                  >
                    <button
                      type="button"
                      title={`${space.id} · ${spaceStatusLabel(space.status)}`}
                      onClick={() => runState(() => bridge.selectSpace(space.id))}
                      className="min-w-0 truncate"
                    >
                      {space.name || space.id}
                      <span className="ml-1 text-[10px] text-zinc-400">
                        {spaceStatusLabel(space.status)}
                      </span>
                    </button>
                    {space.id === "s-default" ? null : (
                      <button
                        type="button"
                        aria-label={`关闭 Space ${space.name || space.id}`}
                        onClick={() => run(() => bridge.closeSpace(space.id))}
                        className="text-[12px] opacity-60 hover:opacity-100"
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
          {activeSpace ? (
            <>
              <button
                type="button"
                title="我来操作这个 Space"
                onClick={() => run(() => bridge.takeoverSpace(activeSpace.id))}
                className="shrink-0 rounded px-2 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
              >
                我来操作
              </button>
              <button
                type="button"
                title={activeSpace.status === "paused" || activeSpace.status === "waiting_human" ? "继续" : "暂停"}
                onClick={() =>
                  run(() =>
                    activeSpace.status === "paused" || activeSpace.status === "waiting_human"
                      ? bridge.resumeSpace(activeSpace.id)
                      : bridge.pauseSpace(activeSpace.id),
                  )
                }
                className="shrink-0 rounded px-2 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
              >
                {activeSpace.status === "paused" || activeSpace.status === "waiting_human" ? "继续" : "暂停"}
              </button>
            </>
          ) : null}
        </div>
        <header className="flex h-9 shrink-0 items-center gap-1 border-b border-black/[0.06] px-1 dark:border-white/[0.06]">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {state.tabs.map((tab) => (
              <div
                key={tab.id}
                className={`flex h-7 max-w-[190px] min-w-0 shrink-0 items-center gap-1 rounded px-1.5 ${
                  tab.active
                    ? "bg-black/[0.08] text-zinc-900 dark:bg-white/[0.12] dark:text-zinc-50"
                    : "text-zinc-500 hover:bg-black/[0.04] dark:text-zinc-400 dark:hover:bg-white/[0.06]"
                }`}
              >
                <button
                  type="button"
                  title={tab.url}
                  aria-label={`切换到标签 ${tab.title || "新标签页"}`}
                  onClick={() => runState(() => bridge.selectTab(tab.id))}
                  className="min-w-0 flex-1 truncate text-left text-[11px]"
                >
                  {tab.title || "新标签页"}
                </button>
                <button
                  type="button"
                  aria-label={`关闭标签 ${tab.title || "新标签页"}`}
                  onClick={() => runState(() => bridge.closeTab(tab.id))}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[12px] opacity-60 hover:bg-black/[0.08] hover:opacity-100 dark:hover:bg-white/[0.12]"
                >
                  ×
                </button>
              </div>
            ))}
            <button
              type="button"
              aria-label="新建标签页"
              title="新建标签页"
              onClick={() => runState(() => bridge.newTab())}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[15px] text-zinc-500 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
            >
              +
            </button>
          </div>
          <button
            type="button"
            aria-label="在系统浏览器打开当前页面"
            title="在系统浏览器打开"
            disabled={!state.url || state.url === "about:blank"}
            onClick={() => run(() => bridge.openExternal(state.url))}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[12px] text-zinc-500 disabled:opacity-30 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            ↗
          </button>
          {!embedded ? (
            <button
              type="button"
              aria-label="关闭浏览器面板"
              onClick={onClose}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[14px] text-zinc-500 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
            >
              ×
            </button>
          ) : null}
        </header>

        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-black/[0.06] px-2 dark:border-white/[0.06]">
          <button
            type="button"
            aria-label="后退"
            disabled={!state.canGoBack}
            onClick={() => runState(() => bridge.back())}
            className="h-6 w-6 rounded text-[15px] text-zinc-600 disabled:opacity-30 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            ←
          </button>
          <button
            type="button"
            aria-label="前进"
            disabled={!state.canGoForward}
            onClick={() => runState(() => bridge.forward())}
            className="h-6 w-6 rounded text-[15px] text-zinc-600 disabled:opacity-30 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            →
          </button>
          <button
            type="button"
            aria-label="刷新"
            onClick={() => runState(() => bridge.reload())}
            className="h-6 w-6 rounded text-[13px] text-zinc-600 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            ⟳
          </button>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitUrl();
            }}
            aria-label="地址栏"
            placeholder="输入网址并回车"
            className="ml-1 h-7 min-w-0 flex-1 rounded-md border border-black/[0.08] bg-black/[0.03] px-2 text-[12px] outline-none focus:border-black/20 dark:border-white/[0.08] dark:bg-white/[0.05]"
          />
          {state.loading ? (
            <span aria-live="polite" className="ml-1 shrink-0 text-[10px] text-zinc-400">
              加载中…
            </span>
          ) : null}
        </div>

        {error || state.error ? (
          <div className="shrink-0 border-b border-red-200 bg-red-50 px-3 py-1 text-[11px] text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error || state.error}
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col">
          <div ref={hostRef} className="min-h-0 w-full flex-1" aria-label="浏览器页面区域" />
          {handoff ? (
            <div
              role="alert"
              aria-live="assertive"
              className="shrink-0 border-t border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950"
            >
              <div className="text-[12px] font-medium text-amber-900 dark:text-amber-200">
                需要你操作浏览器
              </div>
              <div className="mt-1 text-[11px] text-amber-800 dark:text-amber-300">{handoff.reason}</div>
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const id = handoff.id;
                    void bridge.resolveHandoff(id).then(
                      (resolved) => {
                        if (resolved) setHandoff(null);
                        else setError("交接已结束，请等待新的提示");
                      },
                      (caught: unknown) =>
                        setError(displayError(caught)),
                    );
                  }}
                  className="rounded-md bg-amber-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                >
                  完成后继续
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const id = handoff.id;
                    void bridge.cancelHandoff(id).then(
                      () => setHandoff(null),
                      (caught: unknown) =>
                        setError(displayError(caught)),
                    );
                  }}
                  className="rounded-md border border-amber-300 px-3 py-1 text-[11px] text-amber-800 dark:border-amber-700 dark:text-amber-200"
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
