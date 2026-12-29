import { useCallback, useEffect, useRef, useState } from "react";
import type {
  VoiceCallEngine,
  VoiceCallState,
  VoiceClientMessage,
  VoiceServerMessage,
} from "@hl/contracts";
import { processCaptureFrame } from "./voice-capture.ts";
import { useVoiceAudioResume, useVoiceMediaSession } from "./use-voice-lifecycle.ts";
import { connectVoiceSession } from "./voice-session.ts";
import {
  isPcmMime,
  releaseScreenWakeLock,
  requestScreenWakeLock,
} from "./voice-runtime.ts";
import {
  applyToolMessage,
  applyTranscriptMessage,
  markAssistantInterruptedInItems,
} from "./voice-transcript.ts";
import type {
  AudioMeta,
  PlaybackStats,
  VadState,
  VoiceCallController,
  VoiceCallOptions,
  VoiceCallPhase,
  WakeLockSentinelLike,
} from "./voice-types.ts";

export type {
  VoiceCallController,
  VoiceCallOptions,
  VoiceCallPhase,
  VoiceTranscriptItem,
  VoiceToolItem,
} from "./voice-types.ts";

const EMPTY_VAD: VadState = {
  active: false,
  duration: 0,
  silence: 0,
  started: false,
  hadSpeech: false,
};

/**
 * 语音通话核心 hook：管理 WebSocket 信令、麦克风采集/播放（AudioWorklet）、
 * 服务端状态同步、VAD 打断、屏幕常亮与媒体会话信息。
 * 组件挂载时自动发起通话，卸载或调用 hangup 时完整清理音频与连接资源。
 */
export function useVoiceCall(options: VoiceCallOptions): VoiceCallController {
  const { botId, botName, settings } = options;
  const [phase, setPhase] = useState<VoiceCallPhase>("connecting");
  const [callState, setCallState] = useState<VoiceCallState>("connecting");
  const [engine, setEngine] = useState<VoiceCallEngine | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [items, setItems] = useState<VoiceCallController["items"]>([]);
  const [tools, setTools] = useState<VoiceCallController["tools"]>([]);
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
  const vadRef = useRef<VadState>({ ...EMPTY_VAD });
  const lastLevelAtRef = useRef(0);
  const itemSeqRef = useRef(0);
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

  const sendJsonBinary = useCallback((pcm: ArrayBuffer): void => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(pcm);
    } catch {
      // ignore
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
      setItems((previous) =>
        applyTranscriptMessage(
          previous,
          message,
          () => `${message.role}-${itemSeqRef.current++}`,
        ),
      );
    },
    [],
  );

  const markAssistantInterrupted = useCallback((): void => {
    setItems(markAssistantInterruptedInItems);
  }, []);

  const applyTool = useCallback(
    (message: Extract<VoiceServerMessage, { type: "tool" }>): void => {
      setTools((previous) => applyToolMessage(previous, message));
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
            if (scheduledSourcesRef.current.size === 0) setPlaybackActiveSafe(false);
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
        if (message.epoch < epochRef.current) return;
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

  const handleBinary = useCallback((buffer: ArrayBuffer): void => {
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
  }, []);

  const releaseWakeLock = useCallback((): void => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    releaseScreenWakeLock(sentinel);
  }, []);

  // iPhone 上通话期间保持屏幕常亮（Safari 16.4+；低电量模式或不可见页面可能被拒绝）
  const acquireWakeLock = useCallback(async (): Promise<void> => {
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    const sentinel = await requestScreenWakeLock();
    if (!sentinel) return;
    sentinel.addEventListener?.("release", () => {
      if (wakeLockRef.current === sentinel) wakeLockRef.current = null;
    });
    wakeLockRef.current = sentinel;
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
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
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
          if (mountedRef.current) setError({ code: message.code, message: message.message });
          if (!message.recoverable) setPhaseSafe("error");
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
      if (data.type !== "capture") return;
      const pcm = data.pcm as ArrayBuffer | undefined;
      if (!pcm) return;
      const frameMs = typeof data.frameMs === "number" ? data.frameMs : 40;
      const rms = typeof data.rms === "number" ? data.rms : 0;
      const now = performance.now();
      if (now - lastLevelAtRef.current > 80) {
        lastLevelAtRef.current = now;
        if (mountedRef.current) setLevel(Math.min(1, rms * 9));
      }
      const outcome = processCaptureFrame({
        pcm,
        frameMs,
        rms,
        phase: phaseRef.current,
        ready: Boolean(readyRef.current),
        muted: mutedRef.current,
        callState: callStateRef.current,
        playbackActive: playbackActiveRef.current,
        vad: settingsRef.current?.vad,
        state: vadRef.current,
        noiseFloor: noiseFloorRef.current,
        epoch: epochRef.current,
        playedMs: latestStatsRef.current.playedMs,
      });
      vadRef.current = outcome.state;
      noiseFloorRef.current = outcome.noiseFloor;
      if (!outcome.sendPcm) return;
      sendJsonBinary(pcm);
      if (outcome.flushPlayback) flushPlayback();
      if (outcome.markAssistantInterrupted) markAssistantInterrupted();
      for (const message of outcome.messages) sendJson(message);
      if (outcome.resetPlayed) {
        try {
          workletRef.current?.port.postMessage({ type: "resetPlayed" });
        } catch {
          // ignore
        }
        if (outcome.resetStats) {
          latestStatsRef.current = { playedMs: 0, queuedMs: 0, active: false };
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
    noiseFloorRef.current = 0.01;
    vadRef.current = { ...EMPTY_VAD };

    await connectVoiceSession({
      botId,
      wsRef,
      audioCtxRef,
      streamRef,
      mediaSourceRef,
      workletRef,
      workletHandlerRef,
      phaseRef,
      settingsRef,
      mountedRef,
      closedByUserRef,
      readyTimerRef,
      sendJson,
      handleServerMessage,
      handleBinary,
      teardownMedia,
      acquireWakeLock,
      setError,
      setPhaseSafe,
      setCallStateSafe,
      setAudioInterrupted,
    });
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

  const { resumeAudio } = useVoiceAudioResume({
    audioCtxRef,
    mountedRef,
    acquireWakeLock,
    setAudioInterrupted,
  });
  useVoiceMediaSession(phase, botName);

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
