import { useCallback, useEffect, useRef, useState } from "react";
import type {
  VoiceCallEngine,
  VoiceCallState,
  VoiceClientMessage,
  VoiceServerMessage,
  VoiceSettingsView,
} from "@hl/contracts";
import voiceWorkletUrl from "./voice-worklet.js?url";

export type VoiceCallPhase = "connecting" | "active" | "ended" | "error";

export interface VoiceTranscriptItem {
  id: string;
  role: "user" | "assistant";
  text: string;
  final: boolean;
  interrupted?: boolean;
  turnId?: string;
}

export interface VoiceToolItem {
  name: string;
  status: "running" | "done" | "error";
  detail?: string;
  updatedAt: number;
}

interface PlaybackStats {
  playedMs: number;
  queuedMs: number;
  active: boolean;
}

interface AudioMeta {
  id: string;
  epoch: number;
  mime: string;
  sampleRate?: number;
  final: boolean;
}

interface VadState {
  active: boolean;
  duration: number;
  silence: number;
  started: boolean;
  hadSpeech: boolean;
}

interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
}

type WakeLockNavigator = Navigator & {
  wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
};

export interface VoiceCallController {
  phase: VoiceCallPhase;
  callState: VoiceCallState;
  engine: VoiceCallEngine | null;
  error: { code: string; message: string } | null;
  items: VoiceTranscriptItem[];
  tools: VoiceToolItem[];
  muted: boolean;
  elapsedSec: number;
  level: number;
  playbackActive: boolean;
  audioInterrupted: boolean;
  toggleMute(): void;
  interrupt(): void;
  hangup(): void;
  retry(): void;
  resumeAudio(): void;
}

