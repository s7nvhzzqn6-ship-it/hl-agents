import { useCallback, useEffect, useRef, useState } from "react";
import type { VoiceSettingsView } from "@hl/contracts";
import { Mic, MicOff, PhoneOff } from "lucide-react";
import { api, openConversationStream } from "../../core/index.ts";
import { useVoiceCall } from "../voice/index.ts";
import { cn } from "../../ui/kit/index.ts";
import { avatarBridge } from "./bridge.ts";
import { AvatarStage } from "./AvatarStage.tsx";
import { AVATAR_STATE_LABELS, type AvatarVisualState } from "./types.ts";

const PREVIEW_STATES: AvatarVisualState[] = [
  "idle",
  "listening",
  "thinking",
  "speaking",
  "working",
  "waiting",
  "celebrating",
  "error",
];

const PREVIEW_BUBBLES: Record<AvatarVisualState, string | null> = {
  idle: "悦悦待机中 · 点击角色切换状态预览",
  listening: "我在听，你说吧～",
  thinking: "让我想一想…",
  speaking: "说话时口型会跟随语音动起来",
  working: "正在处理任务…",
  waiting: "有个操作需要你确认",
  celebrating: "搞定啦！",
  error: "出了点小问题，稍后再试",
};

const STATE_DOT: Record<AvatarVisualState, string> = {
  idle: "bg-[#8ea0dc]",
  listening: "bg-[#56d6c2]",
  thinking: "bg-[#f0c268]",
  speaking: "bg-[#9fb2ff]",
  working: "bg-[#f0c268]",
  waiting: "bg-[#f5a65b]",
  celebrating: "bg-[#6fe0a0]",
  error: "bg-[#f28b9b]",
};

