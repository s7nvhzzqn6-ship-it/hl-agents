import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserBridge, BrowserBounds, BrowserState } from "./desktop-bridge.ts";

const WIDTH_KEY = "hl.browser.panel.width";
const MIN_WIDTH = 360;
const MIN_CHAT_WIDTH = 380;

function clampWidth(value: number, reserved: number): number {
  const max = Math.max(MIN_WIDTH, window.innerWidth - reserved - MIN_CHAT_WIDTH);
  return Math.max(MIN_WIDTH, Math.min(value, max));
}

function readWidth(reserved: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) ? clampWidth(parsed, reserved) : clampWidth(560, reserved);
  } catch {
    return clampWidth(560, reserved);
  }
}

const EMPTY_STATE: BrowserState = {
  url: "",
  title: "新标签页",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  open: true,
};

/** 桌面端右侧原生浏览器面板：React 只画工具栏，网页由主进程 WebContentsView 渲染在占位区 */
export function BrowserPanel({
  bridge,
  onClose,
  reservedWidth = 0,
}: {
  bridge: BrowserBridge;
  onClose: () => void;
  reservedWidth?: number;
}) {
  const [width, setWidth] = useState<number>(() => readWidth(reservedWidth));
  const [state, setState] = useState<BrowserState>(EMPTY_STATE);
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
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      },
    );
    const offState = bridge.onState((value) => setState(value));
    const offHandoff = bridge.onHandoff((value) => setHandoff(value));
    return () => {
      alive = false;
      offState();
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
      setWidth((current) => clampWidth(current, reservedRef.current));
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
    setWidth((current) => clampWidth(current, reservedWidth));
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
      try {
        localStorage.setItem(WIDTH_KEY, String(next));
      } catch {
        // 忽略存储失败
      }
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
    try {
      localStorage.setItem(WIDTH_KEY, String(next));
    } catch {
      // 忽略存储失败
    }
  }

  function run<T>(task: () => Promise<T | null>): void {
    setError(null);
    void task().catch((caught: unknown) =>
      setError(caught instanceof Error ? caught.message : String(caught)),
    );
  }

  function commitUrl(): void {
    const value = draft.trim();
    setEditing(false);
    if (!value || value === state.url) return;
    const normalized = /^https?:\/\//i.test(value)
      ? value
      : /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(value)
        ? `http://${value}`
        : `https://${value}`;
    run(() => bridge.navigate(normalized));
  }

  return (
    <div className="flex h-full shrink-0 items-stretch" style={{ width }}>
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
      <section className="flex min-w-0 flex-1 flex-col border-l border-black/[0.08] bg-white text-zinc-900 dark:border-white/[0.08] dark:bg-zinc-900 dark:text-zinc-100">
        <header className="flex h-10 shrink-0 items-center gap-1 border-b border-black/[0.06] px-2 dark:border-white/[0.06]">
          <div className="flex min-w-0 flex-1 items-center gap-1 rounded-t-md bg-black/[0.04] px-2 py-1 dark:bg-white/[0.06]">
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
            <span className="truncate text-[11px]" title={state.title}>
              {state.title || "新标签页"}
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭浏览器面板"
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded text-[14px] text-zinc-500 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            ×
          </button>
        </header>

        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-black/[0.06] px-2 dark:border-white/[0.06]">
          <button
            type="button"
            aria-label="后退"
            disabled={!state.canGoBack}
            onClick={() => run(() => bridge.back())}
            className="h-6 w-6 rounded text-[15px] text-zinc-600 disabled:opacity-30 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            ←
          </button>
          <button
            type="button"
            aria-label="前进"
            disabled={!state.canGoForward}
            onClick={() => run(() => bridge.forward())}
            className="h-6 w-6 rounded text-[15px] text-zinc-600 disabled:opacity-30 hover:bg-black/[0.06] dark:text-zinc-300 dark:hover:bg-white/[0.08]"
          >
            →
          </button>
          <button
            type="button"
            aria-label="刷新"
            onClick={() => run(() => bridge.reload())}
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

        {error ? (
          <div className="shrink-0 border-b border-red-200 bg-red-50 px-3 py-1 text-[11px] text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1">
          <div ref={hostRef} className="h-full w-full" aria-label="浏览器页面区域" />
          {handoff ? (
            <div
              role="alert"
              aria-live="assertive"
              className="absolute bottom-3 left-3 right-3 rounded-xl border border-amber-300 bg-amber-50 p-3 shadow-lg dark:border-amber-800 dark:bg-amber-950"
            >
              <div className="text-[12px] font-medium text-amber-900 dark:text-amber-200">
                需要你操作浏览器
              </div>
              <div className="mt-1 text-[11px] text-amber-800 dark:text-amber-300">{handoff.reason}</div>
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
                      setError(caught instanceof Error ? caught.message : String(caught)),
                  );
                }}
                className="mt-2 rounded-md bg-amber-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
              >
                完成后继续
              </button>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
