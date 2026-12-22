import type {
  VoiceCallEngine,
  VoiceCallState,
  VoiceServerMessage,
} from "@hl/contracts";

/** 一次通话到客户端的下发通道（由 call-ws 提供背压与关闭处理）。 */
export interface VoiceSink {
  sendJson(message: VoiceServerMessage): void;
  sendAudio(data: Uint8Array): void;
  close(): void;
}

export interface VoiceBotProfile {
  id: string;
  name: string;
  soul: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface VoiceEngine {
  readonly engine: VoiceCallEngine;
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  start(): Promise<void>;
  handleAudio(pcm: Uint8Array): void;
  handleBargeIn(playedMs?: number): void;
  /** 手动打断按钮：停止当前播报/生成，不把用户这次操作当成新的语音输入 */
  handleInterrupt(): void;
  handleUtteranceEnd(): void;
  handleMute(muted: boolean): void;
  close(reason: string): void | Promise<void>;
}

export interface EngineDeps {
  sink: VoiceSink;
  emitState(state: VoiceCallState, detail?: string): void;
  emitError(code: string, message: string, recoverable?: boolean): void;
  onEnded(reason: string): void;
}
