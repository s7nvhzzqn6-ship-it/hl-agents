import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComputerFrameMeta,
  ComputerInputEvent,
  ComputerLiveCapability,
  ComputerLiveClientMessage,
  ComputerLiveCodec,
  ComputerLiveServerMessage,
  ComputerMouseButton,
  ComputerVideoCodec,
} from "@hl/contracts";
import { api } from "../core/index.ts";
import { FullscreenExitIcon, FullscreenIcon, MonitorIcon } from "./icons.tsx";

const QUALITY_PRESETS = [
  { id: "smooth", label: "流畅", scale: 0.5, fps: 30, quality: 65 },
  { id: "balanced", label: "均衡", scale: 0.75, fps: 60, quality: 72 },
  { id: "hd", label: "高清", scale: 1, fps: 60, quality: 80 },
] as const;

type QualityId = (typeof QUALITY_PRESETS)[number]["id"];
type ConnectionState = "idle" | "connecting" | "streaming" | "reconnecting" | "error";

const MODE_LABEL: Record<string, string> = {
  disabled: "禁用",
  readonly: "只读",
  manual: "手动批准",
  auto: "自动",
};

const WS_TEXT_DECODER = new TextDecoder();

/** 浏览器端键盘物理键位 → 宿主/远端行协议键名（与 Windows / Linux 后端保持同一套命名） */
const CODE_KEYS: Record<string, string> = {};
for (let i = 0; i < 26; i += 1) {
  CODE_KEYS["Key" + String.fromCharCode(65 + i)] = String.fromCharCode(97 + i);
}
for (let i = 0; i < 10; i += 1) {
  CODE_KEYS[`Digit${i}`] = String(i);
  CODE_KEYS[`Numpad${i}`] = `numpad${i}`;
}
for (let i = 1; i <= 24; i += 1) CODE_KEYS[`F${i}`] = `f${i}`;
Object.assign(CODE_KEYS, {
  Minus: "minus",
  Equal: "equal",
  BracketLeft: "bracketleft",
  BracketRight: "bracketright",
  Backslash: "backslash",
  IntlBackslash: "backslash",
  Semicolon: "semicolon",
  Quote: "quote",
  Backquote: "backquote",
  Comma: "comma",
  Period: "period",
  Slash: "slash",
  Space: "space",
  Enter: "enter",
  NumpadEnter: "enter",
  Tab: "tab",
  Escape: "esc",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  CapsLock: "capslock",
  NumLock: "numlock",
  ScrollLock: "scrolllock",
  PrintScreen: "printscreen",
  Pause: "pause",
  ContextMenu: "contextmenu",
  NumpadDivide: "divide",
  NumpadMultiply: "multiply",
  NumpadSubtract: "subtract",
  NumpadAdd: "add",
  NumpadDecimal: "decimal",
});

const MODIFIER_CODES: Record<string, string> = {
  ShiftLeft: "shift",
  ShiftRight: "shift",
  ControlLeft: "ctrl",
  ControlRight: "ctrl",
  AltLeft: "alt",
  AltRight: "alt",
  MetaLeft: "super",
  MetaRight: "super",
  OSLeft: "super",
  OSRight: "super",
};

const KEY_ALIASES: Record<string, string> = {
  escape: "esc",
  spacebar: "space",
  " ": "space",
  control: "ctrl",
  meta: "super",
  command: "super",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  printscreen: "printscreen",
  del: "delete",
  return: "enter",
  apostrophe: "quote",
  grave: "backquote",
};

function fallbackKeyName(event: React.KeyboardEvent): string | undefined {
  const lower = event.key.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^f\d{1,2}$/.test(lower)) return lower;
  if (event.key.length === 1 && /[a-z0-9]/.test(lower)) return lower;
  return undefined;
}

function decodeLiveBinary(buffer: ArrayBuffer): { meta: ComputerFrameMeta; data: Uint8Array } | null {
  if (buffer.byteLength < 12) return null;
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== 0x48 || bytes[1] !== 0x4c || bytes[2] !== 0x46 || bytes[3] !== 0x31) return null;
  const view = new DataView(buffer);
  const headerLength = view.getUint32(4, true);
  if (headerLength <= 0 || 8 + headerLength + 4 > buffer.byteLength) return null;
  let meta: ComputerFrameMeta;
  try {
    meta = JSON.parse(
      WS_TEXT_DECODER.decode(new Uint8Array(buffer, 8, headerLength)),
    ) as ComputerFrameMeta;
  } catch {
    return null;
  }
  const payloadLength = view.getUint32(8 + headerLength, true);
  const start = 12 + headerLength;
  if (start + payloadLength > buffer.byteLength) return null;
  return { meta, data: new Uint8Array(buffer, start, payloadLength) };
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** 从 H.264 avcC 配置里取 profile/compat/level 拼出 WebCodecs 的 codec 字符串 */
function avcCodecString(description: string | undefined): string {
  if (description) {
    try {
      const bytes = decodeBase64Bytes(description);
      if (bytes.length >= 4) {
        const hex = [bytes[1], bytes[2], bytes[3]]
          .map((value) => value.toString(16).padStart(2, "0"))
          .join("");
        return `avc1.${hex}`;
      }
    } catch {
      // 配置损坏时退回通用 baseline 串，由真正 configure 报错再降级
    }
  }
  return "avc1.42c00d";
}

async function isVideoCodecSupported(codec: ComputerVideoCodec): Promise<boolean> {
  if (typeof VideoDecoder === "undefined") return false;
  try {
    const support = await VideoDecoder.isConfigSupported({
      codec: codec === "h264" ? "avc1.42c00d" : "vp8",
    });
    return support.supported === true;
  } catch {
    return false;
  }
}

