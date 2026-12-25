import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { BotAvatarStyle, VoiceCallState, VoiceSettingsView } from "@hl/contracts";
import { BotAvatar } from "../bot-avatar.tsx";
import { isIOSDevice } from "../app/pwa.ts";
import { MicIcon, XIcon } from "../icons.tsx";
import { useVoiceCall, type VoiceCallController } from "./use-voice-call.ts";

const STATE_LABEL: Record<VoiceCallState, string> = {
  connecting: "正在连接…",
  listening: "正在聆听，直接说话即可",
  recognizing: "正在识别语音…",
  thinking: "正在思考…",
  speaking: "正在回答…",
  interrupted: "已打断，请继续说",
  ended: "通话已结束",
  error: "通话出现错误",
};

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function phaseLabel(call: VoiceCallController): string {
  if (call.phase === "connecting") return "正在连接语音服务…";
  if (call.phase === "ended") return "通话已结束";
  if (call.phase === "error") return "通话未能建立";
  return STATE_LABEL[call.callState] ?? "通话中";
}

export function VoiceCallOverlay({
  botId,
  botName,
  botAvatar,
  settings,
  onClose,
  onOpenVoiceSettings,
}: {
  botId: string;
  botName: string;
  botAvatar?: BotAvatarStyle;
  settings: VoiceSettingsView | null;
  onClose: () => void;
  onOpenVoiceSettings?: () => void;
}) {
  const call = useVoiceCall({ botId, botName, settings });
  const active = call.phase === "active" || call.phase === "connecting";
  const ios = isIOSDevice();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (active) call.hangup();
      else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, call, onClose]);

  const visibleItems = call.items.slice(-12);
  const lastTool = call.tools[call.tools.length - 1];
  const seconds = formatDuration(call.elapsedSec);
  const stateTone =
    call.callState === "speaking"
      ? "from-emerald-400 to-teal-500"
      : call.callState === "thinking" || call.callState === "recognizing"
        ? "from-amber-300 to-orange-400"
        : "from-sky-400 to-indigo-500";

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col bg-zinc-950 text-zinc-50"
      role="dialog"
      aria-modal="true"
      aria-label={`与 ${botName} 语音通话`}
      data-testid="voice-call-overlay"
    >
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute left-1/2 top-[-20%] h-[520px] w-[720px] -translate-x-1/2 rounded-full bg-indigo-500/20 blur-3xl" />
        <div className="absolute bottom-[-25%] right-[-10%] h-[420px] w-[420px] rounded-full bg-emerald-400/10 blur-3xl" />
      </div>

      <header className="relative flex items-center justify-between px-4 py-4 sm:px-8">
        <div className="flex items-center gap-2 text-[12px] text-zinc-400">
          <span className="inline-flex h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.8)]" />
          语音通话
          {call.engine ? (
            <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-zinc-300">
              {call.engine === "realtime" ? "原生实时" : "级联"}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-3">
          <span className="font-mono text-[13px] tabular-nums text-zinc-300">{seconds}</span>
          <button
            type="button"
            onClick={() => (active ? call.hangup() : onClose())}
            className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition hover:bg-white/10 hover:text-white"
            aria-label="关闭"
            title="关闭（Esc）"
          >
            <XIcon size={17} />
          </button>
        </div>
      </header>

      <main className="relative flex min-h-0 flex-1 flex-col items-center justify-between gap-4 px-4 pb-6 sm:px-8">
        <div className="flex flex-col items-center pt-2 text-center">
          <div className="relative flex h-28 w-28 items-center justify-center">
            {call.callState === "speaking" || call.callState === "thinking" ? (
              <span
                className={`absolute inset-0 animate-ping rounded-full bg-gradient-to-br ${stateTone} opacity-20`}
              />
            ) : null}
            <div
              className={`relative flex h-24 w-24 items-center justify-center rounded-full bg-gradient-to-br ${stateTone} p-[2px] shadow-2xl`}
            >
              <div className="flex h-full w-full items-center justify-center rounded-full bg-zinc-950">
                <BotAvatar name={botName} seed={botId} avatar={botAvatar} size={72} animated />
              </div>
            </div>
          </div>
          <h2 className="mt-3 text-[18px] font-semibold tracking-tight text-white">{botName}</h2>
          <p className="mt-1 text-[13px] text-zinc-400">{phaseLabel(call)}</p>
          {ios && active ? (
            <p className="mt-1 max-w-xs text-[11.5px] leading-4 text-zinc-500">
              iPhone 上通话期间请保持本页在前台，锁屏或切到后台会被系统暂停
            </p>
          ) : null}
          <div className="mt-3 h-1.5 w-40 overflow-hidden rounded-full bg-white/10">
            <div
              className={`h-full rounded-full bg-gradient-to-r ${stateTone} transition-[width] duration-100`}
              style={{ width: `${Math.round(Math.min(1, call.level) * 100)}%` }}
            />
          </div>
        </div>

        <div className="flex w-full max-w-2xl flex-1 flex-col items-center justify-start overflow-hidden">
          {lastTool ? (
            <div
              className="mb-3 w-full rounded-2xl border border-white/10 bg-white/[0.05] px-4 py-2.5 text-left text-[12px] text-zinc-300"
              data-testid="voice-call-tool"
            >
              <div className="flex items-center gap-2">
                <span
                  className={
                    "h-1.5 w-1.5 rounded-full " +
                    (lastTool.status === "running"
                      ? "animate-pulse bg-amber-300"
                      : lastTool.status === "done"
                        ? "bg-emerald-400"
                        : "bg-rose-400")
                  }
                />
                <span className="font-medium text-zinc-200">
                  {lastTool.name === "delegate_to_bot" ? "后台委托" : lastTool.name}
                </span>
                <span className="text-zinc-500">
                  {lastTool.status === "running"
                    ? "运行中"
                    : lastTool.status === "done"
                      ? "已完成"
                      : "失败"}
                </span>
              </div>
              {lastTool.detail ? (
                <p className="mt-1 line-clamp-2 break-words text-[11.5px] leading-5 text-zinc-400">
                  {lastTool.detail}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="thin-scroll flex w-full flex-1 flex-col gap-2.5 overflow-y-auto pb-2">
            {visibleItems.length === 0 ? (
              <div className="flex flex-1 items-center justify-center">
                <p className="max-w-sm text-center text-[12.5px] leading-6 text-zinc-500">
                  {call.phase === "connecting"
                    ? "正在建立连接并准备麦克风…"
                    : call.callState === "listening"
                      ? "直接开口说话，停顿后我会自动开始回答。"
                      : "等待语音内容…"}
                </p>
              </div>
            ) : (
              visibleItems.map((item) => (
                <div
                  key={item.id}
                  className={
                    "max-w-[86%] rounded-2xl px-4 py-2.5 text-[13.5px] leading-6 " +
                    (item.role === "user"
                      ? "ml-auto bg-white/[0.12] text-zinc-100"
                      : "mr-auto bg-white/[0.06] text-zinc-200")
                  }
                >
                  <div className="mb-0.5 flex items-center gap-2 text-[10.5px] uppercase tracking-wide text-zinc-500">
                    {item.role === "user" ? "你" : botName}
                    {item.interrupted ? (
                      <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] normal-case text-rose-300">
                        已打断
                      </span>
                    ) : !item.final ? (
                      <span className="normal-case text-zinc-500">…</span>
                    ) : null}
                  </div>
                  <p className="break-words whitespace-pre-wrap">{item.text}</p>
                </div>
              ))
            )}
          </div>

          {call.audioInterrupted && active ? (
            <div
              role="alert"
              className="mb-2 w-full rounded-2xl border border-amber-300/30 bg-amber-400/10 px-4 py-2.5 text-[12px] text-amber-100"
              data-testid="voice-call-interrupted"
            >
              <div className="font-medium text-amber-100">通话音频被系统中断（来电或切后台）</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={call.resumeAudio}
                  className="rounded-lg bg-white/90 px-2.5 py-1 text-[12px] font-medium text-zinc-900 transition hover:bg-white"
                >
                  恢复音频
                </button>
                <span className="text-zinc-300">如仍无声，请挂断后重新呼叫</span>
              </div>
            </div>
          ) : null}

          {call.error ? (
            <div
              role="alert"
              className="mb-2 w-full rounded-2xl border border-rose-400/25 bg-rose-500/10 px-4 py-3 text-[12.5px] text-rose-100"
            >
              <div className="font-medium text-rose-200">{call.error.message}</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {call.phase === "error" || call.phase === "ended" ? (
                  <button
                    type="button"
                    onClick={call.retry}
                    className="rounded-lg border border-white/15 px-2.5 py-1 text-[12px] text-white transition hover:bg-white/10"
                  >
                    重试
                  </button>
                ) : null}
                {call.error.code === "VOICE_NOT_CONFIGURED" && onOpenVoiceSettings ? (
                  <button
                    type="button"
                    onClick={() => {
                      call.hangup();
                      onOpenVoiceSettings();
                    }}
                    className="rounded-lg bg-white/90 px-2.5 py-1 text-[12px] font-medium text-zinc-900 transition hover:bg-white"
                  >
                    去设置语音通话
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex w-full max-w-md items-center justify-center gap-4 pb-[max(4px,env(safe-area-inset-bottom))]">
          {active ? (
            <>
              <button
                type="button"
                onClick={call.toggleMute}
                aria-pressed={call.muted}
                title={call.muted ? "取消静音" : "静音"}
                className={
                  "flex h-14 w-14 items-center justify-center rounded-full border transition " +
                  (call.muted
                    ? "border-rose-400/40 bg-rose-500/20 text-rose-200"
                    : "border-white/15 bg-white/[0.08] text-zinc-100 hover:bg-white/[0.14]")
                }
              >
                <MicIcon size={22} />
              </button>
              <button
                type="button"
                onClick={call.hangup}
                id="voice-call-hangup"
                title="挂断"
                aria-label="挂断"
                className="flex h-16 w-16 items-center justify-center rounded-full bg-rose-500 text-white shadow-[0_12px_32px_-8px_rgba(244,63,94,0.8)] transition hover:bg-rose-400"
              >
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 14.5c5.5-5.5 13.5-5.5 19 0" />
                  <path d="M5 12.5 3.5 16 7 17.8M19 12.5 20.5 16 17 17.8" />
                </svg>
              </button>
              <button
                type="button"
                onClick={call.interrupt}
                title="打断当前回答"
                className="flex h-14 w-14 items-center justify-center rounded-full border border-white/15 bg-white/[0.08] text-[12px] text-zinc-100 transition hover:bg-white/[0.14]"
              >
                打断
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={call.retry}
                className="rounded-xl bg-white px-4 py-2 text-[13px] font-medium text-zinc-900 transition hover:bg-zinc-200"
              >
                重新呼叫
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-white/15 px-4 py-2 text-[13px] text-zinc-200 transition hover:bg-white/10"
              >
                关闭
              </button>
            </>
          )}
        </div>
      </main>
    </div>,
    document.body,
  );
}
