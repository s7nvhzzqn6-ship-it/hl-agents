import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import type {
  ComputerFrameMeta,
  ComputerInputEvent,
  ComputerLiveCapability,
  ComputerLiveClientMessage,
  ComputerLiveServerMessage,
} from "@hl/contracts";
import { api, openHostWebSocket } from "../../../core/index.ts";
import { errorMessage } from "../types.ts";
import { decodeLiveBinary } from "./computer-input.ts";

export const QUALITY_PRESETS = [
  { id: "smooth", label: "流畅", scale: 0.5, fps: 24, quality: 62 },
  { id: "balanced", label: "均衡", scale: 0.75, fps: 30, quality: 72 },
  { id: "hd", label: "高清", scale: 1, fps: 30, quality: 82 },
] as const;

export type QualityId = (typeof QUALITY_PRESETS)[number]["id"];
export type ConnectionState = "idle" | "connecting" | "streaming" | "reconnecting" | "error";

const MODE_LABEL: Record<string, string> = {
  disabled: "禁用",
  readonly: "只读",
  manual: "手动批准",
  auto: "自动",
};

export function modeLabel(mode: string): string {
  return MODE_LABEL[mode] ?? mode;
}

function readToken(name: string): string {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return "";
  try {
    return window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    return "";
  }
}

function drawRemoteCursor(ctx: CanvasRenderingContext2D, meta: ComputerFrameMeta): void {
  const cursor = meta.cursor;
  if (!cursor || !meta.width || !meta.height) return;
  const x = (cursor[0] - meta.virtualOffset[0]) * meta.scale;
  const y = (cursor[1] - meta.virtualOffset[1]) * meta.scale;
  if (x < 0 || y < 0 || x > meta.width || y > meta.height) return;
  const size = Math.max(12, meta.width / 90);
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, size * 1.35);
  ctx.lineTo(size * 0.34, size * 1.02);
  ctx.lineTo(size * 0.6, size * 1.55);
  ctx.lineTo(size * 0.82, size * 1.45);
  ctx.lineTo(size * 0.56, size * 0.92);
  ctx.lineTo(size * 0.98, size * 0.92);
  ctx.closePath();
  ctx.fillStyle = readToken("--text-1") || "white";
  ctx.strokeStyle = readToken("--surface-1") || "black";
  ctx.lineWidth = Math.max(1, size * 0.1);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

export interface RemoteDesktopController {
  capability: ComputerLiveCapability | null;
  checking: boolean;
  checkError: string | null;
  connState: ConnectionState;
  hasFrame: boolean;
  streamError: string | null;
  dismissError: () => void;
  stats: { width: number; height: number; fps: number };
  qualityId: QualityId;
  setQualityId: (id: QualityId) => void;
  preset: (typeof QUALITY_PRESETS)[number];
  snapshotMode: boolean;
  takeover: boolean;
  takeoverBusy: boolean;
  expiresAt: number | null;
  toggleTakeover: () => Promise<void>;
  retry: () => void;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  metaRef: MutableRefObject<ComputerFrameMeta | null>;
  sendInput: (event: ComputerInputEvent) => Promise<void>;
  queueMove: (x: number, y: number) => void;
}

