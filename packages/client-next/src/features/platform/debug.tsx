import { useEffect, useState } from "react";
import { api } from "../../core/index.ts";
import { Button } from "../../ui/kit/index.ts";

export interface DebugEntry {
  at: number;
  kind: string;
  message: string;
  detail?: string;
}

const MAX_ENTRIES = 120;
const REPORT_MIN_INTERVAL_MS = 3000;
const entries: DebugEntry[] = [];
const listeners = new Set<() => void>();
let installed = false;
let lastReportAt = 0;
const recentReports = new Map<string, number>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // 忽略调试面板监听器错误
    }
  }
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function isDebugMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const flag = params.get("debug");
    if (flag === "1") {
      localStorage.setItem("hl.debug", "1");
      return true;
    }
    if (flag === "0") {
      localStorage.removeItem("hl.debug");
      return false;
    }
    return localStorage.getItem("hl.debug") === "1";
  } catch {
    return false;
  }
}

export function getDebugEntries(): readonly DebugEntry[] {
  return entries;
}

export function clearDebugEntries(): void {
  entries.length = 0;
  notifyListeners();
}

export function subscribeDebug(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function shouldReport(message: string): boolean {
  const now = Date.now();
  if (now - lastReportAt < REPORT_MIN_INTERVAL_MS) return false;
  const last = recentReports.get(message);
  if (last !== undefined && now - last < 60_000) return false;
  lastReportAt = now;
  recentReports.set(message, now);
  if (recentReports.size > 80) {
    const oldest = recentReports.keys().next().value;
    if (oldest !== undefined) recentReports.delete(oldest);
  }
  return true;
}

export function recordDebug(kind: string, message: string, detail?: string, report = false): void {
  const entry: DebugEntry = {
    at: Date.now(),
    kind,
    message: message.slice(0, 600),
    ...(detail ? { detail: detail.slice(0, 2000) } : {}),
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  notifyListeners();
  if (!report || !shouldReport(kind + ":" + entry.message)) return;
  void api
    .clientLog({
      source: kind,
      message: entry.message,
      ...(detail ? { stack: detail.slice(0, 2000) } : {}),
      page: typeof window === "undefined" ? "" : window.location.pathname,
    })
    .catch(() => undefined);
}

/**
 * iOS 上无法在 Windows 用 Safari Web Inspector 调试主屏 PWA：
 * 打开 `?debug=1` 后把 JS 错误收进页面调试浮层，并上报到 Host 运行日志。
 */
export function installDebugCapture(): boolean {
  if (typeof window === "undefined") return false;
  const enabled = isDebugMode();
  if (!enabled || installed) return enabled;
  installed = true;
  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      recordDebug("console.error", args.map(safeStringify).join(" "), undefined, true);
    } catch {
      // 忽略调试记录自身错误
    }
    originalError(...args);
  };
  window.addEventListener("error", (event) => {
    const message = event.error instanceof Error ? event.error.message : event.message || "script error";
    const detail =
      event.error instanceof Error
        ? event.error.stack
        : event.filename
          ? `${event.filename}:${event.lineno}:${event.colno}`
          : undefined;
    recordDebug("window.error", message, detail, true);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    recordDebug(
      "unhandledrejection",
      reason instanceof Error ? reason.message : safeStringify(reason),
      reason instanceof Error ? reason.stack : undefined,
      true,
    );
  });
  recordDebug("debug", "调试模式已开启（?debug=1），错误会同步到 Host 运行日志");
  return true;
}

/** 调试浮层：`?debug=1` 时显示右下角调试按钮与日志面板。 */
export function DebugOverlay(): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const enabled = isDebugMode();
  useEffect(() => {
    if (!enabled) return;
    return subscribeDebug(() => setTick((value) => value + 1));
  }, [enabled]);
  if (!enabled) return null;
  void tick;

  const readable = [...entries].reverse();
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="fixed right-[max(8px,env(safe-area-inset-right))] top-[max(8px,env(safe-area-inset-top))] z-[210] rounded-full border border-[var(--hairline)] bg-[var(--elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-1)] shadow-[var(--shadow-2)]"
        aria-label="打开调试面板"
      >
        {open ? "收起" : `调试${readable.length > 0 ? ` ${readable.length}` : ""}`}
      </button>
      {open ? (
        <div className="fixed inset-x-2 bottom-[max(8px,env(safe-area-inset-bottom))] z-[211] flex max-h-[58dvh] flex-col gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--elevated)] p-3 text-[11px] text-[var(--text-1)] shadow-[var(--shadow-3)]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">调试面板</span>
            <Button variant="secondary" size="xs" onClick={() => window.location.reload()}>
              重新加载
            </Button>
            <Button variant="secondary" size="xs" onClick={() => clearDebugEntries()}>
              清空
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                try {
                  localStorage.removeItem("hl.debug");
                } catch {
                  // 忽略隐私模式写入失败
                }
                setOpen(false);
                setTick((value) => value + 1);
              }}
            >
              关闭调试
            </Button>
            <span className="ml-auto text-[var(--text-3)]">
              {typeof window !== "undefined" ? `${window.innerWidth}×${window.innerHeight}` : ""}
            </span>
          </div>
          <div className="thin-scroll min-h-0 flex-1 space-y-1.5 overflow-y-auto font-mono">
            {readable.length === 0 ? (
              <div className="text-[var(--text-3)]">暂无记录。触发一次报错或操作后会显示在这里。</div>
            ) : (
              readable.map((entry, index) => (
                <div
                  key={`${entry.at}-${index}`}
                  className="rounded-md bg-[var(--surface-2)] px-2 py-1.5"
                >
                  <div className="flex items-center gap-1.5 text-[var(--text-3)]">
                    <span>{new Date(entry.at).toLocaleTimeString()}</span>
                    <span className="text-[var(--warning)]">{entry.kind}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-[var(--text-1)]">
                    {entry.message}
                  </div>
                  {entry.detail ? (
                    <div className="mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-[var(--text-3)]">
                      {entry.detail}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
