import type { Dispatch, SetStateAction } from "react";
import type { BotSummary, ReasoningEffortSetting, TurnView, WebMeta } from "@hl/protocol";
import { type ModelProvider } from "@hl/protocol";
import { BotAvatar } from "../bot-avatar.tsx";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  MicIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  StopIcon,
  WrenchIcon,
} from "../icons.tsx";
import {
  CONTEXT_PRESETS,
  EFFORT_LEVELS,
  formatChars,
  prettyModel,
  providerLabel,
  providerPreset,
} from "../ui-utils.ts";
import { AttachmentChip } from "./components.tsx";
import { displayPhaseOf, speechRecognitionCtor, type PopupPos } from "./helpers.ts";
import type { ComposerController } from "./use-composer.ts";

export interface ComposerPanels {
  contextBtnRef: { current: HTMLButtonElement | null };
  toggleContextPanel: () => void;
  contextRatio: number;
  contextUsed: number;
  contextLimit: number;
  contextColor: string;
  modelPanelRef: { current: HTMLDivElement | null };
  modelPanelOpen: boolean;
  openModelInfo: () => void;
  scheduleModelPanelClose: () => void;
  modelChipRef: { current: HTMLButtonElement | null };
  pointerTypeRef: { current: string };
  setModelPanelOpen: Dispatch<SetStateAction<boolean>>;
  openModelPanel: () => void;
  modelSaving: boolean;
  modelInfoOpen: boolean;
  botModel: string;
  modelPanelPos: PopupPos | null;
  cancelModelPanelClose: () => void;
  modelCatalog: Record<string, { provider: string; model: string; baseUrl: string }>;
  modelTerm: string;
  visibleModels: string[];
  modelOptions: string[];
  modelSearch: string;
  setModelSearch: Dispatch<SetStateAction<string>>;
  modelGroups: Array<[string, string[]]>;
  changeModel: (name: string) => Promise<void>;
  modelOverflow: number;
  setModelInfoOpen: Dispatch<SetStateAction<boolean>>;
  openSettings: () => void;
  modelInfoPos: PopupPos | null;
  modelInfoRef: { current: HTMLDivElement | null };
  effortLabel: string;
  effortIndex: number;
  effortSaving: boolean;
  setEffort: Dispatch<SetStateAction<ReasoningEffortSetting>>;
  commitEffort: (nextEffort?: ReasoningEffortSetting) => Promise<void>;
  contextChars: number;
  contextIndex: number;
  pendingContextRef: { current: number | null };
  setContextChars: Dispatch<SetStateAction<number>>;
  flushContext: () => void;
  contextPanelOpen: boolean;
  contextPanelRef: { current: HTMLDivElement | null };
  contextPanelPos: PopupPos | null;
  contextRows: Array<{ label: string; value: number; color: string }>;
  contextBarTotal: number;
  contextCustom: boolean;
  contextDraft: string;
  setContextDraft: Dispatch<SetStateAction<string>>;
  setContextDraftError: Dispatch<SetStateAction<string | null>>;
  applyCustomContext: () => void;
  contextDraftError: string | null;
}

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
  panels,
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
  panels: ComposerPanels;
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
  const {
    contextBtnRef,
    toggleContextPanel,
    contextRatio,
    contextUsed,
    contextLimit,
    contextColor,
    modelPanelRef,
    modelPanelOpen,
    openModelInfo,
    scheduleModelPanelClose,
    modelChipRef,
    pointerTypeRef,
    setModelPanelOpen,
    openModelPanel,
    modelSaving,
    modelInfoOpen,
    botModel,
    modelPanelPos,
    cancelModelPanelClose,
    modelCatalog,
    modelTerm,
    visibleModels,
    modelOptions,
    modelSearch,
    setModelSearch,
    modelGroups,
    changeModel,
    modelOverflow,
    setModelInfoOpen,
    openSettings,
    modelInfoPos,
    modelInfoRef,
    effortLabel,
    effortIndex,
    effortSaving,
    setEffort,
    commitEffort,
    contextChars,
    contextIndex,
    pendingContextRef,
    setContextChars,
    flushContext,
    contextPanelOpen,
    contextPanelRef,
    contextPanelPos,
    contextRows,
    contextBarTotal,
    contextCustom,
    contextDraft,
    setContextDraft,
    setContextDraftError,
    applyCustomContext,
    contextDraftError,
  } = panels;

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

  return (
            <div
              className={
                "relative rounded-[24px] bg-[#f6f6f4] ring-1 ring-black/[0.08] transition focus-within:bg-[#f4f4f2] focus-within:ring-black/[0.16]" +
                (dragging ? " ring-2 ring-zinc-400" : "")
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
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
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
                <div className="absolute bottom-full left-0 z-20 mb-2 w-80 overflow-hidden rounded-xl border border-black/[0.1] bg-white shadow-[0_20px_60px_-12px_rgba(0,0,0,0.18)]">
                  <div className="border-b border-black/[0.07] px-3 py-1.5 text-[11px] tracking-[0.14em] text-zinc-500">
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
                        <span className="block truncate text-[11px] text-zinc-500">
                          {command.text.replace(/\s+/g, " ")}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              {mention && mentionCandidates.length > 0 ? (
                <div className="absolute bottom-full left-0 z-20 mb-2 w-72 overflow-hidden rounded-xl border border-black/[0.1] bg-white shadow-[0_20px_60px_-12px_rgba(0,0,0,0.18)]">
                  <div className="border-b border-black/[0.07] px-3 py-1.5 text-[11px] tracking-[0.14em] text-zinc-500">
                    发送给其他 BOT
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
                        <span className="block truncate font-mono text-[11px] text-zinc-500">
                          @{mentionToken(candidate)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="rounded-[24px]">
                <textarea
                  ref={inputRef}
                  value={input}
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
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        applyQuickCommand(
                          slashCandidates[Math.min(slashIndex, slashCandidates.length - 1)]!,
                        );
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
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        applyMention(mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)]);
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
                  placeholder={
                    active
                      ? "插话给 " + bot.name + "，当前任务不会中断…"
                      : "给 " + bot.name + " 发消息…"
                  }
                  className="thin-scroll max-h-48 min-h-[52px] w-full resize-none bg-transparent px-5 py-[15px] text-[16px] leading-7 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                />
                <div className="flex items-center gap-1.5 px-3 pb-2.5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-600 transition hover:bg-black/[0.06] hover:text-zinc-900"
                    aria-label="添加附件"
                    title="添加文件或图片"
                  >
                    <PlusIcon size={18} />
                  </button>
                  {voice.input && canListen ? (
                    <button
                      type="button"
                      onClick={toggleListening}
                      aria-label={listening ? "停止语音输入" : "语音输入"}
                      title={listening ? "停止语音输入" : "语音输入"}
                      className={
                        "flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition " +
                        (listening
                          ? "bg-rose-500 text-white"
                          : "text-zinc-600 hover:bg-black/[0.06] hover:text-zinc-900")
                      }
                    >
                      <MicIcon size={17} />
                    </button>
                  ) : null}

                  <div className="ml-auto flex min-w-0 items-center gap-1.5">
                    <button
                      ref={contextBtnRef}
                      type="button"
                      onClick={toggleContextPanel}
                      aria-label={"上下文用量 " + Math.round(contextRatio * 100) + "%"}
                      title={
                        "上下文 " +
                        Math.round(contextRatio * 100) +
                        "% · " +
                        formatChars(contextUsed) +
                        " / " +
                        formatChars(contextLimit) +
                        " · 点击调整上下文预算"
                      }
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition hover:bg-black/[0.05]"
                    >
                      <svg
                        viewBox="0 0 22 22"
                        className="h-[22px] w-[22px] -rotate-90"
                        aria-hidden="true"
                      >
                        <circle
                          cx="11"
                          cy="11"
                          r="8"
                          fill="none"
                          stroke="rgba(0,0,0,0.1)"
                          strokeWidth="3"
                        />
                        {contextRatio > 0 ? (
                          <circle
                            cx="11"
                            cy="11"
                            r="8"
                            fill="none"
                            stroke={contextColor}
                            strokeWidth="3"
                            strokeLinecap="round"
                            pathLength={1}
                            strokeDasharray={contextRatio + " 1"}
                          />
                        ) : null}
                      </svg>
                    </button>
                    <div
                      className="relative min-w-0"
                      ref={modelPanelRef}
                      onMouseEnter={() => {
                        if (!modelPanelOpen) openModelInfo();
                      }}
                      onMouseLeave={scheduleModelPanelClose}
                    >
                      <button
                        ref={modelChipRef}
                        type="button"
                        onPointerDown={(event) => {
                          pointerTypeRef.current = event.pointerType;
                        }}
                        onClick={() => {
                          if (pointerTypeRef.current === "touch" && modelPanelOpen) {
                            setModelPanelOpen(false);
                          } else {
                            openModelPanel();
                          }
                        }}
                        disabled={modelSaving}
                        className="flex h-9 max-w-[180px] min-w-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 disabled:opacity-50 sm:max-w-[240px]"
                        aria-label="模型与思考强度"
                        aria-haspopup="dialog"
                        aria-expanded={modelPanelOpen || modelInfoOpen}
                        title={
                          prettyModel(botModel || meta.model) +
                          " · 点击切换模型 / 悬停查看强度与上下文"
                        }
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white">
                          <SparkleIcon size={9} />
                        </span>
                        <span className="truncate font-medium">
                          {prettyModel(botModel || meta.model)}
                        </span>
                        <ChevronDownIcon
                          size={10}
                          className={
                            "shrink-0 text-zinc-400 transition " +
                            (modelPanelOpen ? "rotate-180" : "")
                          }
                        />
                      </button>

                      {modelPanelOpen ? (
                        <div
                          className="fixed z-40 max-w-[calc(100vw-24px)]"
                          style={{
                            right: modelPanelPos?.right ?? 12,
                            bottom: modelPanelPos?.bottom ?? 80,
                            width: modelPanelPos?.width ?? 380,
                          }}
                          onMouseEnter={cancelModelPanelClose}
                          onMouseLeave={scheduleModelPanelClose}
                        >
                          <div
                            role="dialog"
                            aria-label="模型设置"
                            className="thin-scroll overflow-y-auto rounded-2xl border border-black/[0.08] bg-white shadow-[0_24px_70px_-18px_rgba(0,0,0,0.35)]"
                            style={{ maxHeight: modelPanelPos?.maxHeight ?? 560 }}
                          >
                            <div className="px-3.5 pb-3 pt-3">
                              <div className="flex items-center gap-2">
                                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-white">
                                  <SparkleIcon size={12} />
                                </span>
                                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900">
                                  {prettyModel(botModel || meta.model)}
                                </span>
                                <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-zinc-500">
                                  <span
                                    className={
                                      "h-1.5 w-1.5 rounded-full " +
                                      (active ? "bg-amber-400" : "bg-emerald-400")
                                    }
                                  />
                                  {active ? "生成中" : "空闲"}
                                </span>
                              </div>

                              <p className="mt-1 truncate text-[10.5px] text-zinc-500">
                                {providerLabel(modelCatalog[botModel || meta.model]?.provider ?? "")}{" "}
                                ·{" "}
                                <span className="font-mono">
                                  {modelCatalog[botModel || meta.model]?.model ??
                                    (botModel || meta.model)}
                                </span>
                              </p>

                              <div className="mt-3 border-t border-black/[0.06] pt-2">
                                <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-400">
                                  <span>切换模型</span>
                                  <span className="tabular-nums">
                                    {modelTerm ? visibleModels.length + " / " : ""}
                                    {modelOptions.length}
                                  </span>
                                </div>
                                {modelOptions.length > 5 ? (
                                  <div className="relative mt-1.5">
                                    <SearchIcon
                                      size={12}
                                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                                    />
                                    <input
                                      value={modelSearch}
                                      onChange={(event) => setModelSearch(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === "Escape" && modelSearch) {
                                          event.stopPropagation();
                                          setModelSearch("");
                                        }
                                      }}
                                      placeholder="搜索模型名或 ID…"
                                      aria-label="搜索模型"
                                      className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2 text-[11.5px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:ring-1 focus:ring-zinc-300"
                                    />
                                  </div>
                                ) : null}
                                <div
                                  data-testid="model-list"
                                  className="thin-scroll mt-1.5 max-h-72 space-y-2 overflow-y-auto pr-0.5"
                                >
                                  {modelOptions.length === 0 ? (
                                    <p className="px-1 py-1.5 text-[11px] text-zinc-500">
                                      模型池为空，请到全局设置里添加
                                    </p>
                                  ) : null}
                                  {modelOptions.length > 0 && visibleModels.length === 0 ? (
                                    <p className="px-1 py-1.5 text-[11px] text-zinc-500">
                                      没有匹配的模型
                                    </p>
                                  ) : null}
                                  {modelGroups.map(([provider, names]) => (
                                    <div key={provider}>
                                      <div className="sticky top-0 z-10 mb-0.5 flex items-center gap-1.5 bg-white/95 px-1 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-zinc-400 backdrop-blur">
                                        <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                                        {providerLabel(provider)}
                                        <span className="font-normal normal-case tabular-nums text-zinc-300">
                                          {names.length}
                                        </span>
                                      </div>
                                      <div className="space-y-0.5">
                                        {names.map((name) => {
                                          const current = name === (botModel || meta.model);
                                          return (
                                            <button
                                              key={name}
                                              data-testid="model-option"
                                              type="button"
                                              onClick={() => void changeModel(name)}
                                              aria-current={current ? "true" : undefined}
                                              title={name + " · " + prettyModel(name)}
                                              className={
                                                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition " +
                                                (current
                                                  ? "bg-zinc-900/[0.055] ring-1 ring-inset ring-black/[0.05]"
                                                  : "hover:bg-black/[0.04]")
                                              }
                                            >
                                              <span
                                                className={
                                                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold " +
                                                  (current
                                                    ? "bg-zinc-900 text-white"
                                                    : "bg-black/[0.04] text-zinc-500")
                                                }
                                              >
                                                {prettyModel(name).charAt(0)}
                                              </span>
                                              <span className="min-w-0 flex-1">
                                                <span className="block truncate text-[12px] font-medium leading-4 text-zinc-800">
                                                  {prettyModel(name)}
                                                </span>
                                                <span className="block truncate font-mono text-[9.5px] leading-4 text-zinc-400">
                                                  {name}
                                                </span>
                                              </span>
                                              {current ? (
                                                <span className="flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-emerald-600">
                                                  <CheckIcon size={11} /> 当前
                                                </span>
                                              ) : null}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                                {modelOverflow > 0 ? (
                                  <p className="mt-1 px-1 text-[10px] text-zinc-400">
                                    还有 {modelOverflow} 个模型未显示，输入关键词筛选
                                  </p>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setModelPanelOpen(false);
                                    setModelInfoOpen(false);
                                    openSettings();
                                  }}
                                  className="mt-2 flex w-full items-center gap-1.5 border-t border-black/[0.06] pt-2 text-[11px] text-zinc-500 transition hover:text-zinc-900"
                                >
                                  <WrenchIcon size={12} />
                                  <span className="flex-1 text-left">配置自定义模型</span>
                                  <span>›</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : null}
                      {modelInfoOpen ? (
                        <div
                          className="fixed z-40 max-w-[calc(100vw-24px)]"
                          style={{
                            right: modelInfoPos?.right ?? 12,
                            bottom: modelInfoPos?.bottom ?? 80,
                            width: modelInfoPos?.width ?? 320,
                          }}
                          onMouseEnter={cancelModelPanelClose}
                          onMouseLeave={scheduleModelPanelClose}
                        >
                          <div
                            ref={modelInfoRef}
                            role="dialog"
                            aria-label="模型详情"
                            className="rounded-2xl border border-black/[0.08] bg-white p-3.5 shadow-[0_24px_70px_-18px_rgba(0,0,0,0.35)]"
                          >
                            <div className="text-[13px] font-semibold text-zinc-900">
                              {prettyModel(botModel || meta.model)}
                            </div>
                            <div className="mt-2.5 space-y-1.5 text-[11px]">
                              <div className="flex items-center justify-between gap-3">
                                <span className="shrink-0 text-zinc-400">供应商</span>
                                <span className="truncate text-zinc-700">
                                  {providerLabel(modelCatalog[botModel || meta.model]?.provider ?? "")}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-3">
                                <span className="shrink-0 text-zinc-400">模型 ID</span>
                                <span className="truncate font-mono text-zinc-700">
                                  {modelCatalog[botModel || meta.model]?.model ??
                                    (botModel || meta.model)}
                                </span>
                              </div>
                            </div>
                            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11.5px] text-zinc-600">思考强度</span>
                                <span className="text-[11.5px] font-semibold text-zinc-900">
                                  {effortLabel}
                                </span>
                              </div>
                              <div className="mt-2 grid grid-cols-3 gap-1">
                                {EFFORT_LEVELS.map((level, index) => {
                                  const selected = index === effortIndex;
                                  return (
                                    <button
                                      key={level.value}
                                      type="button"
                                      aria-label={"思考强度 " + level.label}
                                      aria-pressed={selected}
                                      disabled={effortSaving}
                                      onClick={() => {
                                        if (selected || effortSaving) return;
                                        setEffort(level.value);
                                        void commitEffort(level.value);
                                      }}
                                      className={
                                        "h-7 rounded-lg text-[11px] transition disabled:opacity-50 " +
                                        (selected
                                          ? "bg-zinc-900 font-medium text-white"
                                          : "bg-black/[0.04] text-zinc-600 hover:bg-black/[0.08]")
                                      }
                                    >
                                      {level.label}
                                    </button>
                                  );
                                })}
                              </div>
                              {(() => {
                                const provider = modelCatalog[botModel || meta.model]?.provider;
                                if (!provider || provider === "deepseek" || provider === "openai") {
                                  return null;
                                }
                                return (
                                  <p className="mt-1.5 text-[10px] leading-4 text-zinc-400">
                                    {providerPreset(provider as ModelProvider).label} 暂未映射思考参数。
                                  </p>
                                );
                              })()}
                            </div>
                            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11.5px] text-zinc-600">上下文</span>
                                <span className="text-[11.5px] font-semibold tabular-nums text-zinc-900">
                                  {formatChars(contextChars)}
                                </span>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={CONTEXT_PRESETS.length - 1}
                                step={1}
                                value={contextIndex}
                                aria-label="上下文预算"
                                title={"上下文预算：" + formatChars(contextLimit) + " 字"}
                                onChange={(event) => {
                                  const next = CONTEXT_PRESETS[Number(event.target.value)];
                                  if (!next) return;
                                  pendingContextRef.current = next;
                                  setContextChars(next);
                                }}
                                onPointerUp={flushContext}
                                onKeyUp={flushContext}
                                onBlur={flushContext}
                                onPointerCancel={flushContext}
                                className="model-range mt-2 w-full"
                                style={
                                  {
                                    "--effort-progress":
                                      (contextIndex / (CONTEXT_PRESETS.length - 1)) * 100 + "%",
                                  } as React.CSSProperties
                                }
                              />
                              <div className="mt-1 flex justify-between text-[10px] text-zinc-400">
                                <span>128K</span>
                                <span>400K</span>
                                <span>1M</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    {contextPanelOpen ? (
                      <div
                        ref={contextPanelRef}
                        className="fixed z-40 max-w-[calc(100vw-24px)]"
                        style={{
                          right: contextPanelPos?.right ?? 12,
                          bottom: contextPanelPos?.bottom ?? 80,
                          width: contextPanelPos?.width ?? 300,
                        }}
                      >
                        <div
                          role="dialog"
                          aria-label="上下文用量"
                          className="thin-scroll overflow-y-auto rounded-2xl border border-black/[0.08] bg-white p-3.5 shadow-[0_24px_70px_-18px_rgba(0,0,0,0.35)]"
                          style={{ maxHeight: contextPanelPos?.maxHeight ?? 470 }}
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-[12.5px] font-semibold text-zinc-900">
                              上下文用量
                            </span>
                            <span className="text-[10.5px] tabular-nums text-zinc-500">
                              {formatChars(contextUsed)} / {formatChars(contextLimit)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-baseline gap-1.5">
                            <span className="text-[22px] font-semibold tabular-nums text-zinc-900">
                              {(contextRatio * 100).toFixed(1)}%
                            </span>
                            <span className="text-[10.5px] text-zinc-500">已使用</span>
                          </div>
                          <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-black/[0.06]">
                            {contextRows.map((row) => (
                              <div
                                key={row.label}
                                className={row.color}
                                title={row.label + " " + formatChars(row.value)}
                                style={{ width: (row.value / contextBarTotal) * 100 + "%" }}
                              />
                            ))}
                          </div>
                          <div className="mt-2.5 space-y-1.5">
                            {contextRows.map((row) => (
                              <div key={row.label} className="flex items-center gap-1.5 text-[11px]">
                                <span
                                  className={"h-1.5 w-1.5 shrink-0 rounded-full " + row.color}
                                />
                                <span className="min-w-0 flex-1 truncate text-zinc-600">
                                  {row.label}
                                </span>
                                <span className="shrink-0 tabular-nums text-zinc-400">
                                  ~{formatChars(row.value)}
                                </span>
                              </div>
                            ))}
                          </div>
                          <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                            <div className="flex items-center justify-between text-[11.5px]">
                              <span className="text-zinc-600">上下文预算</span>
                              <span className="font-medium tabular-nums text-zinc-900">
                                {formatChars(contextLimit)} 字
                                {contextCustom ? (
                                  <span className="ml-1 text-[10px] font-normal text-zinc-400">
                                    自定义
                                  </span>
                                ) : null}
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0}
                              max={CONTEXT_PRESETS.length - 1}
                              step={1}
                              value={contextIndex}
                              aria-label="上下文预算"
                              title={"上下文预算：" + formatChars(contextLimit) + " 字"}
                              onChange={(event) => {
                                const next = CONTEXT_PRESETS[Number(event.target.value)];
                                if (!next) return;
                                pendingContextRef.current = next;
                                setContextChars(next);
                              }}
                              onPointerUp={flushContext}
                              onKeyUp={flushContext}
                              onBlur={flushContext}
                              onPointerCancel={flushContext}
                              className="model-range mt-2 w-full"
                              style={
                                {
                                  "--effort-progress":
                                    (contextIndex / (CONTEXT_PRESETS.length - 1)) * 100 + "%",
                                } as React.CSSProperties
                              }
                            />
                            <div className="mt-1 flex justify-between text-[10px] text-zinc-400">
                              <span>128K</span>
                              <span>400K</span>
                              <span>1M</span>
                            </div>
                            <div className="mt-2 flex items-center gap-1.5">
                              <span className="shrink-0 text-[10.5px] text-zinc-400">自定义</span>
                              <input
                                type="number"
                                min={32}
                                max={2000}
                                step={1}
                                value={contextDraft}
                                onChange={(event) => {
                                  setContextDraft(event.target.value);
                                  setContextDraftError(null);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    event.preventDefault();
                                    applyCustomContext();
                                  }
                                }}
                                onBlur={applyCustomContext}
                                aria-label="自定义上下文预算（K 字）"
                                className="h-7 min-w-0 flex-1 rounded-lg border border-black/[0.1] bg-white px-2 text-[11.5px] tabular-nums text-zinc-800 focus:outline-none focus:ring-1 focus:ring-zinc-300"
                              />
                              <span className="shrink-0 text-[10.5px] text-zinc-400">K 字</span>
                              <button
                                type="button"
                                onClick={applyCustomContext}
                                className="h-7 shrink-0 rounded-lg bg-zinc-900 px-2.5 text-[10.5px] text-white transition hover:bg-zinc-700"
                              >
                                应用
                              </button>
                            </div>
                            {contextDraftError ? (
                              <p className="mt-1 text-[10px] text-rose-500">
                                {contextDraftError}
                              </p>
                            ) : null}
                            <p className="mt-1.5 text-[10px] leading-4 text-zinc-400">
                              到达 70% 自动摘要；预算只影响当前 Bot，圆环显示实时用量。
                            </p>
                          </div>
                        </div>
                      </div>
                    ) : null}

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
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-black/[0.12] bg-white text-zinc-700 transition hover:bg-black/[0.04] hover:text-zinc-900 disabled:opacity-50"
                      >
                        <StopIcon size={12} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void send()}
                      disabled={(!input.trim() && attachments.length === 0) || sending || attachments.some((item) => item.uploading)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white shadow-sm transition hover:scale-[1.05] disabled:cursor-not-allowed disabled:opacity-30"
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
