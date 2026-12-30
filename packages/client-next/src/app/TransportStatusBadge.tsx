import { useEffect, useState } from "react";
import { Link2, ShieldAlert } from "lucide-react";
import {
  getClientTransportSnapshot,
  subscribeClientTransport,
  type TransportManagerSnapshot,
} from "../core/index.ts";

type Mode =
  | "local"
  | "p2p"
  | "relay"
  | "connecting"
  | "offline"
  | "idle";

function isDirectLocalOrigin(): boolean {
  try {
    const hostname = window.location.hostname.trim().toLowerCase();
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]" ||
      hostname === "0.0.0.0"
    );
  } catch {
    return false;
  }
}

function resolveMode(snapshot: TransportManagerSnapshot): Mode {
  if (snapshot.state === "connected") {
    return snapshot.activeKind === "p2p" ? "p2p" : "relay";
  }
  if (
    snapshot.state === "connecting" ||
    snapshot.state === "reconnecting" ||
    snapshot.state === "idle"
  ) {
    return "connecting";
  }
  return snapshot.state === "failed" || snapshot.state === "closed" ? "offline" : "idle";
}

const MODE_META: Record<
  Mode,
  { label: string; dot: string; text: string; title: string }
> = {
  local: {
    label: "本机直连",
    dot: "bg-emerald-500",
    text: "text-[var(--text-2)]",
    title: "当前直接访问本机内嵌 Host，不经过 Gateway",
  },
  p2p: {
    label: "P2P 直连",
    dot: "bg-emerald-500",
    text: "text-emerald-600 dark:text-emerald-400",
    title: "当前通过 P2P 直连访问电脑，业务数据不经过 Gateway 中转",
  },
  relay: {
    label: "中继连接",
    dot: "bg-amber-500",
    text: "text-amber-600 dark:text-amber-400",
    title: "当前通过 Gateway 中继访问电脑（P2P 不可用或已关闭）",
  },
  connecting: {
    label: "连接中…",
    dot: "bg-sky-500 animate-pulse",
    text: "text-[var(--text-2)]",
    title: "正在尝试 P2P 直连，失败会自动回退中继",
  },
  offline: {
    label: "连接断开",
    dot: "bg-rose-500",
    text: "text-rose-600 dark:text-rose-400",
    title: "传输连接已断开",
  },
  idle: {
    label: "未连接",
    dot: "bg-zinc-400",
    text: "text-[var(--text-3)]",
    title: "传输尚未启动",
  },
};

/** 侧栏底部连接方式指示：手机/浏览器可一眼确认当前是 P2P 直连还是中继。 */
export function TransportStatusBadge() {
  const [snapshot, setSnapshot] = useState<TransportManagerSnapshot | null>(() =>
    getClientTransportSnapshot(),
  );

  useEffect(() => subscribeClientTransport(setSnapshot), []);

  if (!snapshot && !isDirectLocalOrigin()) return null;

  const mode: Mode = snapshot ? resolveMode(snapshot) : "local";
  const meta = MODE_META[mode];
  const fallbackCount = snapshot?.counts.fallbacks ?? 0;
  const lastErrorCode = (snapshot?.lastError as { code?: string } | null | undefined)?.code;
  const p2pUnsupported = mode === "relay" && lastErrorCode === "p2p-unsupported";
  const title = p2pUnsupported
    ? `${meta.title}（该电脑未启用 P2P 直连，可能是无界面 Host 或开关关闭）`
    : fallbackCount > 0 && mode === "relay"
      ? `${meta.title}（已回退 ${fallbackCount} 次）`
      : meta.title;

  return (
    <div
      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_70%,transparent)] px-2.5 py-1.5"
      title={title}
      data-testid="transport-status-badge"
      data-transport-mode={mode}
      role="status"
      aria-live="polite"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {mode === "p2p" ? (
          <Link2 size={12} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : mode === "offline" ? (
          <ShieldAlert size={12} className="shrink-0 text-rose-500" />
        ) : mode === "local" ? (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`} />
        ) : (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`} />
        )}
        <span className={`truncate text-[11px] font-medium ${meta.text}`}>{meta.label}</span>
      </span>
      {mode === "p2p" ? (
        <span className="shrink-0 text-[10px] text-[var(--text-3)]">省流量</span>
      ) : mode === "relay" && p2pUnsupported ? (
        <span className="shrink-0 text-[10px] text-[var(--text-3)]">该电脑不支持 P2P</span>
      ) : mode === "relay" && fallbackCount > 0 ? (
        <span className="shrink-0 text-[10px] text-[var(--text-3)]">已回退 {fallbackCount} 次</span>
      ) : null}
    </div>
  );
}
