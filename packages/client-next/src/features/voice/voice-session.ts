import type {
  VoiceCallState,
  VoiceClientMessage,
  VoiceServerMessage,
  VoiceSettingsView,
} from "@hl/contracts";
import voiceWorkletUrl from "./voice-worklet.js?url";
import { openHostWebSocket } from "../../core/index.ts";
import {
  describeMediaAccessError,
  requestMediaAccess,
} from "../../ui/overlays/media-permissions.ts";
import { voiceWsUrl } from "./voice-runtime.ts";
import type { VoiceCallPhase } from "./voice-types.ts";

/** 轻量 ref 容器类型，避免依赖 React 内部 RefObject 定义。 */
export interface RefBox<T> {
  current: T;
}

export interface ConnectVoiceSessionContext {
  botId: string;
  wsRef: RefBox<WebSocket | null>;
  audioCtxRef: RefBox<AudioContext | null>;
  streamRef: RefBox<MediaStream | null>;
  mediaSourceRef: RefBox<MediaStreamAudioSourceNode | null>;
  workletRef: RefBox<AudioWorkletNode | null>;
  workletHandlerRef: RefBox<(event: MessageEvent) => void>;
  phaseRef: RefBox<VoiceCallPhase>;
  settingsRef: RefBox<VoiceSettingsView | null>;
  mountedRef: RefBox<boolean>;
  closedByUserRef: RefBox<boolean>;
  readyTimerRef: RefBox<number | null>;
  sendJson: (message: VoiceClientMessage) => void;
  handleServerMessage: (message: VoiceServerMessage) => void;
  handleBinary: (buffer: ArrayBuffer) => void;
  teardownMedia: () => void;
  acquireWakeLock: () => Promise<void>;
  setError: (error: { code: string; message: string } | null) => void;
  setPhaseSafe: (next: VoiceCallPhase) => void;
  setCallStateSafe: (next: VoiceCallState) => void;
  setAudioInterrupted: (interrupted: boolean) => void;
}

/**
 * 建立一次语音通话的底层媒体管线与 WebSocket 连接：
 * AudioContext -> AudioWorklet -> 麦克风流 -> WS；失败时设置错误并清理。
 * 状态重置与重试编排由 `useVoiceCall` 负责。
 */
export async function connectVoiceSession(ctx: ConnectVoiceSessionContext): Promise<void> {
  const {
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
  } = ctx;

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
    const audioCtx = new AudioContext({ latencyHint: "interactive" });
    audioCtxRef.current = audioCtx;
    await audioCtx.resume().catch(() => undefined);
    const onStateChange = (): void => {
      if (audioCtxRef.current !== audioCtx || !mountedRef.current) return;
      const state = audioCtx.state as string;
      if (state === "running") setAudioInterrupted(false);
      else if (state === "interrupted" || state === "suspended") setAudioInterrupted(true);
    };
    audioCtx.onstatechange = onStateChange;
    if (!audioCtx.audioWorklet) {
      throw new Error("当前浏览器不支持 AudioWorklet，无法进行实时语音通话");
    }
    await audioCtx.audioWorklet.addModule(voiceWorkletUrl);
    const micAccess = await requestMediaAccess("microphone");
    if (closedByUserRef.current) {
      teardownMedia();
      return;
    }
    if (!micAccess.granted) {
      const systemDenied =
        micAccess.status === "denied" || micAccess.status === "restricted";
      const denied = new Error(
        systemDenied ? "Permission denied by system" : "Permission denied",
      );
      denied.name = "NotAllowedError";
      throw denied;
    }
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
      await audioCtx.close().catch(() => undefined);
      return;
    }
    streamRef.current = stream;
    void acquireWakeLock();
    const source = audioCtx.createMediaStreamSource(stream);
    mediaSourceRef.current = source;
    const node = new AudioWorkletNode(audioCtx, "hl-voice-worklet", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
    });
    workletRef.current = node;
    node.port.onmessage = (event) => workletHandlerRef.current(event);
    source.connect(node);
    node.connect(audioCtx.destination);

    const ws = openHostWebSocket(voiceWsUrl(botId));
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
      sendJson({
        type: "start",
        ...(settingsRef.current?.engine ? { engine: settingsRef.current.engine } : {}),
      });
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
        setPhaseSafe("ended");
        setCallStateSafe("ended");
      }
      teardownMedia();
    };
  } catch (caught) {
    const info = describeMediaAccessError(caught, "microphone");
    teardownMedia();
    if (!closedByUserRef.current) {
      setError({ code: info.code, message: info.message });
      setPhaseSafe("error");
    }
  }
}
