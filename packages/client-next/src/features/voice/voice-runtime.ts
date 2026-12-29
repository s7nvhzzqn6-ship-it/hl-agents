import type { WakeLockNavigator, WakeLockSentinelLike } from "./voice-types.ts";

/** 构造语音通话 WebSocket 地址（同源 /api/voice/call/ws?botId=...）。 */
export function voiceWsUrl(botId: string): string {
  const url = new URL("/api/voice/call/ws", window.location.href);
  url.searchParams.set("botId", botId);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function isPcmMime(mime: string): boolean {
  return mime.toLowerCase().includes("pcm");
}

/** 请求屏幕常亮（Safari 16.4+ / Chromium）；不可用或被拒绝时返回 null，不阻塞通话。 */
export async function requestScreenWakeLock(): Promise<WakeLockSentinelLike | null> {
  if (typeof navigator === "undefined" || typeof document === "undefined") return null;
  if (document.visibilityState !== "visible") return null;
  const nav = navigator as WakeLockNavigator;
  if (!nav.wakeLock) return null;
  try {
    return await nav.wakeLock.request("screen");
  } catch {
    return null;
  }
}

/** 释放屏幕常亮句柄；忽略已释放/不支持的异常。 */
export function releaseScreenWakeLock(sentinel: WakeLockSentinelLike | null): void {
  if (!sentinel) return;
  try {
    void sentinel.release().catch(() => undefined);
  } catch {
    // ignore
  }
}

/** 同步锁屏/控制中心里的 MediaSession 信息（不支持的环境静默忽略）。 */
export function syncMediaSession(active: boolean, botName: string): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  try {
    if (active) {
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
    // ignore
  }
}
