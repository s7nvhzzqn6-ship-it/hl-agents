/**
 * 语音通话功能出口。
 *
 * - `useVoiceCall(options)`：底层 WebRTC/AudioWorklet + WebSocket 会话 hook（挂载即发起通话）；
 * - `<VoiceCallOverlay ... />`：全屏通话界面（Portal 到 body），包含连接/通话状态、转写、
 *   工具进度、静音/打断/挂断/重试、权限与错误提示；
 * - 纯函数辅助（VAD、转写合并等）也在此导出，便于测试与复用。
 */
export { VoiceCallOverlay, type VoiceCallOverlayProps } from "./voice-call-overlay.tsx";
export { useVoiceCall } from "./use-voice-call.ts";
export type {
  VoiceCallController,
  VoiceCallOptions,
  VoiceCallPhase,
  VoiceTranscriptItem,
  VoiceToolItem,
} from "./voice-types.ts";
export { applyToolMessage, applyTranscriptMessage, markAssistantInterruptedInItems } from "./voice-transcript.ts";
export { processCaptureFrame } from "./voice-capture.ts";
export { isPcmMime, voiceWsUrl } from "./voice-runtime.ts";
