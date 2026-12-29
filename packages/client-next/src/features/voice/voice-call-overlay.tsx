import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { BotAvatarStyle, VoiceCallState, VoiceSettingsView } from "@hl/contracts";
import { Mic, MicOff, PhoneOff, X } from "lucide-react";
import { Avatar, Badge, Button, IconButton, cn } from "../../ui/kit/index.ts";
import {
  hasDesktopMediaBridge,
  openSystemMediaSettings,
} from "../../ui/overlays/index.ts";
import { isIOSDevice } from "../platform/pwa.ts";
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

export interface VoiceCallOverlayProps {
  botId: string;
  botName: string;
  /** 兼容旧调用方的头像样式字段；新界面统一使用 kit Avatar。 */
  botAvatar?: BotAvatarStyle;
  settings: VoiceSettingsView | null;
  onClose: () => void;
  onOpenVoiceSettings?: () => void;
}

/**
 * 全屏语音通话浮层：移动端自适应，桌面端居中内容列。
 * 挂载即开始通话；关闭/卸载自动挂断并释放麦克风与 WebSocket。
 * 由 ChatPage 等调用方按需渲染（Portal 到 body，z-[200]）。
 */
export function VoiceCallOverlay({
  botId,
  botName,
  settings,
  onClose,
  onOpenVoiceSettings,
}: VoiceCallOverlayProps) {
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
  const tone =
    call.callState === "speaking"
      ? "var(--success)"
      : call.callState === "thinking" || call.callState === "recognizing"
        ? "var(--warning)"
        : "var(--accent)";
  const ringGradient = `linear-gradient(135deg, ${tone}, color-mix(in srgb, ${tone} 55%, var(--canvas)))`;

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]"
      role="dialog"
      aria-modal="true"
      aria-label={`与 ${botName} 语音通话`}
      data-testid="voice-call-overlay"
    >
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div
          className="absolute left-1/2 top-[-20%] h-[520px] w-[720px] max-w-[140vw] -translate-x-1/2 rounded-full blur-3xl"
          style={{ background: "color-mix(in srgb, var(--accent) 16%, transparent)" }}
        />
        <div
          className="absolute bottom-[-25%] right-[-10%] h-[420px] w-[420px] rounded-full blur-3xl"
          style={{ background: "color-mix(in srgb, var(--success) 10%, transparent)" }}
        />
      </div>

      <header className="relative flex items-center justify-between gap-3 px-4 py-4 sm:px-8">
        <div className="flex min-w-0 items-center gap-2 text-[12px] text-[var(--text-3)]">
          <span className="inline-flex h-2 w-2 shrink-0 rounded-full bg-[var(--success)]" />
          <span className="truncate">语音通话</span>
          {call.engine ? (
            <Badge tone="outline" className="shrink-0">
              {call.engine === "realtime" ? "原生实时" : "级联"}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono text-[13px] tabular-nums text-[var(--text-2)]">{seconds}</span>
          <IconButton
            label="关闭"
            tooltip="关闭（Esc）"
            onClick={() => (active ? call.hangup() : onClose())}
          >
            <X size={17} />
          </IconButton>
        </div>
      </header>

      <main className="relative flex min-h-0 flex-1 flex-col items-center justify-between gap-4 px-4 pb-[max(24px,env(safe-area-inset-bottom))] sm:px-8">
        <div className="flex shrink-0 flex-col items-center pt-2 text-center">
          <div className="relative flex h-28 w-28 items-center justify-center">
            {call.callState === "speaking" || call.callState === "thinking" ? (
              <span
                className="absolute inset-0 animate-ping rounded-full opacity-20"
                style={{ background: ringGradient }}
              />
            ) : null}
            <div
              className="relative flex h-24 w-24 items-center justify-center rounded-full p-[2px] shadow-[var(--shadow-3)]"
              style={{ background: ringGradient }}
            >
              <div className="flex h-full w-full items-center justify-center rounded-full bg-[var(--surface-1)]">
                <Avatar name={botName} seed={botId} size={72} />
              </div>
            </div>
          </div>
          <h2 className="mt-3 text-[18px] font-semibold tracking-tight text-[var(--text-1)]">
            {botName}
          </h2>
          <p className="mt-1 text-[13px] text-[var(--text-2)]">{phaseLabel(call)}</p>
          {ios && active ? (
            <p className="mt-1 max-w-xs text-[11.5px] leading-4 text-[var(--text-3)]">
              iPhone 上通话期间请保持本页在前台，锁屏或切到后台会被系统暂停
            </p>
          ) : null}
          <div className="mt-3 h-1.5 w-40 overflow-hidden rounded-full bg-[var(--surface-3)]">
            <div
              className="h-full rounded-full transition-[width] duration-100"
              style={{
                width: `${Math.round(Math.min(1, call.level) * 100)}%`,
                background: ringGradient,
              }}
            />
          </div>
        </div>

        <div className="flex min-h-0 w-full max-w-2xl flex-1 flex-col items-center justify-start overflow-hidden">
          {lastTool ? (
            <div
              className="mb-3 w-full shrink-0 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] px-4 py-2.5 text-left text-[12px] text-[var(--text-2)] shadow-[var(--shadow-1)]"
              data-testid="voice-call-tool"
            >
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    lastTool.status === "running"
                      ? "animate-pulse bg-[var(--warning)]"
                      : lastTool.status === "done"
                        ? "bg-[var(--success)]"
                        : "bg-[var(--danger)]",
                  )}
                />
                <span className="font-medium text-[var(--text-1)]">
                  {lastTool.name === "delegate_to_bot" ? "后台委托" : lastTool.name}
                </span>
                <span className="text-[var(--text-3)]">
                  {lastTool.status === "running"
                    ? "运行中"
                    : lastTool.status === "done"
                      ? "已完成"
                      : "失败"}
                </span>
              </div>
              {lastTool.detail ? (
                <p className="mt-1 line-clamp-2 break-words text-[11.5px] leading-5 text-[var(--text-3)]">
                  {lastTool.detail}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="thin-scroll flex w-full min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pb-2">
            {visibleItems.length === 0 ? (
              <div className="flex flex-1 items-center justify-center px-4">
                <p className="max-w-sm text-center text-[12.5px] leading-6 text-[var(--text-3)]">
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
                  className={cn(
                    "max-w-[86%] shrink-0 rounded-2xl px-4 py-2.5 text-[13.5px] leading-6",
                    item.role === "user"
                      ? "ml-auto bg-[color-mix(in_srgb,var(--text-1)_10%,transparent)] text-[var(--text-1)]"
                      : "mr-auto border border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)]",
                  )}
                >
                  <div className="mb-0.5 flex items-center gap-2 text-[10.5px] uppercase tracking-wide text-[var(--text-3)]">
                    {item.role === "user" ? "你" : botName}
                    {item.interrupted ? (
                      <span className="rounded-full bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] px-1.5 py-0.5 text-[10px] normal-case text-[var(--danger)]">
                        已打断
                      </span>
                    ) : !item.final ? (
                      <span className="normal-case text-[var(--text-3)]">…</span>
                    ) : null}
                  </div>
                  <p className="whitespace-pre-wrap break-words">{item.text}</p>
                </div>
              ))
            )}
          </div>

          {call.audioInterrupted && active ? (
            <div
              role="alert"
              className="mb-2 w-full shrink-0 rounded-2xl border border-[color-mix(in_srgb,var(--warning)_32%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-4 py-2.5 text-[12px] text-[var(--warning)]"
              data-testid="voice-call-interrupted"
            >
              <div className="font-medium">通话音频被系统中断（来电或切后台）</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <Button variant="primary" size="xs" onClick={call.resumeAudio}>
                  恢复音频
                </Button>
                <span className="text-[var(--text-2)]">如仍无声，请挂断后重新呼叫</span>
              </div>
            </div>
          ) : null}

          {call.error ? (
            <div
              role="alert"
              className="mb-2 w-full shrink-0 rounded-2xl border border-[color-mix(in_srgb,var(--danger)_32%,transparent)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-4 py-3 text-[12.5px] text-[var(--danger)]"
            >
              <div className="font-medium">{call.error.message}</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {call.phase === "error" || call.phase === "ended" ? (
                  <Button variant="secondary" size="xs" onClick={call.retry}>
                    重试
                  </Button>
                ) : null}
                {hasDesktopMediaBridge() &&
                (call.error.code === "MIC_PERMISSION_DENIED" ||
                  call.error.code === "MIC_SYSTEM_PERMISSION_DENIED") ? (
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={() => void openSystemMediaSettings("microphone")}
                  >
                    打开麦克风权限设置
                  </Button>
                ) : null}
                {call.error.code === "VOICE_NOT_CONFIGURED" && onOpenVoiceSettings ? (
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={() => {
                      call.hangup();
                      onOpenVoiceSettings();
                    }}
                  >
                    去设置语音通话
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex w-full max-w-md shrink-0 items-center justify-center gap-4 pb-[max(4px,env(safe-area-inset-bottom))]">
          {active ? (
            <>
              <button
                type="button"
                onClick={call.toggleMute}
                aria-pressed={call.muted}
                aria-label={call.muted ? "取消静音" : "静音"}
                title={call.muted ? "取消静音" : "静音"}
                className={cn(
                  "flex h-14 w-14 items-center justify-center rounded-full border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]",
                  call.muted
                    ? "border-[color-mix(in_srgb,var(--danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--danger)_16%,transparent)] text-[var(--danger)]"
                    : "border-[var(--hairline-strong)] bg-[var(--surface-1)] text-[var(--text-1)] hover:bg-[var(--surface-2)]",
                )}
              >
                {call.muted ? <MicOff size={22} /> : <Mic size={22} />}
              </button>
              <button
                type="button"
                onClick={call.hangup}
                id="voice-call-hangup"
                title="挂断"
                aria-label="挂断"
                className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--danger)] text-white shadow-[var(--shadow-2)] transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
              >
                <PhoneOff size={26} />
              </button>
              <button
                type="button"
                onClick={call.interrupt}
                title="打断当前回答"
                className="flex h-14 w-14 items-center justify-center rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-1)] text-[12px] font-medium text-[var(--text-1)] transition hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
              >
                打断
              </button>
            </>
          ) : (
            <>
              <Button variant="primary" size="lg" onClick={call.retry}>
                重新呼叫
              </Button>
              <Button variant="secondary" size="lg" onClick={onClose}>
                关闭
              </Button>
            </>
          )}
        </div>
      </main>
    </div>,
    document.body,
  );
}