export function useRemoteDesktop(botId: string): RemoteDesktopController {
  const [capability, setCapability] = useState<ComputerLiveCapability | null>(null);
  const [checking, setChecking] = useState(true);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [connectionNonce, setConnectionNonce] = useState(0);
  const [connState, setConnState] = useState<ConnectionState>("idle");
  const [hasFrame, setHasFrame] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [stats, setStats] = useState({ width: 0, height: 0, fps: 0 });
  const [qualityId, setQualityId] = useState<QualityId>("balanced");
  const [snapshotMode, setSnapshotMode] = useState(false);
  const [takeover, setTakeover] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const metaRef = useRef<ComputerFrameMeta | null>(null);
  const capabilityRef = useRef<ComputerLiveCapability | null>(null);
  const takeoverRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const mountedRef = useRef(true);
  const movingRef = useRef(false);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const frameStatsRef = useRef({ count: 0, lastCount: 0, lastAt: 0 });

  const preset = useMemo(
    () => QUALITY_PRESETS.find((item) => item.id === qualityId) ?? QUALITY_PRESETS[1],
    [qualityId],
  );
  const presetRef = useRef(preset);
  presetRef.current = preset;

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const applyTakeover = useCallback((active: boolean, expires: number | null) => {
    takeoverRef.current = active;
    setTakeover(active);
    setExpiresAt(expires);
    if (!active) pendingMoveRef.current = null;
  }, []);

  const paintFrame = useCallback((meta: ComputerFrameMeta, source: CanvasImageSource) => {
    const canvas = canvasRef.current;
    if (!canvas || !meta.width || !meta.height) return;
    if (canvas.width !== meta.width || canvas.height !== meta.height) {
      canvas.width = meta.width;
      canvas.height = meta.height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, meta.width, meta.height);
    if (!takeoverRef.current) drawRemoteCursor(ctx, meta);
    metaRef.current = meta;
    frameStatsRef.current.count += 1;
    setHasFrame(true);
    setConnState("streaming");
  }, []);

  const paintBitmap = useCallback(
    async (meta: ComputerFrameMeta, data: Uint8Array) => {
      try {
        const blob = new Blob([data as unknown as BlobPart], { type: meta.mime || "image/jpeg" });
        const bitmap = await createImageBitmap(blob);
        if (!mountedRef.current) {
          bitmap.close();
          return;
        }
        paintFrame(meta, bitmap);
        bitmap.close();
      } catch {
        // 忽略坏帧，等待下一帧
      }
    },
    [paintFrame],
  );

  // 能力探测：每次打开 / 点击重新检测时探测；15 秒内重复打开由服务端缓存加速
  useEffect(() => {
    if (!botId) {
      setChecking(false);
      setCapability(null);
      capabilityRef.current = null;
      return;
    }
    let cancelled = false;
    setChecking(true);
    setCheckError(null);
    setCapability(null);
    capabilityRef.current = null;
    setConnState("idle");
    setHasFrame(false);
    setSnapshotMode(false);
    setStreamError(null);
    applyTakeover(false, null);
    metaRef.current = null;
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    void api
      .computerLive(botId, retryKey > 0)
      .then((next) => {
        if (cancelled) return;
        capabilityRef.current = next;
        setCapability(next);
        if (!next.canInput) applyTakeover(false, null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setCheckError(errorMessage(caught));
        setCapability(null);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, retryKey, applyTakeover]);

  // 关闭/切换 Bot 时释放接管会话
  useEffect(() => {
    if (!botId) return;
    return () => {
      void api.computerTakeover(botId, false).catch(() => undefined);
      applyTakeover(false, null);
    };
  }, [botId, applyTakeover]);

  // 实时 WebSocket 流；连接失败两次后自动切换为 HTTP 快照轮询
  useEffect(() => {
    if (!botId || !capability?.supported || !capability.canView) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;
    let fatal = false;

    setSnapshotMode(false);
    setConnState("connecting");

    const focusCapability = (next: ComputerLiveCapability): void => {
      const merged = { ...(capabilityRef.current ?? next), ...next };
      capabilityRef.current = merged;
      setCapability(merged);
      if (!merged.canInput) applyTakeover(false, null);
    };

    const connect = (): void => {
      if (disposed || fatal) return;
      let url: string;
      try {
        url = api.computerLiveSocketUrl(botId, {
          scale: presetRef.current.scale,
          fps: presetRef.current.fps,
          quality: presetRef.current.quality,
          codec: "jpeg",
        });
      } catch (caught) {
        setStreamError(errorMessage(caught));
        setSnapshotMode(true);
        return;
      }
      let ws: WebSocket;
      try {
        ws = openHostWebSocket(url);
      } catch {
        attempt += 1;
        if (attempt >= 2) {
          setSnapshotMode(true);
        } else {
          retryTimer = window.setTimeout(connect, 900);
        }
        return;
      }
      socket = ws;
      wsRef.current = ws;
      ws.binaryType = "arraybuffer";

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return;
        attempt = 0;
      };
      ws.onmessage = (event: MessageEvent) => {
        if (disposed || wsRef.current !== ws) return;
        if (typeof event.data === "string") {
          let message: ComputerLiveServerMessage;
          try {
            message = JSON.parse(event.data) as ComputerLiveServerMessage;
          } catch {
            return;
          }
          if (message.type === "ready") {
            focusCapability(message.capability);
          } else if (message.type === "error") {
            setStreamError(message.message);
            if (/接管|过期|急停|禁用|只读|尚未开启/.test(message.message)) {
              applyTakeover(false, null);
            }
            if (message.fatal) {
              fatal = true;
              setConnState("error");
              try {
                ws.close();
              } catch {
                // 已关闭
              }
            }
          }
          return;
        }
        if (!(event.data instanceof ArrayBuffer)) return;
        const decoded = decodeLiveBinary(event.data);
        if (!decoded) return;
        metaRef.current = decoded.meta;
        if (decoded.data.length === 0) return;
        if (decoded.meta.codec === "h264" || decoded.meta.codec === "vp8") return;
        void paintBitmap(decoded.meta, decoded.data);
      };
      ws.onerror = () => {
        // onclose 会紧接着触发重连/降级
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (disposed || fatal) return;
        attempt += 1;
        if (attempt >= 2) {
          setSnapshotMode(true);
          setStreamError("实时流连接失败，已切换为快照模式");
          setConnState("reconnecting");
        } else {
          setConnState("reconnecting");
          retryTimer = window.setTimeout(connect, 900 * attempt);
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      const ws = socket;
      socket = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // 已关闭
        }
      }
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [botId, capability?.supported, capability?.canView, connectionNonce, applyTakeover, paintBitmap]);

  // 画质变更：在线时热更新，快照模式下重新轮询即可
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      const message: ComputerLiveClientMessage = {
        type: "config",
        scale: preset.scale,
        fps: preset.fps,
        quality: preset.quality,
        codec: "jpeg",
      };
      ws.send(JSON.stringify(message));
    } catch {
      // 连接正在关闭
    }
  }, [preset]);

  // HTTP 快照轮询兜底：使用 api.computerFrameUrl（同源 cookie 鉴权）
  useEffect(() => {
    if (!snapshotMode || !botId || !capability?.supported || !capability.canView) return;
    let disposed = false;
    let timer: number | undefined;
    let current: HTMLImageElement | null = null;

    const tick = (): void => {
      if (disposed) return;
      const img = new Image();
      current = img;
      img.onload = () => {
        if (disposed) return;
        const meta: ComputerFrameMeta = {
          width: img.naturalWidth,
          height: img.naturalHeight,
          virtualOffset: [0, 0],
          scale: preset.scale,
          mime: "image/jpeg",
          bytes: 0,
          capturedAt: new Date().toISOString(),
        };
        paintFrame(meta, img);
        setStreamError(null);
        timer = window.setTimeout(tick, Math.max(500, Math.round(1000 / Math.min(4, preset.fps))));
      };
      img.onerror = () => {
        if (disposed) return;
        setConnState("error");
        setStreamError("快照画面获取失败，正在重试…");
        timer = window.setTimeout(tick, 1500);
      };
      img.src = api.computerFrameUrl(botId, preset.scale, String(Date.now()));
    };
    tick();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      if (current) {
        current.onload = null;
        current.onerror = null;
      }
    };
  }, [snapshotMode, botId, capability?.supported, capability?.canView, preset, paintFrame]);

  // 帧率统计（500ms 节流）
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = performance.now();
      const state = frameStatsRef.current;
      const elapsed = (now - state.lastAt) / 1000;
      if (elapsed < 0.45) return;
      const fps = Math.max(0, Math.round((state.count - state.lastCount) / elapsed));
      state.lastAt = now;
      state.lastCount = state.count;
      const meta = metaRef.current;
      const width = meta?.width ?? 0;
      const height = meta?.height ?? 0;
      setStats((prev) =>
        prev.width === width && prev.height === height && prev.fps === fps
          ? prev
          : { width, height, fps },
      );
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  // 接管期间每 60 秒续期
  useEffect(() => {
    if (!takeover || !botId) return;
    const timer = window.setInterval(() => {
      void api
        .computerTakeover(botId, true)
        .then((status) => {
          if (!status.active) applyTakeover(false, null);
          else setExpiresAt(status.expiresAt ?? null);
        })
        .catch((caught: unknown) => {
          applyTakeover(false, null);
          setStreamError(errorMessage(caught));
        });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [botId, takeover, applyTakeover]);

  const sendInput = useCallback(
    async (event: ComputerInputEvent): Promise<void> => {
      if (!botId || !takeoverRef.current || !capabilityRef.current?.canInput) return;
      try {
        await api.computerInput(botId, event);
      } catch (caught) {
        setStreamError(errorMessage(caught));
      }
    },
    [botId],
  );

  const queueMove = useCallback(
    (x: number, y: number): void => {
      pendingMoveRef.current = { x, y };
      if (movingRef.current) return;
      movingRef.current = true;
      void (async () => {
        try {
          while (pendingMoveRef.current) {
            const point = pendingMoveRef.current;
            pendingMoveRef.current = null;
            if (!takeoverRef.current || !capabilityRef.current?.canInput) break;
            try {
              await api.computerInput(botId, { type: "move", x: point.x, y: point.y });
            } catch (caught) {
              setStreamError(errorMessage(caught));
              break;
            }
          }
        } finally {
          movingRef.current = false;
        }
      })();
    },
    [botId],
  );

  const toggleTakeover = useCallback(async (): Promise<void> => {
    if (!botId || !capabilityRef.current?.canInput || takeoverBusy) return;
    const want = !takeoverRef.current;
    setTakeoverBusy(true);
    setStreamError(null);
    try {
      const status = await api.computerTakeover(botId, want);
      applyTakeover(status.active, status.expiresAt ?? null);
      if (want && !status.active) {
        setStreamError(status.message || "无法开启桌面接管，请检查电脑操作权限与运行模式");
      }
    } catch (caught) {
      setStreamError(errorMessage(caught));
    } finally {
      setTakeoverBusy(false);
    }
  }, [botId, takeoverBusy, applyTakeover]);

  const retry = useCallback((): void => {
    setSnapshotMode(false);
    setRetryKey((value) => value + 1);
    setConnectionNonce((value) => value + 1);
  }, []);

  const dismissError = useCallback((): void => setStreamError(null), []);

  return {
    capability,
    checking,
    checkError,
    connState,
    hasFrame,
    streamError,
    dismissError,
    stats,
    qualityId,
    setQualityId,
    preset,
    snapshotMode,
    takeover,
    takeoverBusy,
    expiresAt,
    toggleTakeover,
    retry,
    canvasRef,
    metaRef,
    sendInput,
    queueMove,
  };
}