function AvatarScene({
  state,
  speaking = false,
  bubble = null,
  voiceActive = false,
  muted = false,
  previewHint = null,
  onActivate,
  onHangup,
  onToggleMute,
}: {
  state: AvatarVisualState;
  speaking?: boolean;
  bubble?: string | null;
  voiceActive?: boolean;
  muted?: boolean;
  previewHint?: string | null;
  onActivate: () => void;
  onHangup?: () => void;
  onToggleMute?: () => void;
}) {
  const bridge = avatarBridge();
  const pointerRef = useRef<{ id: number; startX: number; startY: number; moved: boolean } | null>(null);
  const interactiveRef = useRef(false);
  const stateLabel = AVATAR_STATE_LABELS[state];

  const setInteractive = (value: boolean): void => {
    if (!bridge || interactiveRef.current === value) return;
    interactiveRef.current = value;
    bridge.setInteractive(value);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const target = event.target as Element | null;
    setInteractive(Boolean(target?.closest?.("[data-avatar-hit]")));
    if (!pointerRef.current) return;
    if (
      !pointerRef.current.moved &&
      Math.hypot(event.clientX - pointerRef.current.startX, event.clientY - pointerRef.current.startY) > 4
    ) {
      pointerRef.current.moved = true;
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    if ((event.target as Element | null)?.closest?.("button")) return;
    setInteractive(true);
    pointerRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获不可用时仍可依赖窗口移动
    }
    bridge?.dragStart();
  };

  const finishPointer = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const active = pointerRef.current;
    if (!active) return;
    pointerRef.current = null;
    bridge?.dragEnd();
    try {
      event.currentTarget.releasePointerCapture(active.id);
    } catch {
      // ignore
    }
    if (!cancelled && !active.moved) onActivate();
  };

  const stopButtonPointer = (event: React.PointerEvent): void => {
    event.stopPropagation();
  };

  return (
    <div
      className="relative flex h-full w-full select-none flex-col items-center justify-end overflow-hidden p-1.5"
      onPointerMove={handlePointerMove}
      onPointerLeave={() => {
        if (!pointerRef.current) setInteractive(false);
      }}
    >
      {bubble ? (
        <div
          data-testid="avatar-bubble"
          className="pointer-events-none absolute inset-x-2 top-2 z-20 rounded-2xl border border-white/15 bg-[#081126e8] px-3 py-2 text-[11px] leading-5 text-[#eef3ff] shadow-[0_12px_32px_rgba(2,6,23,0.5)] backdrop-blur-sm"
        >
          <span className="line-clamp-4 break-words">{bubble}</span>
        </div>
      ) : null}

      <div
        data-avatar-hit
        role="button"
        tabIndex={0}
        aria-label={`悦悦（${stateLabel}）`}
        data-testid="avatar-character"
        data-state={state}
        data-speaking={speaking ? "true" : "false"}
        className="group relative flex w-full flex-1 cursor-grab flex-col items-center justify-end overflow-hidden rounded-[28px] outline-none transition active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-[#9fb2ff]"
        onPointerDown={handlePointerDown}
        onPointerUp={(event) => finishPointer(event, false)}
        onPointerCancel={(event) => finishPointer(event, true)}
        onContextMenu={(event) => {
          event.preventDefault();
          bridge?.showContextMenu();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onActivate();
          }
        }}
      >
        <AvatarStage state={state} speaking={speaking} />
        <div className="relative z-10 -mt-1 flex items-center gap-1.5 rounded-full border border-white/15 bg-[#081126de] px-3 py-1 text-[11px] font-medium tracking-wide text-[#eef3ff] shadow-[0_6px_20px_rgba(2,6,23,0.45)] backdrop-blur-sm">
          <span className={cn("h-1.5 w-1.5 rounded-full", STATE_DOT[state])} />
          <span>悦悦</span>
          <span className="text-[#b9c6f2]/65">·</span>
          <span data-testid="avatar-state-label" className="text-[#c9d4ff]">
            {stateLabel}
          </span>
        </div>
        {voiceActive ? (
          <div className="relative z-10 mt-1.5 flex items-center gap-2">
            <button
              type="button"
              aria-label={muted ? "取消静音" : "静音"}
              title={muted ? "取消静音" : "静音"}
              onPointerDown={stopButtonPointer}
              onClick={(event) => {
                event.stopPropagation();
                onToggleMute?.();
              }}
              className={cn(
                "flex h-7 w-7 items-center justify-center rounded-full border text-[#eef3ff] backdrop-blur-sm transition",
                muted
                  ? "border-[#f28b9b]/60 bg-[#f28b9b]/25 text-[#ffd7dd]"
                  : "border-white/15 bg-[#081126cc] hover:bg-[#13204a]",
              )}
            >
              {muted ? <MicOff size={13} /> : <Mic size={13} />}
            </button>
            <button
              type="button"
              aria-label="结束通话"
              title="结束通话"
              onPointerDown={stopButtonPointer}
              onClick={(event) => {
                event.stopPropagation();
                onHangup?.();
              }}
              className="flex h-7 w-7 items-center justify-center rounded-full border border-[#f28b9b]/45 bg-[#3a1226]/85 text-[#ffd7dd] backdrop-blur-sm transition hover:bg-[#5a1834]"
            >
              <PhoneOff size={13} />
            </button>
          </div>
        ) : previewHint ? (
          <div className="pointer-events-none mb-0.5 mt-1 text-[10px] text-[#c9d4ff]/70 opacity-0 transition-opacity group-hover:opacity-100">
            {previewHint}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function voiceVisualState(
  callState: ReturnType<typeof useVoiceCall>["callState"],
  phase: ReturnType<typeof useVoiceCall>["phase"],
): AvatarVisualState {
  if (phase === "error") return "error";
  if (phase === "connecting") return "thinking";
  if (phase === "ended") return "idle";
  if (callState === "speaking") return "speaking";
  if (callState === "thinking" || callState === "recognizing") return "thinking";
  if (callState === "listening" || callState === "interrupted") return "listening";
  return "idle";
}

function VoiceSessionView({
  settings,
  onClose,
}: {
  settings: VoiceSettingsView | null;
  onClose: () => void;
}) {
  const call = useVoiceCall({ botId: "main", botName: "悦悦", settings });
  const state = voiceVisualState(call.callState, call.phase);
  const lastItem = [...call.items].reverse().find((item) => item.text.trim());
  const runningTool = [...call.tools].reverse().find((tool) => tool.status === "running");
  let bubble: string | null = null;
  if (call.error) {
    bubble = call.error.message;
  } else if (call.phase === "connecting" || call.callState === "connecting") {
    bubble = "正在连接语音服务…";
  } else if (runningTool) {
    bubble = `正在处理：${runningTool.name}${runningTool.detail ? ` · ${runningTool.detail}` : ""}`;
  } else if (call.callState === "recognizing") {
    bubble = "正在识别语音…";
  } else if (call.callState === "thinking") {
    bubble = "让我想一想…";
  } else if (lastItem) {
    bubble = `${lastItem.role === "user" ? "你" : "悦悦"}：${lastItem.text}`;
  } else if (call.callState === "listening") {
    bubble = "我在听，你说吧～";
  } else if (call.audioInterrupted) {
    bubble = "音频被系统中断，点击角色结束通话后重试";
  }
  const active = call.phase === "active" || call.phase === "connecting";
  const closeAndStop = (): void => {
    if (active) call.hangup();
    onClose();
  };
  return (
    <AvatarScene
      state={state}
      speaking={call.callState === "speaking"}
      bubble={bubble}
      voiceActive={call.phase === "active"}
      muted={call.muted}
      onActivate={closeAndStop}
      onHangup={closeAndStop}
      onToggleMute={call.toggleMute}
    />
  );
}

/** 跟随主助理会话状态：思考 / 执行工具 / 完成 / 出错，空闲时回到待机。 */
function useMainAssistantVisualState(enabled: boolean): AvatarVisualState {
  const [state, setState] = useState<AvatarVisualState>("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) {
      setState("idle");
      return undefined;
    }
    let cancelled = false;
    let stopStream: (() => void) | null = null;
    const clearTimer = (): void => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const flash = (next: AvatarVisualState, ms: number): void => {
      clearTimer();
      setState(next);
      timerRef.current = window.setTimeout(() => {
        if (!cancelled) setState("idle");
      }, ms);
    };
    const stateFromTurns = (
      activeTurns: Array<{ tools?: Array<{ state?: string }> }>,
    ): AvatarVisualState => {
      if (activeTurns.some((turn) => (turn.tools ?? []).some((tool) => tool.state === "running"))) {
        return "working";
      }
      return activeTurns.length > 0 ? "thinking" : "idle";
    };
    void api
      .conversation("main", 5)
      .then((snapshot) => {
        if (cancelled) return;
        const active = [
          ...(snapshot.activeTurns ?? []),
          ...(snapshot.activeTurn ? [snapshot.activeTurn] : []),
        ];
        setState(stateFromTurns(active));
      })
      .catch(() => undefined);
    stopStream = openConversationStream("main", undefined, {
      onEvent: (event) => {
        if (cancelled) return;
        if (event.type === "conversation") {
          const active = [
            ...(event.activeTurns ?? []),
            ...(event.activeTurn ? [event.activeTurn] : []),
          ];
          clearTimer();
          setState(stateFromTurns(active));
          return;
        }
        if (event.type === "turn.start") {
          if (event.queued || event.silent || event.forwardedTo) return;
          clearTimer();
          setState("thinking");
          return;
        }
        if (event.type === "run") {
          const runType = (event.event as { type?: string }).type;
          if (runType === "tool_call") {
            clearTimer();
            setState("working");
          } else if (runType === "tool_result" || runType === "step" || runType === "text") {
            clearTimer();
            setState("thinking");
          }
          return;
        }
        if (event.type === "turn.end") {
          if (event.status === "done") flash("celebrating", 2200);
          else if (event.status === "failed") flash("error", 2600);
          else setState("idle");
        }
      },
      onError: () => undefined,
    });
    return () => {
      cancelled = true;
      clearTimer();
      stopStream?.();
    };
  }, [enabled]);

  return state;
}