function voiceWsUrl(botId: string): string {
  const url = new URL("/api/voice/call/ws", window.location.href);
  url.searchParams.set("botId", botId);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function isPcmMime(mime: string): boolean {
  return mime.toLowerCase().includes("pcm");
}

export function useVoiceCall(options: {
  botId: string;
  botName: string;
  settings: VoiceSettingsView | null;
}): VoiceCallController {
  const { botId, botName, settings } = options;
  const [phase, setPhase] = useState<VoiceCallPhase>("connecting");
  const [callState, setCallState] = useState<VoiceCallState>("connecting");
  const [engine, setEngine] = useState<VoiceCallEngine | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [items, setItems] = useState<VoiceTranscriptItem[]>([]);
  const [tools, setTools] = useState<VoiceToolItem[]>([]);
  const [muted, setMuted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [level, setLevel] = useState(0);
  const [playbackActive, setPlaybackActive] = useState(false);
  const [audioInterrupted, setAudioInterrupted] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const mediaSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const readyRef = useRef<Extract<VoiceServerMessage, { type: "ready" }> | null>(null);
  const phaseRef = useRef<VoiceCallPhase>("connecting");
  const callStateRef = useRef<VoiceCallState>("connecting");
  const mutedRef = useRef(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const mountedRef = useRef(true);
  const startTimeRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const epochRef = useRef(0);
  const audioMetaRef = useRef<AudioMeta | null>(null);
  const audioChunksRef = useRef(new Map<string, Uint8Array[]>());
  const scheduledSourcesRef = useRef(new Set<AudioBufferSourceNode>());
  const nextPlayStartRef = useRef(0);
  const playbackActiveRef = useRef(false);
  const latestStatsRef = useRef<PlaybackStats>({ playedMs: 0, queuedMs: 0, active: false });
  const noiseFloorRef = useRef(0.01);
  const vadRef = useRef<VadState>({
    active: false,
    duration: 0,
    silence: 0,
    started: false,
    hadSpeech: false,
  });
  const lastLevelAtRef = useRef(0);
  const itemSeqRef = useRef(0);
  const assistantDraftRef = useRef(false);
  const closedByUserRef = useRef(false);
  const readyTimerRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);

  const setPhaseSafe = (next: VoiceCallPhase): void => {
    phaseRef.current = next;
    if (mountedRef.current) setPhase(next);
  };
  const setCallStateSafe = (next: VoiceCallState): void => {
    callStateRef.current = next;
    if (mountedRef.current) setCallState(next);
  };
  const setPlaybackActiveSafe = (active: boolean): void => {
    playbackActiveRef.current = active;
    if (mountedRef.current) setPlaybackActive(active);
  };

  const sendJson = useCallback((message: VoiceClientMessage): void => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 连接可能正在关闭
    }
  }, []);

  const stopScheduledSources = useCallback((): void => {
    for (const source of scheduledSourcesRef.current) {
      try {
        source.stop();
      } catch {
        // 已经结束
      }
    }
    scheduledSourcesRef.current.clear();
    nextPlayStartRef.current = 0;
  }, []);

  const flushPlayback = useCallback((): void => {
    stopScheduledSources();
    try {
      workletRef.current?.port.postMessage({ type: "flush" });
    } catch {
      // ignore
    }
    audioChunksRef.current.clear();
    audioMetaRef.current = null;
    latestStatsRef.current = { playedMs: 0, queuedMs: 0, active: false };
    setPlaybackActiveSafe(false);
  }, [stopScheduledSources]);

  const applyTranscript = useCallback(
    (message: Extract<VoiceServerMessage, { type: "transcript" }>): void => {
      const role = message.role;
      const finalText = message.final?.trim();
      const delta = message.delta ?? "";
      setItems((previous) => {
        const next = [...previous];
        let lastIndex = -1;
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i]!.role === role) {
            lastIndex = i;
            break;
          }
        }
        if (message.final !== undefined) {
          const text = finalText ?? "";
          if (lastIndex >= 0 && !next[lastIndex]!.final) {
            next[lastIndex] = {
              ...next[lastIndex]!,
              text: text || next[lastIndex]!.text,
              final: true,
              ...(message.interrupted ? { interrupted: true } : {}),
              ...(message.turnId ? { turnId: message.turnId } : {}),
            };
            return next;
          }
          if (
            lastIndex >= 0 &&
            next[lastIndex]!.final &&
            next[lastIndex]!.text.trim() === text.trim()
          ) {
            next[lastIndex] = {
              ...next[lastIndex]!,
              ...(message.interrupted ? { interrupted: true } : {}),
              ...(message.turnId ? { turnId: message.turnId } : {}),
            };
            return next;
          }
          if (!text && lastIndex >= 0 && next[lastIndex]!.role === role && !next[lastIndex]!.final) {
            next[lastIndex] = { ...next[lastIndex]!, final: true };
            return next;
          }
          if (!text) return previous;
          next.push({
            id: `${role}-${itemSeqRef.current++}`,
            role,
            text,
            final: true,
            ...(message.interrupted ? { interrupted: true } : {}),
            ...(message.turnId ? { turnId: message.turnId } : {}),
          });
          return next;
        }
        if (!delta) return previous;
        if (lastIndex >= 0 && !next[lastIndex]!.final) {
          next[lastIndex] = {
            ...next[lastIndex]!,
            text: next[lastIndex]!.text + delta,
          };
          return next;
        }
        next.push({
          id: `${role}-${itemSeqRef.current++}`,
          role,
          text: delta,
          final: false,
        });
        return next;
      });
      if (role === "assistant" && delta) assistantDraftRef.current = true;
    },
    [],
  );

  const markAssistantInterrupted = useCallback((): void => {
    setItems((previous) => {
      for (let i = previous.length - 1; i >= 0; i -= 1) {
        const item = previous[i]!;
        if (item.role === "assistant" && !item.final) {
          const next = [...previous];
          next[i] = { ...item, final: true, interrupted: true };
          return next;
        }
      }
      return previous;
    });
  }, []);

  const applyTool = useCallback(
    (message: Extract<VoiceServerMessage, { type: "tool" }>): void => {
      setTools((previous) => {
        const next = [...previous];
        const index = next.findIndex(
          (item) => item.name === message.name && item.status === "running",
        );
        const entry: VoiceToolItem = {
          name: message.name,
          status: message.status,
          ...(message.detail ? { detail: message.detail } : {}),
          updatedAt: Date.now(),
        };
        if (index >= 0) {
          next[index] = { ...next[index]!, ...entry };
          return next;
        }
        if (message.status === "done" || message.status === "error") {
          for (let i = next.length - 1; i >= 0; i -= 1) {
            if (next[i]!.name === message.name) {
              next[i] = { ...next[i]!, ...entry };
              return next;
            }
          }
        }
        next.push(entry);
        return next;
      });
    },
    [],
  );

  const scheduleDecodedAudio = useCallback(
    (chunks: Uint8Array[], mime: string): void => {
      const ctx = audioCtxRef.current;
      if (!ctx) return;
      let total = 0;
      for (const chunk of chunks) total += chunk.length;
      if (total === 0) return;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      const buffer = merged.buffer.slice(0);
      ctx
        .decodeAudioData(buffer)
        .then((decoded) => {
          if (!mountedRef.current || phaseRef.current !== "active") return;
          const source = ctx.createBufferSource();
          source.buffer = decoded;
          source.connect(ctx.destination);
          const startAt = Math.max(ctx.currentTime, nextPlayStartRef.current);
          source.start(startAt);
          nextPlayStartRef.current = startAt + decoded.duration;
          scheduledSourcesRef.current.add(source);
          setPlaybackActiveSafe(true);
          source.onended = () => {
            scheduledSourcesRef.current.delete(source);
            if (scheduledSourcesRef.current.size === 0) {
              setPlaybackActiveSafe(false);
            }
          };
        })
        .catch((caught) => {
          if (!mountedRef.current) return;
          setError({
            code: "AUDIO_DECODE",
            message: `音频解码失败（${mime}）：${caught instanceof Error ? caught.message : String(caught)}`,
          });
        });
    },
    [],
  );

  const handleAudioMeta = useCallback(
    (message: Extract<VoiceServerMessage, { type: "audio" }>): void => {
      if (message.epoch !== undefined) {
        if (message.epoch < epochRef.current) {
          return;
        }
        epochRef.current = message.epoch;
      }
      const meta: AudioMeta = {
        id: message.id,
        epoch: message.epoch,
        mime: message.mime,
        ...(message.sampleRate !== undefined ? { sampleRate: message.sampleRate } : {}),
        final: Boolean(message.final),
      };
      audioMetaRef.current = meta;
      if (meta.final && !isPcmMime(meta.mime)) {
        const chunks = audioChunksRef.current.get(meta.id) ?? [];
        audioChunksRef.current.delete(meta.id);
        if (chunks.length > 0) scheduleDecodedAudio(chunks, meta.mime);
      }
    },
    [scheduleDecodedAudio],
  );

  const handleBinary = useCallback(
    (buffer: ArrayBuffer): void => {
      const meta = audioMetaRef.current;
      if (!meta) return;
      if (meta.epoch !== epochRef.current) return;
      if (isPcmMime(meta.mime)) {
        const worklet = workletRef.current;
        if (!worklet) return;
        const sampleRate = meta.sampleRate ?? readyRef.current?.outputSampleRate ?? 24000;
        worklet.port.postMessage({ type: "play", pcm: buffer, sampleRate }, [buffer]);
        if (!playbackActiveRef.current) setPlaybackActiveSafe(true);
      } else {
        const list = audioChunksRef.current.get(meta.id) ?? [];
        list.push(new Uint8Array(buffer));
        audioChunksRef.current.set(meta.id, list);
      }
    },
    [],
  );

  const releaseWakeLock = useCallback((): void => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) {
      try {
        void sentinel.release().catch(() => undefined);
      } catch {
        // 忽略释放失败
      }
    }
  }, []);

  // iPhone 上通话期间保持屏幕常亮（Safari 16.4+；低电量模式或不可见页面可能被拒绝）
  const acquireWakeLock = useCallback(async (): Promise<void> => {
    if (typeof navigator === "undefined" || typeof document === "undefined") return;
    if (document.visibilityState !== "visible") return;
    const nav = navigator as WakeLockNavigator;
    if (!nav.wakeLock) return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    try {
      const sentinel = await nav.wakeLock.request("screen");
      sentinel.addEventListener?.("release", () => {
        if (wakeLockRef.current === sentinel) wakeLockRef.current = null;
      });
      wakeLockRef.current = sentinel;
    } catch {
      // 系统可能因低电量等策略拒绝，不影响通话
    }
  }, []);

  const teardownMedia = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (readyTimerRef.current !== null) {
      window.clearTimeout(readyTimerRef.current);
      readyTimerRef.current = null;
    }
    stopScheduledSources();
    try {
      workletRef.current?.port.postMessage({ type: "flush" });
      workletRef.current?.disconnect();
    } catch {
      // ignore
    }
    workletRef.current = null;
    try {
      mediaSourceRef.current?.disconnect();
    } catch {
      // ignore
    }
    mediaSourceRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) {
      ctx.onstatechange = null;
      void ctx.close().catch(() => undefined);
    }
    releaseWakeLock();
    if (mountedRef.current) setAudioInterrupted(false);
    readyRef.current = null;
    audioMetaRef.current = null;
    audioChunksRef.current.clear();
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }
    setPlaybackActiveSafe(false);
  }, [stopScheduledSources, releaseWakeLock]);

  const handleServerMessage = useCallback(
    (message: VoiceServerMessage): void => {
      switch (message.type) {
        case "ready": {
          if (readyTimerRef.current !== null) {
            window.clearTimeout(readyTimerRef.current);
            readyTimerRef.current = null;
          }
          readyRef.current = message;
          epochRef.current = 0;
          audioMetaRef.current = null;
          audioChunksRef.current.clear();
          setEngine(message.engine);
          setPhaseSafe("active");
          setCallStateSafe("listening");
          startTimeRef.current = Date.now();
          setElapsedSec(0);
          if (timerRef.current !== null) window.clearInterval(timerRef.current);
          timerRef.current = window.setInterval(() => {
            if (!mountedRef.current || !startTimeRef.current) return;
            setElapsedSec(Math.floor((Date.now() - startTimeRef.current) / 1000));
          }, 1000);
          try {
            workletRef.current?.port.postMessage({
              type: "config",
              inputSampleRate: message.inputSampleRate,
              outputSampleRate: message.outputSampleRate,
              frameMs: 40,
            });
          } catch {
            // ignore
          }
          break;
        }
        case "state": {
          setCallStateSafe(message.state);
          if (message.state === "thinking" || message.state === "recognizing") {
            try {
              workletRef.current?.port.postMessage({ type: "resetPlayed" });
            } catch {
              // ignore
            }
            latestStatsRef.current = { playedMs: 0, queuedMs: 0, active: false };
          }
          break;
        }
        case "transcript":
          applyTranscript(message);
          break;
        case "tool":
          applyTool(message);
          break;
        case "audio":
          handleAudioMeta(message);
          break;
        case "speech_end": {
          if (message.epoch !== undefined) {
            epochRef.current = Math.max(epochRef.current, message.epoch);
          }
          audioMetaRef.current = null;
          break;
        }
        case "error": {
          if (mountedRef.current) {
            setError({ code: message.code, message: message.message });
          }
          if (!message.recoverable) {
            setPhaseSafe("error");
          }
          break;
        }
        case "ended": {
          setCallStateSafe("ended");
          setPhase((previous) => (previous === "error" ? "error" : "ended"));
          phaseRef.current = phaseRef.current === "error" ? "error" : "ended";
          teardownMedia();
          break;
        }
        default:
          break;
      }
    },
    [applyTool, applyTranscript, handleAudioMeta, teardownMedia],
  );

  const sendJsonBinary = useCallback((pcm: ArrayBuffer): void => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(pcm);
    } catch {
      // ignore
    }
  }, []);

  const handleWorkletMessage = useCallback(
    (event: MessageEvent): void => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "stats") {
        const stats: PlaybackStats = {
          playedMs: typeof data.playedMs === "number" ? data.playedMs : 0,
          queuedMs: typeof data.queuedMs === "number" ? data.queuedMs : 0,
          active: Boolean(data.active),
        };
        latestStatsRef.current = stats;
        const active = stats.active || scheduledSourcesRef.current.size > 0;
        if (active !== playbackActiveRef.current) setPlaybackActiveSafe(active);
        return;
      }
      if (data.type === "flushed") return;
      if (data.type === "capture") {
        const pcm = data.pcm as ArrayBuffer | undefined;
        if (!pcm) return;
        const frameMs = typeof data.frameMs === "number" ? data.frameMs : 40;
        const rms = typeof data.rms === "number" ? data.rms : 0;
        const now = performance.now();
        if (now - lastLevelAtRef.current > 80) {
          lastLevelAtRef.current = now;
          if (mountedRef.current) setLevel(Math.min(1, rms * 9));
        }
        if (phaseRef.current !== "active" || !readyRef.current) return;
        const vadState = vadRef.current;
        if (mutedRef.current) {
          vadState.active = false;
          vadState.duration = 0;
          vadState.silence = 0;
          vadState.started = false;
          return;
        }
        sendJsonBinary(pcm);
        const vad = settingsRef.current?.vad ?? { sensitivity: 0.5, silenceMs: 700, minSpeechMs: 260 };
        if (!vadState.active) {
          noiseFloorRef.current = Math.max(
            0.003,
            noiseFloorRef.current * 0.97 + rms * 0.03,
          );
        }
        const factor = 2.5 - Math.max(0, Math.min(1, vad.sensitivity)) * 1.5;
        const threshold = Math.max(0.012, noiseFloorRef.current * factor);
        const voiced = rms > threshold;
        if (voiced) {
          if (!vadState.active) {
            vadState.active = true;
            vadState.duration = 0;
            vadState.silence = 0;
            vadState.started = false;
            vadState.hadSpeech = false;
          }
          vadState.duration += frameMs;
          vadState.hadSpeech = true;
          if (!vadState.started && vadState.duration >= vad.minSpeechMs) {
            vadState.started = true;
            const botActive =
              callStateRef.current === "speaking" ||
              callStateRef.current === "thinking" ||
              callStateRef.current === "recognizing" ||
              playbackActiveRef.current;
            if (botActive) {
              flushPlayback();
              markAssistantInterrupted();
            }
            sendJson({
              type: "barge_in",
              epoch: epochRef.current,
              playedMs: botActive ? Math.round(latestStatsRef.current.playedMs) : 0,
            });
          }
        } else if (vadState.active) {
          vadState.silence += frameMs;
          if (vadState.silence >= vad.silenceMs) {
            if (vadState.hadSpeech && vadState.duration >= vad.minSpeechMs) {
              sendJson({ type: "utterance_end", epoch: epochRef.current });
              try {
                workletRef.current?.port.postMessage({ type: "resetPlayed" });
              } catch {
                // ignore
              }
              latestStatsRef.current = { playedMs: 0, queuedMs: 0, active: false };
            }
            vadState.active = false;
            vadState.duration = 0;
            vadState.silence = 0;
            vadState.started = false;
            vadState.hadSpeech = false;
          }
        }
      }
    },
    [flushPlayback, markAssistantInterrupted, sendJson, sendJsonBinary],
  );

  const workletHandlerRef = useRef(handleWorkletMessage);
  workletHandlerRef.current = handleWorkletMessage;

  const startCall = useCallback(async (): Promise<void> => {
    closedByUserRef.current = false;
    setError(null);
    setItems([]);
    setTools([]);
    setPhaseSafe("connecting");
    setCallStateSafe("connecting");
    setElapsedSec(0);
    setMuted(false);
    mutedRef.current = false;
    setPlaybackActiveSafe(false);
    if (mountedRef.current) setAudioInterrupted(false);
    epochRef.current = 0;
    itemSeqRef.current = 0;
    assistantDraftRef.current = false;
    noiseFloorRef.current = 0.01;
    vadRef.current = { active: false, duration: 0, silence: 0, started: false, hadSpeech: false };

    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof AudioContext === "undefined"
      ) {
        throw new Error(
          "当前环境无法使用麦克风/音频处理（需要安全上下文：localhost 或 HTTPS；局域网 HTTP 请配置 HTTPS）",
        );
      }
      if (!window.isSecureContext) {
        throw new Error("麦克风需要安全上下文：请通过 localhost 或 HTTPS 访问（局域网 HTTP 不可用）");
      }
      const ctx = new AudioContext({ latencyHint: "interactive" });
      audioCtxRef.current = ctx;
      await ctx.resume().catch(() => undefined);
      ctx.onstatechange = () => {
        if (audioCtxRef.current !== ctx || !mountedRef.current) return;
        const state = ctx.state as string;
        if (state === "running") setAudioInterrupted(false);
        else if (state === "interrupted" || state === "suspended") setAudioInterrupted(true);
      };
      if (!ctx.audioWorklet) {
        throw new Error("当前浏览器不支持 AudioWorklet，无法进行实时语音通话");
      }
      await ctx.audioWorklet.addModule(voiceWorkletUrl);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (closedByUserRef.current) {
        for (const track of stream.getTracks()) track.stop();
        await ctx.close().catch(() => undefined);
        return;
      }
      streamRef.current = stream;
      void acquireWakeLock();
      const source = ctx.createMediaStreamSource(stream);
      mediaSourceRef.current = source;
      const node = new AudioWorkletNode(ctx, "hl-voice-worklet", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
      });
      workletRef.current = node;
      node.port.onmessage = (event) => workletHandlerRef.current(event);
      source.connect(node);
      node.connect(ctx.destination);

      const ws = new WebSocket(voiceWsUrl(botId));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;
      readyTimerRef.current = window.setTimeout(() => {
        readyTimerRef.current = null;
        if (phaseRef.current === "connecting" && mountedRef.current) {
          setError({ code: "CONNECT_TIMEOUT", message: "连接语音服务超时，请检查 Host 是否在运行" });
          setPhaseSafe("error");
          teardownMedia();
        }
      }, 15_000);
      ws.onopen = () => {
        sendJson({ type: "start", ...(settingsRef.current?.engine ? { engine: settingsRef.current.engine } : {}) });
      };
      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          let parsed: VoiceServerMessage;
          try {
            parsed = JSON.parse(event.data) as VoiceServerMessage;
          } catch {
            return;
          }
          handleServerMessage(parsed);
        } else if (event.data instanceof ArrayBuffer) {
          handleBinary(event.data);
        }
      };
      ws.onerror = () => {
        if (phaseRef.current === "ended" || phaseRef.current === "error") return;
        if (mountedRef.current && phaseRef.current !== "active") {
          setError({ code: "WS_ERROR", message: "无法连接语音通话服务" });
          setPhaseSafe("error");
        }
      };
      ws.onclose = () => {
        if (closedByUserRef.current) return;
        if (phaseRef.current === "active") {
          setPhase((previous) => (previous === "active" ? "ended" : previous));
          phaseRef.current = "ended";
          setCallStateSafe("ended");
        }
        teardownMedia();
      };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      teardownMedia();
      if (!closedByUserRef.current) {
        setError({ code: "MIC_ERROR", message });
        setPhaseSafe("error");
      }
    }
  }, [botId, handleBinary, handleServerMessage, sendJson, teardownMedia, acquireWakeLock]);

  useEffect(() => {
    mountedRef.current = true;
    void startCall();
    return () => {
      mountedRef.current = false;
      closedByUserRef.current = true;
      teardownMedia();
    };
    // 仅在挂载时启动一次通话
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resumeAudio = useCallback((): void => {
    const ctx = audioCtxRef.current;
    if (ctx) {
      void ctx
        .resume()
        .catch(() => undefined)
        .finally(() => {
          if (audioCtxRef.current !== ctx || !mountedRef.current) return;
          if ((ctx.state as string) === "running") setAudioInterrupted(false);
        });
    }
    void acquireWakeLock();
  }, [acquireWakeLock]);

  // 切回前台时尝试恢复被系统挂起的 AudioContext，并重新申请屏幕常亮
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = (): void => {
      const ctx = audioCtxRef.current;
      if (!ctx || document.visibilityState !== "visible") return;
      if ((ctx.state as string) !== "running") setAudioInterrupted(true);
      void ctx
        .resume()
        .catch(() => undefined)
        .finally(() => {
          if (audioCtxRef.current !== ctx || !mountedRef.current) return;
          if ((ctx.state as string) === "running") setAudioInterrupted(false);
          else setAudioInterrupted(true);
        });
      void acquireWakeLock();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [acquireWakeLock]);

  // 锁屏/控制中心展示语音通话信息（MediaSession 在 iOS Safari 上支持有限，不支持时静默忽略）
  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      if (phase === "connecting" || phase === "active") {
        if (typeof MediaMetadata !== "undefined") {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: `与 ${botName} 语音通话`,
            artist: "hl 语音通话",
          });
        }
        navigator.mediaSession.playbackState = "playing";
      } else {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = "none";
      }
    } catch {
      // 忽略
    }
    return () => {
      try {
        if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
          navigator.mediaSession.metadata = null;
          navigator.mediaSession.playbackState = "none";
        }
      } catch {
        // 忽略
      }
    };
  }, [phase, botName]);

  const toggleMute = useCallback((): void => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    sendJson({ type: "mute", muted: next });
  }, [sendJson]);

  const interrupt = useCallback((): void => {
    flushPlayback();
    markAssistantInterrupted();
    sendJson({ type: "interrupt" });
  }, [flushPlayback, markAssistantInterrupted, sendJson]);

  const hangup = useCallback((): void => {
    closedByUserRef.current = true;
    sendJson({ type: "end" });
    setCallStateSafe("ended");
    setPhaseSafe("ended");
    teardownMedia();
  }, [sendJson, teardownMedia]);

  const retry = useCallback((): void => {
    teardownMedia();
    void startCall();
  }, [startCall, teardownMedia]);

  return {
    phase,
    callState,
    engine,
    error,
    items,
    tools,
    muted,
    elapsedSec,
    level,
    playbackActive,
    audioInterrupted,
    toggleMute,
    interrupt,
    hangup,
    retry,
    resumeAudio,
  };
}