function isLoopbackHost(): boolean {
  try {
    const host = window.location.hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function drawRemoteCursor(ctx: CanvasRenderingContext2D, meta: ComputerFrameMeta): void {
  const cursor = meta.cursor;
  if (!cursor) return;
  const x = (cursor[0] - meta.virtualOffset[0]) * meta.scale;
  const y = (cursor[1] - meta.virtualOffset[1]) * meta.scale;
  if (x < 0 || y < 0 || x > meta.width || y > meta.height) return;
  const s = Math.max(12, meta.width / 90);
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, s * 1.35);
  ctx.lineTo(s * 0.34, s * 1.02);
  ctx.lineTo(s * 0.6, s * 1.55);
  ctx.lineTo(s * 0.82, s * 1.45);
  ctx.lineTo(s * 0.56, s * 0.92);
  ctx.lineTo(s * 0.98, s * 0.92);
  ctx.closePath();
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "rgba(15, 23, 42, 0.92)";
  ctx.lineWidth = Math.max(1, s * 0.1);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * 接管期间的本地指针提示。
 *
 * 远端画面按采集节奏刷新（远端一次截图往往要几百毫秒），光标跟着画面走就会
 * 「点了没反应」。这里在画布上画一个空心环，标记用户此刻的指针位置：
 * 反馈不依赖任何远端往返，帧追上后再自然收敛。
 */
function drawLocalPointer(
  ctx: CanvasRenderingContext2D,
  point: { x: number; y: number } | null,
  meta: ComputerFrameMeta,
): void {
  if (!point) return;
  const x = point.x;
  const y = point.y;
  if (x < 0 || y < 0 || x > meta.width || y > meta.height) return;
  const radius = Math.max(6, meta.width / 140);
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.strokeStyle = "rgba(37, 99, 235, 0.95)";
  ctx.lineWidth = Math.max(1.5, radius / 3);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, Math.max(1.5, radius / 4), 0, Math.PI * 2);
  ctx.fillStyle = "rgba(37, 99, 235, 0.95)";
  ctx.fill();
  ctx.restore();
}

/**
 * 右侧工作区「远程桌面」面板。
 * 通过 WebSocket 接收常驻后端的 JPEG 帧并渲染到 Canvas；接管后鼠标/键盘/滚轮/粘贴
 * 通过同一条连接实时转发。连接前先做环境检测，不支持时只展示原因。
 */
export function RemoteDesktopPanel({ botId }: { botId: string }): React.JSX.Element {
  const [capability, setCapability] = useState<ComputerLiveCapability | null>(null);
  const [checking, setChecking] = useState(true);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [connectionNonce, setConnectionNonce] = useState(0);
  const [connState, setConnState] = useState<ConnectionState>("idle");
  const [hasFrame, setHasFrame] = useState(false);
  const [stats, setStats] = useState({ width: 0, height: 0, fps: 0 });
  const [qualityId, setQualityId] = useState<QualityId>("balanced");
  const [takeover, setTakeover] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [resolvedCodec, setResolvedCodec] = useState<ComputerLiveCodec | null>(null);
  const [activeCodec, setActiveCodec] = useState("jpeg");
  const [pendingRemoteClipboard, setPendingRemoteClipboard] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const capabilityRef = useRef<ComputerLiveCapability | null>(null);
  const takeoverRef = useRef(false);
  const frameMetaRef = useRef<ComputerFrameMeta | null>(null);
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const pendingFrameRef = useRef<{ meta: ComputerFrameMeta; data: Uint8Array } | null>(null);
  const decodingRef = useRef(false);
  const videoDecoderRef = useRef<VideoDecoder | null>(null);
  const videoConfigKeyRef = useRef("");
  const videoTimeRef = useRef(0);
  const latestVideoFrameRef = useRef<VideoFrame | null>(null);
  const videoFailedRef = useRef(false);
  const videoWaitingKeyRef = useRef(true);
  const codecRef = useRef<ComputerLiveCodec>("jpeg");
  const activeCodecRef = useRef("jpeg");
  const lastLocalClipboardRef = useRef("");
  const mountedRef = useRef(true);
  const firstFrameRef = useRef(false);
  const pressedKeysRef = useRef<Map<string, string>>(new Map());
  const syntheticModsRef = useRef<Set<string>>(new Set());
  const pressedButtonsRef = useRef<Set<ComputerMouseButton>>(new Set());
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  /** 接管期间的本地指针位置（画布坐标），用于即时反馈 */
  const localPointRef = useRef<{ x: number; y: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const frameStatsRef = useRef({ count: 0, lastCount: 0, lastAt: 0 });
  const qualityRef = useRef<(typeof QUALITY_PRESETS)[number]>(QUALITY_PRESETS[1]);
  const qualityBeforeFullscreenRef = useRef<QualityId | null>(null);

  const preset = useMemo(
    () => QUALITY_PRESETS.find((item) => item.id === qualityId) ?? QUALITY_PRESETS[1],
    [qualityId],
  );

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const sendInput = useCallback((event: ComputerInputEvent): boolean => {
    if (!takeoverRef.current || !capabilityRef.current?.canInput) return false;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      const message: ComputerLiveClientMessage = { type: "input", event };
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }, []);

  const applyTakeover = useCallback((active: boolean, expires: number | null) => {
    takeoverRef.current = active;
    setTakeover(active);
    setExpiresAt(expires);
    if (active) {
      const meta = frameMetaRef.current;
      if (meta?.cursor) {
        localPointRef.current = {
          x: (meta.cursor[0] - meta.virtualOffset[0]) * meta.scale,
          y: (meta.cursor[1] - meta.virtualOffset[1]) * meta.scale,
        };
      }
    }
    if (!active) {
      pressedKeysRef.current.clear();
      syntheticModsRef.current.clear();
      pressedButtonsRef.current.clear();
      pendingMoveRef.current = null;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      inputRef.current?.blur();
      setInputFocused(false);
      setPendingRemoteClipboard(null);
    }
  }, []);

  const releaseAllInputs = useCallback(() => {
    const keys = [...pressedKeysRef.current.values()];
    pressedKeysRef.current.clear();
    syntheticModsRef.current.clear();
    for (const key of keys.reverse()) sendInput({ type: "keyup", keys: [key] });
    const buttons = [...pressedButtonsRef.current];
    pressedButtonsRef.current.clear();
    const point = lastPointRef.current ?? { x: 0, y: 0 };
    for (const button of buttons) {
      sendInput({ type: "up", x: point.x, y: point.y, button });
    }
    pendingMoveRef.current = null;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, [sendInput]);

  const resetVideoDecoder = useCallback(() => {
    const decoder = videoDecoderRef.current;
    videoDecoderRef.current = null;
    videoConfigKeyRef.current = "";
    videoWaitingKeyRef.current = true;
    if (decoder) {
      try {
        if (decoder.state !== "closed") decoder.close();
      } catch {
        // 已关闭
      }
    }
    const frame = latestVideoFrameRef.current;
    latestVideoFrameRef.current = null;
    try {
      frame?.close();
    } catch {
      // 已释放
    }
  }, []);

  const resetRendering = useCallback(() => {
    pendingFrameRef.current = null;
    const bitmap = bitmapRef.current;
    bitmapRef.current = null;
    bitmap?.close();
    resetVideoDecoder();
    frameMetaRef.current = null;
    frameStatsRef.current = { count: 0, lastCount: 0, lastAt: 0 };
    firstFrameRef.current = false;
    setPendingRemoteClipboard(null);
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }, [resetVideoDecoder]);

  const paintCurrentFrame = useCallback((meta: ComputerFrameMeta) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (canvas.width !== meta.width || canvas.height !== meta.height) {
      canvas.width = meta.width;
      canvas.height = meta.height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const videoFrame = latestVideoFrameRef.current;
    const bitmap = bitmapRef.current;
    if (videoFrame) {
      ctx.drawImage(videoFrame, 0, 0, meta.width, meta.height);
    } else if (bitmap) {
      ctx.drawImage(bitmap, 0, 0, meta.width, meta.height);
    } else {
      return;
    }
    if (!takeoverRef.current) {
      const latest = frameMetaRef.current;
      const cursorMeta =
        latest && latest.width === meta.width && latest.height === meta.height ? latest : meta;
      drawRemoteCursor(ctx, cursorMeta);
    } else {
      drawLocalPointer(ctx, localPointRef.current, meta);
    }
    frameStatsRef.current.count += 1;
    if (!firstFrameRef.current) {
      firstFrameRef.current = true;
      setHasFrame(true);
    }
    setConnState((prev) => (prev === "streaming" ? prev : "streaming"));
  }, []);

  const drawBitmap = useCallback(
    (_bitmap: ImageBitmap, meta: ComputerFrameMeta) => {
      paintCurrentFrame(meta);
    },
    [paintCurrentFrame],
  );

  const pumpDecode = useCallback(async () => {
    if (decodingRef.current) return;
    decodingRef.current = true;
    try {
      while (pendingFrameRef.current) {
        const pending = pendingFrameRef.current;
        pendingFrameRef.current = null;
        try {
          const blob = new Blob([pending.data as unknown as BlobPart], {
            type: pending.meta.mime || "image/jpeg",
          });
          const bitmap = await createImageBitmap(blob);
          if (!mountedRef.current) {
            bitmap.close();
            return;
          }
          const previous = bitmapRef.current;
          bitmapRef.current = bitmap;
          drawBitmap(bitmap, pending.meta);
          previous?.close();
        } catch {
          // 忽略坏帧，等待下一帧
        }
      }
    } finally {
      decodingRef.current = false;
    }
  }, [drawBitmap]);

  const redrawWithLatestCursor = useCallback(() => {
    const meta = frameMetaRef.current;
    const canvas = canvasRef.current;
    if (!meta || !canvas || canvas.width !== meta.width || canvas.height !== meta.height) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const videoFrame = latestVideoFrameRef.current;
    const bitmap = bitmapRef.current;
    if (videoFrame) ctx.drawImage(videoFrame, 0, 0, canvas.width, canvas.height);
    else if (bitmap) ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    else return;
    if (!takeoverRef.current) drawRemoteCursor(ctx, meta);
    else drawLocalPointer(ctx, localPointRef.current, meta);
  }, []);

  const noteActiveCodec = useCallback((label: string) => {
    if (activeCodecRef.current === label) return;
    activeCodecRef.current = label;
    setActiveCodec(label);
  }, []);

  const triggerVideoFallback = useCallback(() => {
    if (videoFailedRef.current) return;
    videoFailedRef.current = true;
    codecRef.current = "jpeg";
    resetVideoDecoder();
    noteActiveCodec("jpeg");
    setResolvedCodec("jpeg");
    setConnectionNonce((value) => value + 1);
  }, [noteActiveCodec, resetVideoDecoder]);

  const decodeVideoFrame = useCallback(
    (meta: ComputerFrameMeta, data: Uint8Array) => {
      if (!meta.codec) return;
      if (typeof VideoDecoder === "undefined") {
        triggerVideoFallback();
        return;
      }
      if (videoFailedRef.current) return;
      const description = meta.description;
      let codecString: string;
      try {
        codecString = meta.codec === "h264" ? avcCodecString(description) : "vp8";
        const configKey = `${codecString}|${meta.width}x${meta.height}|${description ?? ""}`;
        let decoder = videoDecoderRef.current;
        if (!decoder || videoConfigKeyRef.current !== configKey || decoder.state === "closed") {
          resetVideoDecoder();
          const config: VideoDecoderConfig = {
            codec: codecString,
            codedWidth: meta.width,
            codedHeight: meta.height,
            hardwareAcceleration: "no-preference",
            optimizeForLatency: true,
          };
          if (meta.codec === "h264" && description) {
            config.description = decodeBase64Bytes(description);
          }
          decoder = new VideoDecoder({
            output: (frame) => {
              if (!mountedRef.current) {
                frame.close();
                return;
              }
              const current = frameMetaRef.current;
              if (!current) {
                frame.close();
                return;
              }
              const previous = latestVideoFrameRef.current;
              latestVideoFrameRef.current = frame;
              previous?.close();
              paintCurrentFrame(current);
            },
            error: () => triggerVideoFallback(),
          });
          decoder.configure(config);
          videoDecoderRef.current = decoder;
          videoConfigKeyRef.current = configKey;
          videoWaitingKeyRef.current = true;
        }
        if (!decoder || decoder.state !== "configured") return;
        const keyframe = meta.keyframe === true;
        if (videoWaitingKeyRef.current && !keyframe) return;
        if (keyframe) videoWaitingKeyRef.current = false;
        videoTimeRef.current += 33_333;
        decoder.decode(
          new EncodedVideoChunk({
            type: keyframe ? "key" : "delta",
            timestamp: videoTimeRef.current,
            duration: 33_333,
            data,
          }),
        );
      } catch {
        triggerVideoFallback();
      }
    },
    [paintCurrentFrame, resetVideoDecoder, triggerVideoFallback],
  );

  // 切换接管状态时重绘一次：进入时画本地指针环，释放后恢复远端光标
  useEffect(() => {
    redrawWithLatestCursor();
  }, [takeover, redrawWithLatestCursor]);

  // 能力检测：首次与「重新检测」时探测环境；15 秒内重复打开/接管由宿主缓存加速
  useEffect(() => {
    let cancelled = false;
    setChecking(true);
    setCheckError(null);
    setCapability(null);
    capabilityRef.current = null;
    setConnState("idle");
    setHasFrame(false);
    setStreamError(null);
    videoFailedRef.current = false;
    codecRef.current = "jpeg";
    activeCodecRef.current = "jpeg";
    setActiveCodec("jpeg");
    setResolvedCodec(null);
    resetRendering();
    applyTakeover(false, null);
    void api
      .computerLive(botId, retryKey > 0)
      .then((next) => {
        if (cancelled) return;
        capabilityRef.current = next;
        setCapability(next);
        if (!next.supported || !next.canInput) applyTakeover(false, null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setCheckError(caught instanceof Error ? caught.message : String(caught));
          setCapability(null);
        }
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, retryKey, applyTakeover, resetRendering]);

  // 关闭面板 / 切换 Bot 时释放接管会话
  useEffect(
    () => () => {
      void api.computerTakeover(botId, false).catch(() => undefined);
    },
    [botId],
  );

  // 接管期间客户端每 60 秒续期一次；服务端复用能力探测缓存，续期不再触发远端 SSH 自检
  useEffect(() => {
    if (!takeover) return;
    const timer = window.setInterval(() => {
      void api
        .computerTakeover(botId, true)
        .then((status) => {
          if (!status.active) applyTakeover(false, null);
          else setExpiresAt(status.expiresAt ?? null);
        })
        .catch((caught: unknown) => {
          applyTakeover(false, null);
          setStreamError(caught instanceof Error ? caught.message : String(caught));
        });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [botId, takeover, applyTakeover]);

  // 视频编码协商：按远端能力 [h264, vp8] 顺序挑浏览器 WebCodecs 支持的编码，否则 JPEG
  const capabilityVideoKey = useMemo(
    () => (capability?.videoCodecs ?? []).join(","),
    [capability],
  );
  useEffect(() => {
    if (!capability?.supported) {
      setResolvedCodec(null);
      return;
    }
    if (videoFailedRef.current) {
      codecRef.current = "jpeg";
      setResolvedCodec("jpeg");
      return;
    }
    let cancelled = false;
    setResolvedCodec(null);
    const candidates = (capability.videoCodecs ?? []).filter(
      (item): item is ComputerVideoCodec => item === "h264" || item === "vp8",
    );
    void (async () => {
      let chosen: ComputerLiveCodec = "jpeg";
      for (const candidate of candidates) {
        if (await isVideoCodecSupported(candidate)) {
          chosen = candidate;
          break;
        }
      }
      if (cancelled) return;
      codecRef.current = chosen;
      setResolvedCodec(chosen);
    })();
    return () => {
      cancelled = true;
    };
  }, [capability?.supported, capabilityVideoKey]);

  // 画质切换：在已有连接上热更新采集参数，不必重连
  useEffect(() => {
    qualityRef.current = preset;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(
          JSON.stringify({
            type: "config",
            scale: preset.scale,
            fps: preset.fps,
            quality: preset.quality,
          }),
        );
      } catch {
        // 连接正在关闭
      }
    }
  }, [preset]);

  const sendClipboardToRemote = useCallback((text: string) => {
    if (!takeoverRef.current || !text) return;
    if (text.length > 65_536) return;
    lastLocalClipboardRef.current = text;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: "clipboard", text } satisfies ComputerLiveClientMessage));
    } catch {
      // 连接正在关闭
    }
  }, []);

  const handleRemoteClipboard = useCallback((text: string) => {
    if (!text || text.length > 65_536) return;
    // 忽略自己刚同步过去又被回读到的文本，避免本机剪贴板被无意义覆盖
    if (text === lastLocalClipboardRef.current) return;
    if (!takeoverRef.current) return;
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      clipboard
        .writeText(text)
        .then(() => setPendingRemoteClipboard(null))
        .catch(() => setPendingRemoteClipboard(text));
    } else {
      setPendingRemoteClipboard(text);
    }
  }, []);

  // 本机复制/剪切自动写入远端剪贴板（仅接管期间）
  useEffect(() => {
    if (!takeover) return;
    const onCopy = (event: Event): void => {
      const target = event.target as HTMLElement | null;
      if (target === inputRef.current) return;
      let text = "";
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        const start = target.selectionStart ?? 0;
        const end = target.selectionEnd ?? 0;
        if (end > start) text = target.value.slice(start, end);
      }
      if (!text) text = window.getSelection()?.toString() ?? "";
      if (!text) text = (event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "";
      if (text) sendClipboardToRemote(text);
    };
    document.addEventListener("copy", onCopy, true);
    document.addEventListener("cut", onCopy, true);
    return () => {
      document.removeEventListener("copy", onCopy, true);
      document.removeEventListener("cut", onCopy, true);
    };
  }, [takeover, sendClipboardToRemote]);

  // WebSocket 实时流：连接、二进制帧解析、断线重连
  useEffect(() => {
    if (!capability?.supported || resolvedCodec === null) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;
    let fatal = false;

    const applyServerError = (message: string, isFatal: boolean): void => {
      setStreamError(message);
      if (/接管|过期|急停|禁用|只读|尚未开启/.test(message)) {
        applyTakeover(false, null);
      }
      if (isFatal) {
        fatal = true;
        setConnState("error");
        try {
          socket?.close();
        } catch {
          // 已关闭
        }
      }
    };

    const connect = (): void => {
      if (disposed || fatal) return;
      const config = {
        ...qualityRef.current,
        codec: videoFailedRef.current ? "jpeg" : resolvedCodec,
      };
      let url: string;
      try {
        url = api.computerLiveSocketUrl(botId, config);
      } catch {
        return;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (caught) {
        applyServerError(caught instanceof Error ? caught.message : String(caught), true);
        return;
      }
      socket = ws;
      wsRef.current = ws;
      ws.binaryType = "arraybuffer";
      if (!firstFrameRef.current) setConnState("connecting");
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
            const merged: ComputerLiveCapability = {
              ...(capabilityRef.current ?? message.capability),
              ...message.capability,
            };
            capabilityRef.current = merged;
            setCapability(merged);
          } else if (message.type === "clipboard") {
            handleRemoteClipboard(message.text);
          } else if (message.type === "error") {
            applyServerError(message.message, message.fatal === true);
          }
          return;
        }
        if (!(event.data instanceof ArrayBuffer)) return;
        const decoded = decodeLiveBinary(event.data);
        if (!decoded) return;
        frameMetaRef.current = decoded.meta;
        if (decoded.data.length > 0) {
          const mime = decoded.meta.mime || "image/jpeg";
          if (mime === "video/h264" || mime === "video/vp8") {
            noteActiveCodec(decoded.meta.codec === "h264" ? "h264" : "vp8");
            decodeVideoFrame(decoded.meta, decoded.data);
          } else {
            // 远端视频不可用回退 JPEG，或与 JPEG 模式切换：释放视频解码器
            if (videoDecoderRef.current || latestVideoFrameRef.current) resetVideoDecoder();
            noteActiveCodec(mime === "image/png" ? "png" : "jpeg");
            pendingFrameRef.current = { meta: decoded.meta, data: decoded.data };
            void pumpDecode();
          }
        } else if (!takeoverRef.current) {
          // 接管期间指针环由本地 rAF 直接绘制，不需要为每条光标元信息重绘整张画布
          redrawWithLatestCursor();
        }
      };
      ws.onerror = () => {
        // 随后会触发 onclose，在那里重连
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        resetVideoDecoder();
        if (disposed || fatal) return;
        setConnState("reconnecting");
        const delay = Math.min(5000, Math.round(800 * Math.pow(1.6, attempt)));
        attempt = Math.min(attempt + 1, 6);
        retryTimer = window.setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      releaseAllInputs();
      const ws = socket;
      socket = null;
      if (ws) {
        try {
          ws.close();
        } catch {
          // 已关闭
        }
      }
      if (wsRef.current === ws) wsRef.current = null;
      resetVideoDecoder();
    };
  }, [
    botId,
    capability?.supported,
    connectionNonce,
    resolvedCodec,
    applyTakeover,
    pumpDecode,
    redrawWithLatestCursor,
    releaseAllInputs,
    resetVideoDecoder,
    decodeVideoFrame,
    noteActiveCodec,
    handleRemoteClipboard,
  ]);

  // 卸载时释放画面位图与输入状态
  useEffect(
    () => () => {
      releaseAllInputs();
      resetRendering();
    },
    [releaseAllInputs, resetRendering],
  );

  // 失焦 / 隐藏页面时释放按下的键鼠，避免远端卡键
  useEffect(() => {
    const onBlur = (): void => releaseAllInputs();
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") releaseAllInputs();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [releaseAllInputs]);

  // 帧率统计（每 500ms 刷新一次，避免每帧触发 React 重渲染）
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = performance.now();
      const statsRef = frameStatsRef.current;
      const elapsed = (now - statsRef.lastAt) / 1000;
      if (elapsed < 0.45) return;
      const fps = Math.max(0, Math.round((statsRef.count - statsRef.lastCount) / elapsed));
      statsRef.lastAt = now;
      statsRef.lastCount = statsRef.count;
      const meta = frameMetaRef.current;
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

  // 全屏状态同步：全屏时自动切到高清（原始分辨率），退出时恢复用户原来的画质
  useEffect(() => {
    const onChange = (): void => {
      const fullscreen = document.fullscreenElement === rootRef.current;
      setIsFullscreen(fullscreen);
      setQualityId((prev) => {
        if (fullscreen) {
          if (prev !== "hd") {
            qualityBeforeFullscreenRef.current = prev;
            return "hd";
          }
          return prev;
        }
        const restore = qualityBeforeFullscreenRef.current;
        qualityBeforeFullscreenRef.current = null;
        return restore ?? prev;
      });
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const pointFromClient = useCallback(
    (clientX: number, clientY: number, clamp = false): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      const meta = frameMetaRef.current;
      if (!canvas || !meta || !meta.width || !meta.height) return null;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      let ratioX = (clientX - rect.left) / rect.width;
      let ratioY = (clientY - rect.top) / rect.height;
      if (clamp) {
        ratioX = Math.min(1, Math.max(0, ratioX));
        ratioY = Math.min(1, Math.max(0, ratioY));
      } else if (ratioX < 0 || ratioY < 0 || ratioX > 1 || ratioY > 1) {
        return null;
      }
      const x = meta.virtualOffset[0] + (ratioX * meta.width) / meta.scale;
      const y = meta.virtualOffset[1] + (ratioY * meta.height) / meta.scale;
      return { x: Math.round(x), y: Math.round(y) };
    },
    [],
  );

  // 接管时以非被动监听拦截滚轮，阻止页面一起滚动
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !capability?.supported) return;
    const onWheel = (event: WheelEvent): void => {
      if (!takeoverRef.current) return;
      event.preventDefault();
      const point = pointFromClient(event.clientX, event.clientY);
      if (!point) return;
      const unit =
        event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? viewport.clientHeight || 400 : 1;
      const deltaX = event.deltaX * unit;
      const deltaY = event.deltaY * unit;
      if (deltaX === 0 && deltaY === 0) return;
      sendInput({ type: "wheel", x: point.x, y: point.y, deltaX, deltaY });
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [capability?.supported, pointFromClient, sendInput]);

  const focusInput = useCallback((clientX?: number, clientY?: number) => {
    if (!takeoverRef.current) return;
    const input = inputRef.current;
    const viewport = viewportRef.current;
    if (input && viewport && clientX !== undefined && clientY !== undefined) {
      const rect = viewport.getBoundingClientRect();
      input.style.left = `${Math.max(0, Math.min(rect.width - 2, clientX - rect.left))}px`;
      input.style.top = `${Math.max(0, Math.min(rect.height - 2, clientY - rect.top))}px`;
    }
    if (input && document.activeElement !== input) {
      input.focus({ preventScroll: true });
    }
  }, []);

  /** 远端坐标 → 画布坐标，用于本地指针提示 */
  const toCanvasPoint = useCallback(
    (point: { x: number; y: number }): { x: number; y: number } | null => {
      const meta = frameMetaRef.current;
      if (!meta) return null;
      return {
        x: (point.x - meta.virtualOffset[0]) * meta.scale,
        y: (point.y - meta.virtualOffset[1]) * meta.scale,
      };
    },
    [],
  );

  /**
   * 按下/抬起前把待发的移动先补发出去。
   * 之前这里是直接丢弃待发移动，远端只能靠自己记录的位置判断落点，
   * 于是点击会落在上一位置；补发后远端拿到的一定是当前指针位置。
   */
  const flushPendingMove = useCallback(() => {
    const next = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (next && takeoverRef.current) sendInput({ type: "move", x: next.x, y: next.y });
  }, [sendInput]);

  const queueMove = useCallback(
    (point: { x: number; y: number }) => {
      lastPointRef.current = point;
      pendingMoveRef.current = point;
      localPointRef.current = toCanvasPoint(point);
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const next = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (!next || !takeoverRef.current) return;
        sendInput({ type: "move", x: next.x, y: next.y });
        // 本地立刻重绘指针：不等远端画面刷新，视觉上不粘滞
        redrawWithLatestCursor();
      });
    },
    [sendInput, toCanvasPoint, redrawWithLatestCursor],
  );

  const sendTextWithNewlines = useCallback(
    (text: string) => {
      if (!text) return;
      // 整段交给远端：多字符/非 ASCII 由 helper 走剪切板粘贴（终端 Ctrl+Shift+V），
      // 保留换行，不再逐行注入 Enter（否则粘贴到普通应用文本框会被拆成多次提交）。
      const normalized = text.replace(/\r\n?/g, "\n");
      lastLocalClipboardRef.current = normalized;
      sendInput({ type: "text", text: normalized });
    },
    [sendInput],
  );

  const buttonFor = (button: number): ComputerMouseButton | null => {
    if (button === 0) return "left";
    if (button === 1) return "middle";
    if (button === 2) return "right";
    return null;
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (takeoverRef.current) focusInput(event.clientX, event.clientY);
    if (!takeoverRef.current) return;
    const button = buttonFor(event.button);
    if (!button) return;
    const point = pointFromClient(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    flushPendingMove();
    lastPointRef.current = point;
    localPointRef.current = toCanvasPoint(point);
    pressedButtonsRef.current.add(button);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获不可用时仍可依赖冒泡事件
    }
    sendInput({ type: "down", x: point.x, y: point.y, button });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!takeoverRef.current) return;
    const dragging = pressedButtonsRef.current.size > 0;
    const point = pointFromClient(event.clientX, event.clientY, dragging);
    if (!point) return;
    localPointRef.current = toCanvasPoint(point);
    queueMove(point);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!takeoverRef.current) return;
    const button = buttonFor(event.button);
    if (!button || !pressedButtonsRef.current.has(button)) return;
    pressedButtonsRef.current.delete(button);
    event.preventDefault();
    const point = pointFromClient(event.clientX, event.clientY, true) ?? lastPointRef.current;
    if (!point) return;
    flushPendingMove();
    lastPointRef.current = point;
    localPointRef.current = toCanvasPoint(point);
    sendInput({ type: "up", x: point.x, y: point.y, button });
  };

  const handlePointerLeave = (): void => {
    if (!takeoverRef.current || pressedButtonsRef.current.size > 0) return;
    localPointRef.current = null;
    redrawWithLatestCursor();
  };

  const handlePointerCancel = (): void => {
    const buttons = [...pressedButtonsRef.current];
    pressedButtonsRef.current.clear();
    const point = lastPointRef.current;
    if (!takeoverRef.current || !point) return;
    for (const button of buttons) sendInput({ type: "up", x: point.x, y: point.y, button });
  };

  /**
   * 某些环境（自动化脚本、屏幕键盘、组合键事件）只给非修饰键事件带上 shiftKey/ctrlKey，
   * 不会单独发 Shift/Ctrl 的 keydown。这里在需要时补发修饰键，并在该键抬起后松开，
   * 避免真实硬件流程正常、但这类事件里大写/符号变成小写/基础键。
   */
  const ensureSyntheticModifiers = (
    event: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean },
  ): void => {
    const expected: Array<[string, boolean]> = [
      ["shift", event.shiftKey],
      ["ctrl", event.ctrlKey],
      ["alt", event.altKey],
      ["super", event.metaKey],
    ];
    const held = new Set([...pressedKeysRef.current.values()]);
    for (const [mod, on] of expected) {
      if (!on) continue;
      const synCode = "__syn_" + mod;
      if (held.has(mod) || pressedKeysRef.current.has(synCode)) continue;
      pressedKeysRef.current.set(synCode, mod);
      syntheticModsRef.current.add(mod);
      sendInput({ type: "keydown", keys: [mod] });
    }
  };

  const releaseSyntheticModifiers = (): void => {
    for (const mod of [...syntheticModsRef.current]) {
      const synCode = "__syn_" + mod;
      syntheticModsRef.current.delete(mod);
      if (pressedKeysRef.current.get(synCode) === mod) {
        pressedKeysRef.current.delete(synCode);
        sendInput({ type: "keyup", keys: [mod] });
      }
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!takeoverRef.current) return;
    if (composingRef.current || event.nativeEvent.isComposing || event.key === "Process") return;
    // Ctrl/Cmd+V 交给隐藏输入框的 paste 事件，把本机剪贴板内容同步到远端
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "v"
    ) {
      return;
    }
    const modifier = MODIFIER_CODES[event.code];
    if (modifier) {
      event.preventDefault();
      if (!event.repeat && !pressedKeysRef.current.has(event.code)) {
        pressedKeysRef.current.set(event.code, modifier);
        sendInput({ type: "keydown", keys: [modifier] });
      }
      return;
    }
    const commandModifier = event.ctrlKey || event.altKey || event.metaKey;
    const shiftedSymbols = "!@#$%^&*()_+{}|:\"<>?~";
    const inferredShift =
      event.key.length === 1 &&
      !event.shiftKey &&
      (shiftedSymbols.includes(event.key) ||
        (/[A-Z]/.test(event.key) && !event.getModifierState?.("CapsLock")));
    ensureSyntheticModifiers(inferredShift ? { ...event, shiftKey: true } : event);
    const mapped = CODE_KEYS[event.code] ?? fallbackKeyName(event);
    const printableAscii =
      event.key.length === 1 &&
      event.key.charCodeAt(0) >= 0x20 &&
      event.key.charCodeAt(0) <= 0x7e;
    if (!mapped) {
      if (printableAscii && !commandModifier) {
        event.preventDefault();
        sendInput({ type: "text", text: event.key });
      } else if (!commandModifier) {
        event.preventDefault();
        sendInput({ type: "text", text: event.key });
      }
      return;
    }
    event.preventDefault();
    if (!pressedKeysRef.current.has(event.code)) {
      pressedKeysRef.current.set(event.code, mapped);
    }
    if (event.key.length === 1 && !printableAscii && !commandModifier) {
      // 非 ASCII 字符（非输入法组合外的特殊布局字符）：走文本/剪贴板粘贴
      sendInput({ type: "text", text: event.key });
      return;
    }
    // 可打印 ASCII 统一走物理键：Shift/CapsLock 状态由真实修饰键事件维持，
    // 自动重复由远端按 uinput value=2 处理，单键延迟只有一次输入往返。
    sendInput({ type: "keydown", keys: [mapped] });
  };

  const handleKeyUp = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!takeoverRef.current) return;
    if (composingRef.current) return;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "v"
    ) {
      return;
    }
    const modifier = MODIFIER_CODES[event.code];
    if (modifier) {
      event.preventDefault();
      if (pressedKeysRef.current.get(event.code) === modifier) {
        pressedKeysRef.current.delete(event.code);
        sendInput({ type: "keyup", keys: [modifier] });
      }
      return;
    }
    const mapped = pressedKeysRef.current.get(event.code);
    if (!mapped) {
      releaseSyntheticModifiers();
      return;
    }
    event.preventDefault();
    pressedKeysRef.current.delete(event.code);
    sendInput({ type: "keyup", keys: [mapped] });
    releaseSyntheticModifiers();
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!takeoverRef.current) return;
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain");
    if (text) {
      // 本机剪贴板同步到远端，然后走粘贴（终端自动 Ctrl+Shift+V）
      sendClipboardToRemote(text);
      // Ctrl+V 会先按下 Ctrl；粘贴文本前先释放已按下的修饰键，避免远端把 Unicode 文本当成快捷键。
      releaseAllInputs();
      sendTextWithNewlines(text);
    }
    if (inputRef.current) inputRef.current.value = "";
  };

  async function toggleTakeover(): Promise<void> {
    if (!capability?.canInput || takeoverBusy) return;
    setTakeoverBusy(true);
    setStreamError(null);
    try {
      if (takeover) {
        releaseAllInputs();
        const status = await api.computerTakeover(botId, false);
        applyTakeover(status.active, status.expiresAt ?? null);
      } else {
        const status = await api.computerTakeover(botId, true);
        applyTakeover(status.active, status.expiresAt ?? null);
        if (status.active) {
          window.setTimeout(() => focusInput(), 0);
        }
      }
    } catch (caught) {
      setStreamError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setTakeoverBusy(false);
    }
  }

  function toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void rootRef.current?.requestFullscreen?.().catch(() => undefined);
    }
  }

  function retry(): void {
    setRetryKey((value) => value + 1);
    setConnectionNonce((value) => value + 1);
  }

  if (checking) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-[13px] text-zinc-500">
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-300 border-t-zinc-700" />
        正在检测目标桌面环境…
      </div>
    );
  }

  if (!capability?.supported) {
    return (
      <div className="flex h-full w-full items-center justify-center overflow-y-auto p-5 text-[13px]">
        <div className="w-full max-w-[440px]">
          <div className="mb-3 flex items-center gap-2 text-[14px] font-medium text-zinc-900">
            <MonitorIcon size={16} /> 远程桌面
          </div>
          <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-3 text-[12px] leading-5 text-amber-800">
            <div className="font-medium">当前环境不支持远程桌面</div>
            <div className="mt-1 break-words">
              {checkError ?? capability?.reason ?? "未检测到支持的桌面后端。"}
            </div>
          </div>
          <p className="mt-3 text-[12px] leading-5 text-zinc-500">
            本机工作区需要 Windows / macOS / Linux 桌面；远端工作区需要已登录的 GNOME Wayland / X11 会话、
            <code className="mx-1 rounded bg-black/[0.05] px-1">gnome-screenshot</code>
            与 Python Pillow。启用前请到「全局设置 → 电脑操作」打开运行模式。
          </p>
          <button
            type="button"
            onClick={retry}
            className="mt-4 rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
          >
            重新检测
          </button>
        </div>
      </div>
    );
  }

  const connLabel =
    connState === "streaming"
      ? "实时"
      : connState === "error"
        ? "连接异常"
        : connState === "reconnecting"
          ? "重连中"
          : "连接中";

  // 本机桌面放在本机窗口里展示时，把输入再注入回同一块屏幕会命中查看器自身（自回声），
  // 也无法点击被当前窗口遮住的区域；直接操作当前桌面即可。从另一台设备通过浏览器访问，
  // 或目标是远端 SSH 桌面时，接管仍按真实远程桌面工作。
  const selfDesktopView = (capability.target ?? "local") === "local" && isLoopbackHost();
  const takeoverBlockedReason = !capability.canInput
    ? capability.reason
    : selfDesktopView
      ? "正在本机查看本机桌面：直接操作当前桌面即可；如需在面板里接管，请从另一台设备的浏览器打开本页，或切换到远端 SSH Linux 桌面工作区。"
      : undefined;

  return (
    <div
      ref={rootRef}
      onPointerDownCapture={(event) => {
        if (!takeoverRef.current) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("select, option")) return;
        // 点工具栏 / 画布后保持隐藏输入框聚焦，键盘不会“失灵”直到再点一次画面
        window.setTimeout(() => focusInput(), 0);
      }}
      className={
        "flex flex-col bg-white text-[13px] " +
        (isFullscreen ? "h-screen w-screen" : "h-full w-full")
      }
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-black/[0.06] px-3 py-2">
        <MonitorIcon size={15} />
        <span className="font-medium text-zinc-900">远程桌面</span>
        <span
          className={
            "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium " +
            (connState === "streaming"
              ? "bg-emerald-500/10 text-emerald-700"
              : connState === "error"
                ? "bg-rose-500/10 text-rose-700"
                : "bg-amber-500/10 text-amber-700")
          }
        >
          <span
            className={
              "h-1.5 w-1.5 rounded-full " +
              (connState === "streaming"
                ? "bg-emerald-500"
                : connState === "error"
                  ? "bg-rose-500"
                  : "animate-pulse bg-amber-500")
            }
          />
          {connLabel}
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            title={isFullscreen ? "退出全屏" : "全屏显示（自动切到高清）"}
            onClick={toggleFullscreen}
            className="inline-flex items-center gap-1 rounded-md border border-black/10 px-2 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.04]"
          >
            {isFullscreen ? <FullscreenExitIcon size={13} /> : <FullscreenIcon size={13} />}
            <span>{isFullscreen ? "退出全屏" : "全屏"}</span>
          </button>
          <button
            type="button"
            onClick={() => void toggleTakeover()}
            disabled={!capability.canInput || takeoverBusy || (selfDesktopView && !takeover)}
            title={takeover ? undefined : takeoverBlockedReason}
            className={
              "rounded-md px-2.5 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 " +
              (takeover
                ? "bg-rose-500 text-white hover:bg-rose-600"
                : "bg-zinc-900 text-white hover:bg-zinc-700")
            }
          >
            {takeover ? "释放接管" : takeoverBusy ? "处理中…" : "接管桌面"}
          </button>
        </span>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-black/[0.06] bg-zinc-50 px-3 py-1.5 text-[11px] text-zinc-500">
        <span>
          {capability.targetLabel ?? "桌面"} · {MODE_LABEL[capability.mode] ?? capability.mode}
        </span>
        {stats.width > 0 ? (
          <span>
            {stats.width}×{stats.height}
          </span>
        ) : null}
        {hasFrame ? (
          <span>
            {activeCodec === "h264"
              ? "H.264"
              : activeCodec === "vp8"
                ? "VP8"
                : activeCodec === "png"
                  ? "PNG"
                  : "JPEG"}
          </span>
        ) : null}
        {stats.fps > 0 ? (
          <span>{stats.fps} fps</span>
        ) : hasFrame && connState === "streaming" ? (
          <span>画面已同步</span>
        ) : null}
        <span className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1 text-zinc-500">
            画质
            <select
              value={qualityId}
              onChange={(event) => {
                qualityBeforeFullscreenRef.current = null;
                setQualityId(event.target.value as QualityId);
                if (takeoverRef.current) window.setTimeout(() => focusInput(), 0);
              }}
              onBlur={(event) => {
                // 选择画质后把键盘焦点还给隐藏输入框（含「选了同一项」没触发 change 的情况）；
                // 但用户点去本地面板外（如聊天输入框）时不要抢回焦点。
                if (!takeoverRef.current) return;
                const next = event.relatedTarget as Node | null;
                if (next && rootRef.current && !rootRef.current.contains(next)) return;
                window.setTimeout(() => focusInput(), 0);
              }}
              className="rounded border border-black/10 bg-white px-1 py-0.5 text-[11px] text-zinc-700"
            >
              {QUALITY_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={retry}
            className="text-[11px] text-zinc-500 underline-offset-2 hover:text-zinc-800 hover:underline"
          >
            重新检测
          </button>
        </span>
      </div>

      {!capability.canInput && capability.reason ? (
        <div className="shrink-0 border-b border-amber-500/20 bg-amber-500/10 px-3 py-1.5 text-[11px] leading-4 text-amber-800">
          {capability.reason}
        </div>
      ) : selfDesktopView && capability.canInput ? (
        <div className="shrink-0 border-b border-sky-500/20 bg-sky-500/10 px-3 py-1.5 text-[11px] leading-4 text-sky-800">
          正在实时查看本机桌面；直接操作当前桌面即可。如需在面板中接管，请从另一台设备打开本页，或切换到远端 SSH Linux 桌面工作区。
        </div>
      ) : null}

      {takeover ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-500/20 bg-rose-500/95 px-3 py-1.5 text-[11px] text-white">
          <span>接管中 · 鼠标、键盘和滚轮输入会发送到目标桌面</span>
          <span className="shrink-0 text-white/80">
            {expiresAt
              ? new Date(expiresAt).toLocaleTimeString("zh-CN", {
                  hour: "2-digit",
                  minute: "2-digit",
                }) + " 到期"
              : ""}
          </span>
        </div>
      ) : null}

      {streamError ? (
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-rose-500/20 bg-rose-500/10 px-3 py-1.5 text-[11px] leading-4 text-rose-700">
          <span className="break-words">{streamError}</span>
          <button
            type="button"
            onClick={() => setStreamError(null)}
            className="shrink-0 leading-none text-rose-500 hover:text-rose-700"
            aria-label="关闭错误提示"
          >
            ×
          </button>
        </div>
      ) : null}

      {pendingRemoteClipboard ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-sky-500/20 bg-sky-500/10 px-3 py-1.5 text-[11px] leading-4 text-sky-800">
          <span className="break-words">
            远端剪贴板已更新（{pendingRemoteClipboard.length} 字符），点击同步到本机
          </span>
          <button
            type="button"
            onClick={() => {
              const text = pendingRemoteClipboard;
              if (!text) return;
              const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
              if (!clipboard?.writeText) return;
              clipboard
                .writeText(text)
                .then(() => setPendingRemoteClipboard(null))
                .catch(() => undefined);
            }}
            className="shrink-0 rounded border border-sky-500/30 bg-white/70 px-2 py-0.5 text-[11px] text-sky-900 hover:bg-white"
          >
            同步到本机
          </button>
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className={
          "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#0f1115] p-2 outline-none " +
          (takeover ? "cursor-none" : "")
        }
        style={{
          backgroundImage:
            "radial-gradient(rgba(255,255,255,0.055) 1px, transparent 1px)",
          backgroundSize: "16px 16px",
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
      >
        <canvas
          ref={canvasRef}
          aria-label="目标桌面实时画面"
          className={
            "block max-h-full max-w-full select-none rounded-md bg-black shadow-2xl ring-1 ring-white/10 " +
            (hasFrame ? "" : "hidden")
          }
        />
        <textarea
          ref={inputRef}
          aria-label="远程桌面键盘输入"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          defaultValue=""
          onFocus={() => setInputFocused(true)}
          onBlur={() => {
            setInputFocused(false);
            releaseAllInputs();
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            if (takeoverRef.current && event.data) sendTextWithNewlines(event.data);
            if (inputRef.current) inputRef.current.value = "";
          }}
          onPaste={handlePaste}
          style={{ left: 0, top: 0 }}
          className="pointer-events-none absolute h-px w-px resize-none border-0 bg-transparent p-0 text-transparent opacity-0 outline-none"
        />
        {!hasFrame ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-[12px] text-zinc-400">
            {connState === "error" ? (
              <span>画面连接失败，请查看上方错误信息或重新检测</span>
            ) : (
              <>
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-700 border-t-zinc-300" />
                <span>{connState === "reconnecting" ? "连接已断开，正在重连…" : "正在连接桌面…"}</span>
              </>
            )}
          </div>
        ) : connState === "reconnecting" ? (
          <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
            <span className="rounded-full bg-black/75 px-2.5 py-1 text-[11px] text-white shadow">
              连接已断开，正在重连…
            </span>
          </div>
        ) : null}
        {takeover && !inputFocused ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <span className="rounded-full bg-black/75 px-2.5 py-1 text-[11px] text-white shadow">
              点击画面启用键盘输入
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
