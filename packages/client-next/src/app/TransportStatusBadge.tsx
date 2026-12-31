import { useEffect, useState } from "react";
import {
  getClientTransportSnapshot,
  subscribeClientTransport,
  type TransportManagerSnapshot,
} from "../core/index.ts";

type Mode =
  | "local"
  | "direct"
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

const MODE_META: Record<Mode, { label: string; short: string; dot: string; title: string }> = {
  local: {
    label: "本机直连",
    short: "本机直连",
    dot: "bg-emerald-500",
    title: "当前直接访问本机内嵌 Host，不经过 Gateway",
  },
  direct: {
    label: "直连",
    short: "直连",
    dot: "bg-emerald-500",
    title: "当前直接连接电脑，未经过 P2P/中继传输层",
  },
  p2p: {
    label: "P2P 直连",
    short: "P2P 直连",
    dot: "bg-emerald-500",
    title: "当前通过 P2P 直连访问电脑，业务数据不经过 Gateway 中转",
  },
  relay: {
    label: "中继连接",
    short: "中继",
    dot: "bg-amber-500",
    title: "当前通过 Gateway 中继访问电脑（P2P 不可用或已关闭）",
  },
  connecting: {
    label: "连接中…",
    short: "连接中",
    dot: "bg-sky-500 animate-pulse",
    title: "正在尝试 P2P 直连，失败会自动回退中继",
  },
  offline: {
    label: "连接断开",
    short: "已断开",
    dot: "bg-rose-500",
    title: "传输连接已断开",
  },
  idle: {
    label: "未连接",
    short: "未连接",
    dot: "bg-zinc-400",
    title: "传输尚未启动",
  },
};

/** 顶部极简连接方式指示：小圆点 + 简短文字，悬停查看当前连接详情。 */
export function TransportStatusBadge({
  className = "",
  compact = false,
}: {
  className?: string;
  /** 紧凑模式：只显示状态圆点，用于窄屏头部。 */
  compact?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<TransportManagerSnapshot | null>(() =>
    getClientTransportSnapshot(),
  );

  useEffect(() => subscribeClientTransport(setSnapshot), []);

  const mode: Mode = snapshot ? resolveMode(snapshot) : isDirectLocalOrigin() ? "local" : "direct";
  const meta = MODE_META[mode];
  const fallbackCount = snapshot?.counts.fallbacks ?? 0;
  const lastErrorCode = (snapshot?.lastError as { code?: string } | null | undefined)?.code;
  const p2pUnsupported = mode === "relay" && lastErrorCode === "p2p-unsupported";
  const title = p2pUnsupported
    ? `${meta.title}（该电脑未启用 P2P 直连，可能是无界面 Host 或开关关闭）`
    : fallbackCount > 0 && mode === "relay"
      ? `${meta.title}（已回退 ${fallbackCount} 次）`
      : meta.title;

  if (compact) {
    return (
      <span
        className={`inline-flex h-6 w-6 shrink-0 items-center justify-center ${className}`}
        title={`${meta.label} · ${title}`}
        data-testid="transport-status-badge"
        data-transport-mode={mode}
        role="img"
        aria-label={`连接方式：${meta.label}。${title}`}
      >
        <span className={`block h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`} />
      </span>
    );
  }

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap ${className}`}
      title={`${meta.label} · ${title}`}
      data-testid="transport-status-badge"
      data-transport-mode={mode}
      role="status"
      aria-label={`连接方式：${meta.label}。${title}`}
      aria-live="polite"
    >
      <span className={`block h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`} />
      <span className="text-[10px] leading-none text-[var(--text-3)]">{meta.short}</span>
    </span>
  );
}
