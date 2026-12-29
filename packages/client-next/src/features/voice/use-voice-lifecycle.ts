import { useCallback, useEffect } from "react";
import { syncMediaSession } from "./voice-runtime.ts";
import type { VoiceCallPhase } from "./voice-types.ts";

interface RefBox<T> {
  current: T;
}

export interface VoiceAudioResumeOptions {
  audioCtxRef: RefBox<AudioContext | null>;
  mountedRef: RefBox<boolean>;
  acquireWakeLock: () => Promise<void>;
  setAudioInterrupted: (interrupted: boolean) => void;
}

/**
 * 处理移动端音频中断恢复：
 * - 切回前台时尝试恢复被系统挂起的 AudioContext 并重新申请屏幕常亮；
 * - 暴露 resumeAudio 供界面上的"恢复音频"按钮调用。
 */
export function useVoiceAudioResume({
  audioCtxRef,
  mountedRef,
  acquireWakeLock,
  setAudioInterrupted,
}: VoiceAudioResumeOptions): { resumeAudio: () => void } {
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
  }, [audioCtxRef, mountedRef, acquireWakeLock, setAudioInterrupted]);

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
  }, [audioCtxRef, mountedRef, acquireWakeLock, setAudioInterrupted]);

  return { resumeAudio };
}

/** 锁屏/控制中心展示语音通话信息（不支持的系统静默忽略）。 */
export function useVoiceMediaSession(phase: VoiceCallPhase, botName: string): void {
  useEffect(() => {
    const active = phase === "connecting" || phase === "active";
    syncMediaSession(active, botName);
    return () => syncMediaSession(false, botName);
  }, [phase, botName]);
}