/** 桌面虚拟形象页面：Electron 中由独立透明窗口加载，也支持浏览器 /avatar.html 预览。 */
export function AvatarApp() {
  const bridge = avatarBridge();
  const preview = !bridge;
  const [previewIndex, setPreviewIndex] = useState(0);
  const [talking, setTalking] = useState(false);
  const [settings, setSettings] = useState<VoiceSettingsView | null | undefined>(undefined);
  const talkingRef = useRef(false);
  const assistantState = useMainAssistantVisualState(Boolean(bridge) && !talking);

  const endVoice = useCallback((): void => {
    talkingRef.current = false;
    setTalking(false);
    setSettings(undefined);
  }, []);

  const beginVoice = useCallback((): void => {
    if (talkingRef.current) return;
    talkingRef.current = true;
    setTalking(true);
    setSettings(undefined);
    void api
      .settings()
      .then((view) => {
        if (talkingRef.current) setSettings(view.voice ?? null);
      })
      .catch(() => {
        if (talkingRef.current) setSettings(null);
      });
  }, []);

  useEffect(() => {
    if (!bridge) return undefined;
    return bridge.onVoiceToggle(() => {
      if (talkingRef.current) endVoice();
      else beginVoice();
    });
  }, [bridge, beginVoice, endVoice]);

  if (preview) {
    const state = PREVIEW_STATES[previewIndex] ?? "idle";
    return (
      <AvatarScene
        state={state}
        speaking={state === "speaking"}
        bubble={PREVIEW_BUBBLES[state]}
        previewHint="预览模式 · 点击切换状态"
        onActivate={() => setPreviewIndex((index) => (index + 1) % PREVIEW_STATES.length)}
      />
    );
  }

  if (talking) {
    if (settings === undefined) {
      return (
        <AvatarScene
          state="thinking"
          bubble="正在连接语音服务…"
          voiceActive={false}
          onActivate={endVoice}
        />
      );
    }
    return <VoiceSessionView settings={settings} onClose={endVoice} />;
  }

  return (
    <AvatarScene
      state={assistantState}
      bubble={
        assistantState === "celebrating"
          ? "搞定啦！"
          : assistantState === "error"
            ? "出了点问题，点开主窗口看看"
            : assistantState === "working"
              ? "正在执行任务…"
              : null
      }
      previewHint="点击说话 · 拖动移动 · 右键菜单"
      onActivate={beginVoice}
    />
  );
}
