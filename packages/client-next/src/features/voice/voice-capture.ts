import type { VoiceCallState, VoiceClientMessage } from "@hl/contracts";
import type { VadState, VoiceCallPhase } from "./voice-types.ts";

export interface CaptureFrameInput {
  pcm: ArrayBuffer;
  frameMs: number;
  rms: number;
  phase: VoiceCallPhase;
  ready: boolean;
  muted: boolean;
  callState: VoiceCallState;
  playbackActive: boolean;
  vad: { sensitivity: number; silenceMs: number; minSpeechMs: number } | undefined;
  state: VadState;
  noiseFloor: number;
  epoch: number;
  playedMs: number;
}

export interface CaptureFrameOutcome {
  state: VadState;
  noiseFloor: number;
  sendPcm: boolean;
  messages: VoiceClientMessage[];
  flushPlayback: boolean;
  markAssistantInterrupted: boolean;
  resetPlayed: boolean;
  resetStats: boolean;
}

const EMPTY_OUTCOME = (state: VadState, noiseFloor: number): CaptureFrameOutcome => ({
  state,
  noiseFloor,
  sendPcm: false,
  messages: [],
  flushPlayback: false,
  markAssistantInterrupted: false,
  resetPlayed: false,
  resetStats: false,
});

/**
 * 语音活动检测（VAD）与输入帧决策（纯函数，便于单测）。
 * 根据麦克风 RMS、噪声基线与设置灵敏度判断说话开始/结束，生成 barge_in / utterance_end 控制消息。
 */
export function processCaptureFrame(input: CaptureFrameInput): CaptureFrameOutcome {
  const next: VadState = { ...input.state };
  if (input.phase !== "active" || !input.ready) {
    return EMPTY_OUTCOME(next, input.noiseFloor);
  }
  if (input.muted) {
    next.active = false;
    next.duration = 0;
    next.silence = 0;
    next.started = false;
    return EMPTY_OUTCOME(next, input.noiseFloor);
  }

  let noiseFloor = input.noiseFloor;
  const vad = input.vad ?? { sensitivity: 0.5, silenceMs: 700, minSpeechMs: 260 };
  if (!next.active) {
    noiseFloor = Math.max(0.003, noiseFloor * 0.97 + input.rms * 0.03);
  }
  const factor = 2.5 - Math.max(0, Math.min(1, vad.sensitivity)) * 1.5;
  const threshold = Math.max(0.012, noiseFloor * factor);
  const voiced = input.rms > threshold;
  let flushPlayback = false;
  let markAssistantInterrupted = false;
  let resetPlayed = false;
  let resetStats = false;
  const messages: VoiceClientMessage[] = [];

  if (voiced) {
    if (!next.active) {
      next.active = true;
      next.duration = 0;
      next.silence = 0;
      next.started = false;
      next.hadSpeech = false;
    }
    next.duration += input.frameMs;
    next.hadSpeech = true;
    if (!next.started && next.duration >= vad.minSpeechMs) {
      next.started = true;
      const botActive =
        input.callState === "speaking" ||
        input.callState === "thinking" ||
        input.callState === "recognizing" ||
        input.playbackActive;
      if (botActive) {
        flushPlayback = true;
        markAssistantInterrupted = true;
      }
      messages.push({
        type: "barge_in",
        epoch: input.epoch,
        playedMs: botActive ? Math.round(input.playedMs) : 0,
      });
    }
  } else if (next.active) {
    next.silence += input.frameMs;
    if (next.silence >= vad.silenceMs) {
      if (next.hadSpeech && next.duration >= vad.minSpeechMs) {
        messages.push({ type: "utterance_end", epoch: input.epoch });
        resetPlayed = true;
        resetStats = true;
      }
      next.active = false;
      next.duration = 0;
      next.silence = 0;
      next.started = false;
      next.hadSpeech = false;
    }
  }

  return {
    state: next,
    noiseFloor,
    sendPcm: true,
    messages,
    flushPlayback,
    markAssistantInterrupted,
    resetPlayed,
    resetStats,
  };
}
