import { useEffect } from "react";
import { delegationBriefOf, type ContextUsageView, type BotSummary, type TurnView, type WebMeta } from "@hl/contracts";
import { BotAvatar } from "../bot-avatar.tsx";
import { ArrowUpIcon, MicIcon, PlusIcon, ScreenshotIcon, StopIcon } from "../icons.tsx";
import { AttachmentChip } from "./components.tsx";
import { displayPhaseOf, speechRecognitionCtor, turnUserText } from "./helpers.ts";
import { ModelContextPopups } from "./model-context-popups.tsx";
import { useScreenCapture } from "./screen-capture.tsx";
import type { ComposerController } from "./use-composer.ts";
import type { ModelContextController } from "./use-model-context.ts";

export function Composer({
  composer,
  bot,
  bots,
  botId,
  active,
  sending,
  stopping,
  stop,
  meta,
  contextUsage,
  panels,
  openSettings,
  onVoiceCall,
  voiceCallReady,
  workspaceMode = false,
}: {
  composer: ComposerController;
  bot: BotSummary;
  bots: BotSummary[];
  botId: string;
  active: TurnView | null;
  sending: boolean;
  stopping: boolean;
  stop: () => void;
  meta: WebMeta;
  contextUsage: ContextUsageView | undefined;
  panels: ModelContextController;
  openSettings: () => void;
  onVoiceCall?: () => void;
  voiceCallReady?: boolean;
  workspaceMode?: boolean;
}) {
  const {
    input,
    setInput,
    inputHistory,
    historyIndex,
    setHistoryIndex,
    attachments,
    dragging,
    setDragging,
    mention,
    setMention,
    mentionIndex,
    setMentionIndex,
    slashQuery,
    setSlashQuery,
    slashIndex,
    setSlashIndex,
    voice,
    listening,
    inputRef,
    draftInputRef,
    fileInputRef,
    addFiles,
    removeAttachment,
    recallInput,
    onInputChange,
    mentionToken,
    applyMention,
    toggleListening,
    applyQuickCommand,
    quickCommands,
    send,
  } = composer;
  const capture = useScreenCapture((file) => {
    void addFiles([file]);
  });
  // 输入框随内容自动长高（最多 192px，与 max-h-48 一致），再多改为内部滚动；
  // 否则手机上输入多行只能在小框里滚动，看不到自己刚写的内容。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const fit = (): void => {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [input, inputRef]);

  const mentionCandidates = mention
    ? bots
        .filter(
          (entry) =>
            entry.id !== botId &&
            (entry.name.toLowerCase().includes(mention.query) ||
              entry.id.toLowerCase().includes(mention.query)),
        )
        .slice(0, 6)
    : [];
  const slashCandidates =
    slashQuery === null
      ? []
      : quickCommands
          .filter(
            (command) =>
              command.name.toLowerCase().includes(slashQuery) ||
              command.text.toLowerCase().includes(slashQuery),
          )
          .slice(0, 6);
  const canListen = Boolean(speechRecognitionCtor());
  // iOS Safari/PWA 没有 getDisplayMedia：不展示截图按钮，避免点击报错
  const canScreenCapture =
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function";

  return (
            <div
              className={
                "composer relative transition" +
                (dragging ? " composer-drop" : "")
              }
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                void addFiles(Array.from(event.dataTransfer.files));
              }}
            >
              {capture.overlay}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  void addFiles(files);
                }}
              />
              {attachments.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 px-5 pt-3">
                  {attachments.map((attachment) => (
                    <AttachmentChip
                      key={attachment.id}
                      botId={botId}
                      attachment={attachment}
                      pending={attachment.uploading}
                      onRemove={() => removeAttachment(attachment.id)}
                    />
                  ))}
                </div>
              ) : null}
              {slashQuery !== null && slashCandidates.length > 0 ? (
                <div className="menu-popover absolute bottom-full left-0 z-20 mb-2 w-[min(20rem,calc(100vw-2rem))] overflow-hidden">
                  <div className="border-b border-black/[0.07] px-3 py-1.5 text-[12px] text-zinc-500">
                    快捷指令 · /{slashQuery}
                  </div>
                  {slashCandidates.map((command, index) => (
                    <button
                      key={command.id}
                      type="button"
                      onClick={() => applyQuickCommand(command)}
                      className={
                        "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                        (index === slashIndex ? "bg-black/[0.07]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] font-mono text-[12px] text-zinc-500">
                        /
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-zinc-800">{command.name}</span>
                        <span className="block truncate text-[12px] text-zinc-500">
                          {command.text.replace(/\s+/g, " ")}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              {mention && mentionCandidates.length > 0 ? (
                <div className="menu-popover absolute bottom-full left-0 z-20 mb-2 w-[min(18rem,calc(100vw-2rem))] overflow-hidden">
                  <div className="border-b border-black/[0.07] px-3 py-1.5 text-[12px] text-zinc-500">
                    发送给其他 Bot
                  </div>
                  {mentionCandidates.slice(0, 6).map((candidate, index) => (
                    <button
                      key={candidate.id}
                      type="button"
                      onClick={() => applyMention(candidate)}
                      className={
                        "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                        (index === mentionIndex ? "bg-black/[0.07]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar
                    name={candidate.name}
                    seed={candidate.id}
                    avatar={candidate.avatar}
                    phase={displayPhaseOf(candidate)}
                    size={24}
                  />
                </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-zinc-800">
                          {candidate.name}
                        </span>
                        <span className="block truncate font-mono text-[12px] text-zinc-500">
                          @{mentionToken(candidate)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              {composer.sendChoiceOpen ? (
                <div className="menu-popover absolute bottom-full left-0 z-30 mb-2 w-[min(30rem,calc(100vw-2rem))] overflow-hidden p-2">
                  <div className="px-2 pb-1.5 pt-1 text-[12px] font-medium text-zinc-800">
                    这条内容要怎么处理？
                  </div>
                  <button
                    type="button"
                    onClick={() => void send({ forceNew: true })}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition hover:bg-black/[0.05]"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-[12px] text-white">
                      新
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13px] text-zinc-900">作为新任务</span>
                      <span className="block text-[12px] text-zinc-500">
                        排队执行，完成后显示独立回复
                      </span>
                    </span>
                  </button>
                  <div className="px-2 pb-1 pt-2 text-[12px] text-zinc-500">或追加到</div>
                  <div className="thin-scroll max-h-48 overflow-y-auto">
                    {composer.activeTurns.map((turn, index) => (
                      <button
                        key={turn.id}
                        type="button"
                        onClick={() => void send({ steerTurnId: turn.id })}
                        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition hover:bg-black/[0.05]"
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-black/[0.05] font-mono text-[12px] text-zinc-600">
                          {index + 1}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] text-zinc-900">
                            {(delegationBriefOf(turn)?.task ?? turnUserText(turn)).slice(0, 40) || "（空消息）"}
                          </span>
                          <span className="block text-[12px] text-zinc-500">
                            {turn.queued ? "排队中" : "执行中"} · 追加到这条任务
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => composer.setSendChoiceOpen(false)}
                    className="mt-1 w-full rounded-xl px-2.5 py-1.5 text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
                  >
                    取消
                  </button>
                </div>
              ) : null}
              <div className="rounded-[24px]">
                <textarea
                  data-testid="composer-input"
                  ref={inputRef}
                  value={input}
                  aria-label={active ? "插话内容" : "给 " + bot.name + " 发消息"}
                  onChange={(event) => onInputChange(event.target.value)}
                  onPaste={(event) => {
                    const files = Array.from(event.clipboardData.files);
                    if (files.length > 0) {
                      event.preventDefault();
                      void addFiles(files);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (slashQuery !== null && slashCandidates.length > 0) {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setSlashIndex((index) => (index + 1) % Math.min(slashCandidates.length, 6));
                        return;
                      }
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setSlashIndex((index) =>
                          index === 0 ? Math.min(slashCandidates.length, 6) - 1 : index - 1,
                        );
                        return;
                      }
                      if (
                        (event.key === "Tab" || event.key === "Enter") &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        const selected = slashCandidates[
                          Math.min(slashIndex, slashCandidates.length - 1)
                        ]!;
                        // 输入已经和候选完全一致（例如 /compact）时，Enter 应直接执行，
                        // 否则菜单会把“补全”当第一次 Enter 吞掉，命令不会发出。
                        if (event.key === "Enter" && input.trim() === selected.text) {
                          setSlashQuery(null);
                          void send();
                        } else {
                          applyQuickCommand(selected);
                        }
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setSlashQuery(null);
                        return;
                      }
                    }
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      void send();
                      return;
                    }
                    if (mention && mentionCandidates.length > 0) {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setMentionIndex((index) => (index + 1) % Math.min(mentionCandidates.length, 6));
                        return;
                      }
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setMentionIndex((index) =>
                          index === 0 ? Math.min(mentionCandidates.length, 6) - 1 : index - 1,
                        );
                        return;
                      }
                      if (
                        (event.key === "Tab" || event.key === "Enter") &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        applyMention(
                          mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)],
                        );
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setMention(null);
                        return;
                      }
                    }
                    const target = event.currentTarget;
                    const atStart =
                      target.selectionStart === 0 && target.selectionEnd === 0;
                    const singleLine = !input.includes("\n");
                    if (
                      event.key === "ArrowUp" &&
                      !event.shiftKey &&
                      inputHistory.length > 0 &&
                      (input.length === 0 || atStart || singleLine)
                    ) {
                      event.preventDefault();
                      recallInput(-1);
                      return;
                    }
                    if (
                      event.key === "ArrowDown" &&
                      !event.shiftKey &&
                      historyIndex >= 0
                    ) {
                      event.preventDefault();
                      recallInput(1);
                      return;
                    }
                    if (event.key === "Escape" && historyIndex >= 0) {
                      event.preventDefault();
                      setHistoryIndex(-1);
                      setInput(draftInputRef.current);
                      return;
                    }
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={1}
                  enterKeyHint="send"
                  placeholder={
                    active
                      ? "插话给 " + bot.name + "，当前任务不会中断…"
                      : workspaceMode
                        ? "随便问问"
                        : "给 " + bot.name + " 发消息…"
                  }
                  className="thin-scroll max-h-48 min-h-[52px] w-full resize-none bg-transparent px-5 py-[15px] text-[16px] leading-7 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                />
                <div className="flex items-center gap-1.5 px-3 pb-2.5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full max-sm:h-11 max-sm:w-11 text-zinc-600 transition hover:bg-black/[0.06] hover:text-zinc-900"
                    aria-label="添加附件"
                    title="添加文件或图片"
                  >
                    <PlusIcon size={18} />
                  </button>
                  {canScreenCapture ? (
                    <button
                      type="button"
                      onClick={() => void capture.start()}
                      disabled={capture.busy}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full max-sm:h-11 max-sm:w-11 text-zinc-600 transition hover:bg-black/[0.06] hover:text-zinc-900 disabled:opacity-50"
                      aria-label="截图"
                      title="截图（框选、标注后作为图片发送）"
                    >
                      <ScreenshotIcon size={18} />
                    </button>
                  ) : null}
                  {onVoiceCall ? (
                    <button
                      type="button"
                      onClick={onVoiceCall}
                      data-testid="open-voice-call-composer"
                      aria-label="语音通话"
                      title={
                        voiceCallReady === false
                          ? "语音通话（未配置，点击前往设置）"
                          : "语音通话"
                      }
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full max-sm:hidden text-zinc-600 transition hover:bg-black/[0.06] hover:text-zinc-900"
                    >
                      <MicIcon size={17} />
                    </button>
                  ) : null}
                  {voice.input && canListen ? (
                    <button
                      type="button"
                      onClick={toggleListening}
                      aria-label={listening ? "停止语音输入" : "语音输入"}
                      title={listening ? "停止语音输入" : "语音输入"}
                      className={
                        "flex h-9 w-9 shrink-0 items-center justify-center rounded-full max-sm:h-11 max-sm:w-11 transition " +
                        (listening
                          ? "bg-rose-500 text-white"
                          : "text-zinc-600 hover:bg-black/[0.06] hover:text-zinc-900")
                      }
                    >
                      <MicIcon size={17} />
                    </button>
                  ) : null}
                  <div className="ml-auto flex min-w-0 items-center gap-1.5">
                    <ModelContextPopups
                      model={panels}
                      meta={meta}
                      contextUsage={contextUsage}
                      onOpenSettings={openSettings}
                    />

                    <span
                      className="mx-0.5 h-5 w-px shrink-0 bg-black/[0.08]"
                      aria-hidden="true"
                    />
                    {active ? (
                      <button
                        type="button"
                        onClick={() => void stop()}
                        disabled={stopping}
                        aria-label={stopping ? "停止中" : "停止"}
                        title={stopping ? "停止中" : "停止"}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full max-sm:h-11 max-sm:w-11 border border-black/[0.12] bg-white text-zinc-700 transition hover:bg-black/[0.04] hover:text-zinc-900 disabled:opacity-50"
                      >
                        <StopIcon size={12} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void send()}
                      disabled={(!input.trim() && attachments.length === 0) || (sending && !active) || attachments.some((item) => item.uploading)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full max-sm:h-11 max-sm:w-11 bg-zinc-900 text-white shadow-sm transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-30"
                      aria-label="发送"
                      title="发送"
                    >
                      <ArrowUpIcon size={17} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
  );
}
