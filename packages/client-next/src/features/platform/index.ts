/**
 * 平台能力出口：桌面壳桥接、悬浮窗、PWA 运行时（推送/更新/安装/通知）、调试捕获。
 * 均为纯客户端模块，不依赖旧 `packages/client/src/ui`。
 */
export {
  desktopBridge,
  desktopScreenshotBridge,
  type DesktopScreenshotBridge,
  type DesktopScreenshotPayload,
} from "./desktop-bridge.ts";
export type {
  BrowserBounds,
  BrowserBridge,
  BrowserState,
  BrowserTabView,
  DesktopBridge,
} from "./desktop-bridge.ts";
export { DesktopOverlay } from "./DesktopOverlay.tsx";
export { ScreenshotOverlayApp } from "./ScreenshotOverlayApp.tsx";
export { WindowControls, DesktopWindowChrome } from "./WindowControls.tsx";
export { PwaBridge, usePwaBridge, useInstallPrompt } from "./PwaBridge.tsx";
export type {
  BeforeInstallPromptEvent,
  InstallPromptState,
  PwaBridgeOptions,
  PwaBridgeState,
} from "./PwaBridge.tsx";
export { PwaInstallBanner } from "./PwaInstallBanner.tsx";
export {
  currentPushSubscription,
  disablePushNotifications,
  enablePushNotifications,
  isIOSAlternativeBrowser,
  isIOSDevice,
  isStandaloneMode,
  notificationPermission,
  pushSupport,
  requestNotificationPermission,
  setAppBadgeCount,
  showWebNotification,
  syncPushSubscription,
  urlBase64ToUint8Array,
} from "./pwa.ts";
export type { PushStatusView } from "./pwa.ts";
export {
  DebugOverlay,
  clearDebugEntries,
  getDebugEntries,
  installDebugCapture,
  isDebugMode,
  recordDebug,
  subscribeDebug,
} from "./debug.tsx";
export type { DebugEntry } from "./debug.tsx";
