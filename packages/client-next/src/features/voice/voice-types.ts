import type {
  VoiceCallEngine,
  VoiceCallState,
  VoiceSettingsView,
} from "@hl/contracts";

/** 通话会话所处的大阶段：连接中 / 已就绪 / 已结束 / 出错。 */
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

export interface PlaybackStats {
  playedMs: number;
  queuedMs: number;
  active: boolean;
}

export interface AudioMeta {
  id: string;
  epoch: number;
  mime: string;
  sampleRate?: number;
  final: boolean;
}

export interface VadState {
  active: boolean;
  duration: number;
  silence: number;
  started: boolean;
  hadSpeech: boolean;
}

export interface WakeLockSentinelLike {
  released: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
}

export type WakeLockNavigator = Navigator & {
  wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
};

export interface VoiceCallOptions {
  botId: string;
  botName: string;
  settings: VoiceSettingsView | null;
}

/**
 * `useVoiceCall` 的返回值与操作接口。
 * 挂载 hook 即发起一次通话；卸载会自动清理 WebSocket / 麦克风 / 音频节点。
 */
export interface VoiceCallController {
  phase: VoiceCallPhase;
  callState: VoiceCallState;
  engine: VoiceCallEngine | null;
  error: { code: string; message: string } | null;
  items: VoiceTranscriptItem[];
  tools: VoiceToolItem[];
  muted: boolean;
  elapsedSec: number;
  /** 当前麦克风输入电平（0..1），用于驱动界面波形/进度条。 */
  level: number;
  playbackActive: boolean;
  /** 系统来电/切后台导致 AudioContext 被挂起，可调用 resumeAudio 恢复。 */
  audioInterrupted: boolean;
  toggleMute(): void;
  interrupt(): void;
  hangup(): void;
  retry(): void;
  resumeAudio(): void;
}
