export {
  buildComputerSubAgentPrompt,
  COMPUTER_SUBAGENT_MAX_STEPS,
  COMPUTER_SUBAGENT_NO_PROGRESS_BATCHES,
  createComputerTaskTool,
  type ComputerSubAgentPromptOptions,
  type ComputerTaskStep,
  type ComputerTaskToolOptions,
} from "./subagent.ts";
export {
  createComputerTools,
  parseComputerActionLine,
  parseLocalComputerCommand,
  assessDanger,
  approveDangerKey,
  resetDangerState,
  type DangerAssessment,
  type DangerLevel,
  probeComputer,
  computerToolSummaries,
  type ComputerToolsOptions,
} from "./tools.ts";
export {
  createComputerBackend,
  getComputerBackend,
  resetComputerBackendForTest,
  ComputerError,
  actionToPs,
  executeComputerAction,
  resolveComputerVisualMode,
  type ComputerAction,
  type ComputerBackend,
  type ComputerInputControl,
  type ComputerVisualMode,
  type ComputerLiveConfig,
  type ComputerLiveFrame,
  type ComputerLiveStream,
  type ComputerLiveStreamHandlers,
  type ComputerScriptName,
  type GuardPayload,
  type PsResult,
  type RunPsOptions,
} from "./backend.ts";
export {
  clearComputerStop,
  computerPaths,
  defaultComputerStateDir,
  isComputerStopped,
  readComputerStopReason,
  readGuardState,
  requestComputerStop,
  type ComputerStopReason,
} from "./state.ts";
export {
  createRemoteLinuxBackend,
  createRemoteLinuxTransport,
  REMOTE_HELPER_DIR,
  REMOTE_HELPER_PATH,
  REMOTE_SHOTS_DIR,
  type RemoteLinuxBackendOptions,
  type RemoteLinuxTransport,
} from "./remote-linux.ts";
export {
  InputArbiter,
  LINUX_USER_MONITOR_PY,
  USER_INPUT_TAG,
  createWindowsInputMonitor,
  type UserInputDecision,
  type UserInputEvent,
} from "./input-monitor.ts";
export { LINUX_HELPER_PY } from "./linux-helper.ts";
export {
  OCR_HELPER_PY,
  getLocalOcr,
  resetLocalOcrForTest,
  type LocalOcrOptions,
  type LocalOcrRecognizer,
  type OcrLine,
  type OcrRecognition,
} from "./local-ocr.ts";
export {
  createLinuxLocalBackend,
  createMacLocalBackend,
  parseShotMeta,
  type LocalBackendOptions,
  type LocalCommandResult,
  type LocalCommandRunner,
} from "./platform-local.ts";
export { captureComputerFrame, computerInputPayload } from "./live.ts";
export {
  createLiveCommandMapper,
  createLiveFrameDecoder,
  encodeLiveFrameBinary,
  LIVE_FRAME_MAGIC,
  LIVE_WS_MAGIC,
  normalizeLiveConfig,
  type LiveCommandMapper,
} from "./live-stream.ts";
