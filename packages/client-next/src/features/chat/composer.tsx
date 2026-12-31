import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BotSummary, ContextUsageView } from "@hl/contracts";
import { AtSign, Camera, Paperclip, Plus, Scissors, Send, Square } from "lucide-react";
import { Avatar, Button, IconButton, Textarea, cn } from "../../ui/kit/index.ts";
import { CameraCaptureDialog, Modal } from "../../ui/overlays/index.ts";
import { AttachmentChip } from "./content/attachment-chip.tsx";
import { useScreenCapture } from "./content/screen-capture.tsx";
import { desktopScreenshotBridge } from "../platform/desktop-bridge.ts";
import { loadQuickCommands, type QuickCommand } from "./helpers.ts";
import { ContextUsageButton, ModelPicker } from "./model-picker.tsx";
import type { ChatComposerController } from "./use-chat-composer.ts";

interface SuggestionRange {
  query: string;
  start: number;
  end: number;
}

function mentionToken(entry: BotSummary): string {
  return /\s/.test(entry.name) ? entry.id : entry.name;
}

function useMobileComposerInteraction(): boolean {
  const query = "(max-width: 639px), (pointer: coarse)";
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(query).matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = (): void => setMatches(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    media.addListener(update);
    return () => media.removeListener(update);
  }, []);
  return matches;
}

function AttachmentAction({
  icon,
  title,
  subtitle,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  subtitle: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5 text-left transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--surface-2)] text-[var(--text-2)]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-[var(--text-1)]">{title}</span>
        <span className="mt-0.5 block text-[11.5px] leading-4 text-[var(--text-3)]">{subtitle}</span>
      </span>
    </button>
  );
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  const index = lower.indexOf(query);
  if (index < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded-sm bg-[color-mix(in_srgb,var(--accent)_22%,transparent)] px-0.5 text-[var(--text-1)]">
        {text.slice(index, index + query.length)}
      </mark>
      {text.slice(index + query.length)}
    </>
  );
}

export function ChatComposer({
  botId,
  botName,
  botModel,
  bots,
  contextUsage,
  composer,
  sending,
  running = false,
  stopping = false,
  onStop,
  disabled = false,
}: {
  botId: string;
  botName: string;
  botModel?: string;
  bots: BotSummary[];
  contextUsage?: ContextUsageView;
  composer: ChatComposerController;
  sending: boolean;
  running?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  disabled?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const skipSelectSyncRef = useRef(false);
  const suggestionsDismissedRef = useRef(false);
  const {
    draft,
    setDraft,
    onDraftChange,
    attachments,
    dragging,
    setDragging,
    addFiles,
    removeAttachment,
    submit,
    recallInput,
    resetHistory,
    historyIndex,
    inputHistory,
  } = composer;
  const [mention, setMention] = useState<SuggestionRange | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slash, setSlash] = useState<SuggestionRange | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [quickCommands] = useState<QuickCommand[]>(() => loadQuickCommands());
  const mobileInteraction = useMobileComposerInteraction();
  const capture = useScreenCapture((file) => {
    void addFiles([file]);
  });
  const desktopScreenshot = desktopScreenshotBridge();
  useEffect(() => {
    if (!desktopScreenshot?.onCapture) return;
    return desktopScreenshot.onCapture((payload) => {
      try {
        const binary = atob(payload.base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        const file = new File([bytes], payload.name || "screenshot.png", {
          type: payload.mime || "image/png",
        });
        void addFiles([file]);
      } catch (error) {
        console.error("desktop screenshot decode failed", error);
      }
    });
  }, [desktopScreenshot, addFiles]);
  const startScreenCapture = (): void => {
    if (desktopScreenshot) {
      void desktopScreenshot
        .capture()
        .then((result) => {
          if (!result?.ok) capture.reportError(result?.message || "截图失败");
        })
        .catch((error) => {
          capture.reportError(error instanceof Error ? error.message : "截图失败");
        });
      return;
    }
    void capture.start();
  };
  const canScreenCapture =
    Boolean(desktopScreenshot) ||
    (typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getDisplayMedia === "function");
  const uploading = attachments.some((item) => item.uploading);
  const canSubmit =
    !disabled && !sending && !uploading && (draft.trim().length > 0 || attachments.length > 0);
  const hasMentionTargets = bots.some((entry) => entry.id !== botId && entry.status === "active");

  const mentionCandidates = useMemo(() => {
    if (!mention) return [];
    return bots
      .filter(
        (entry) =>
          entry.id !== botId &&
          entry.status === "active" &&
          (entry.name.toLowerCase().includes(mention.query) ||
            entry.id.toLowerCase().includes(mention.query) ||
            (entry.alias ?? "").toLowerCase().includes(mention.query)),
      )
      .slice(0, 6);
  }, [bots, botId, mention]);

  const slashCandidates = useMemo(() => {
    if (!slash) return [];
    return quickCommands
      .filter(
        (command) =>
          command.name.toLowerCase().includes(slash.query) ||
          command.text.toLowerCase().includes(slash.query),
      )
      .slice(0, 6);
  }, [slash, quickCommands]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const fit = (): void => {
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      const maxHeight = mobileInteraction
        ? Math.max(88, Math.min(132, Math.floor(viewportHeight * 0.32)))
        : 240;
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, maxHeight) + "px";
    };
    fit();
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", fit);
    };
  }, [draft, mobileInteraction]);

  useEffect(() => {
    if (!draft) {
      setMention(null);
      setSlash(null);
    }
  }, [draft]);

  // 进入对话 / 切换 Bot 后桌面端自动聚焦输入框；触屏设备不主动弹键盘。
  useEffect(() => {
    if (disabled) return;
    const el = textareaRef.current;
    if (!el) return;
    const finePointer =
      typeof window.matchMedia === "function" && window.matchMedia("(pointer: fine)").matches;
    if (!finePointer) return;
    el.focus();
  }, [disabled]);

  const syncSuggestions = (value: string, cursor: number): void => {
    const before = value.slice(0, cursor);
    const mentionMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (mentionMatch) {
      const query = mentionMatch[1]!.toLowerCase();
      setMention({ query, start: cursor - query.length - 1, end: cursor });
      setMentionIndex(0);
      setSlash(null);
      return;
    }
    setMention(null);
    const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    if (slashMatch) {
      const query = slashMatch[1]!.toLowerCase();
      setSlash({ query, start: cursor - query.length - 1, end: cursor });
      setSlashIndex(0);
      return;
    }
    setSlash(null);
  };

  const applySuggestion = (next: string, caret: number): void => {
    skipSelectSyncRef.current = true;
    suggestionsDismissedRef.current = false;
    setDraft(next);
    setMention(null);
    setSlash(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
      window.setTimeout(() => {
        skipSelectSyncRef.current = false;
      }, 0);
    });
  };

  const applyMention = (target: BotSummary): void => {
    if (!mention) return;
    const before = draft.slice(0, mention.start);
    const after = draft.slice(mention.end);
    const insert = `@${mentionToken(target)} `;
    applySuggestion(before + insert + after, before.length + insert.length);
  };

  const applyQuickCommand = (command: QuickCommand): void => {
    if (!slash) return;
    const before = draft.slice(0, slash.start);
    const after = draft.slice(slash.end);
    applySuggestion(before + command.text + after, before.length + command.text.length);
  };

  const focusEnd = (): void => {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  };

  const handleSubmit = (): void => {
    if (!canSubmit) return;
    setMention(null);
    setSlash(null);
    void submit();
  };

  const openMentionPicker = (): void => {
    if (disabled || !hasMentionTargets) return;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? start;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const separator = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const tokenStart = before.length + separator.length;
    const next = before + separator + "@" + after;
    skipSelectSyncRef.current = true;
    suggestionsDismissedRef.current = false;
    setDraft(next);
    setSlash(null);
    setMention({ query: "", start: tokenStart, end: tokenStart + 1 });
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (!target) return;
      target.focus();
      const caret = tokenStart + 1;
      target.setSelectionRange(caret, caret);
      window.setTimeout(() => {
        skipSelectSyncRef.current = false;
      }, 0);
    });
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
      className="relative w-full"
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (disabled) return;
        void addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {capture.overlay}
      <CameraCaptureDialog
        open={cameraOpen}
        onOpenChange={setCameraOpen}
        onCapture={(file) => {
          void addFiles([file]);
        }}
      />
      <Modal
        open={attachMenuOpen}
        onOpenChange={setAttachMenuOpen}
        title="添加附件"
        description="选择图片、文件、拍照或截图"
        size="sm"
      >
        <div className="space-y-1.5">
          <AttachmentAction
            icon={<Paperclip size={17} />}
            title="文件或图片"
            subtitle="从相册或文件中选择"
            onClick={() => {
              setAttachMenuOpen(false);
              fileInputRef.current?.click();
            }}
          />
          <AttachmentAction
            icon={<Camera size={17} />}
            title="拍照或录像"
            subtitle="使用摄像头拍摄并上传"
            onClick={() => {
              setAttachMenuOpen(false);
              setCameraOpen(true);
            }}
          />
          {canScreenCapture ? (
            <AttachmentAction
              icon={<Scissors size={17} />}
              title="截图"
              subtitle="框选、标注后作为图片发送"
              onClick={() => {
                setAttachMenuOpen(false);
                startScreenCapture();
              }}
            />
          ) : null}
        </div>
      </Modal>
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
      {slash ? (
        <div
          role="listbox"
          aria-label="快捷指令"
          data-testid="slash-command-menu"
          className="thin-scroll absolute bottom-full left-0 right-0 z-30 mb-2 max-h-[min(40dvh,380px)] w-full overflow-y-auto rounded-xl border border-[var(--hairline)] bg-[var(--elevated)] p-1.5 shadow-[var(--shadow-2)] sm:right-auto sm:w-[min(20rem,calc(100vw-2rem))] sm:max-h-none sm:overflow-visible"
        >
          <div className="px-2 pb-1 pt-1 text-[11px] text-[var(--text-3)]">
            快捷指令 · /{slash.query}
          </div>
          {slashCandidates.length === 0 ? (
            <div className="px-2 py-2.5 text-[12px] text-[var(--text-3)]">
              没有匹配的快捷指令
            </div>
          ) : (
            slashCandidates.map((command, index) => (
              <button
                key={command.id}
                type="button"
                role="option"
                aria-selected={index === slashIndex}
                data-testid="slash-command-option"
                onMouseEnter={() => setSlashIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyQuickCommand(command)}
                className={cn(
                  "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition sm:min-h-0",
                  index === slashIndex
                    ? "bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)]"
                    : "hover:bg-[color-mix(in_srgb,var(--text-1)_4%,transparent)]",
                )}
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] font-mono text-[12px] text-[var(--text-3)]">
                  /
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium text-[var(--text-1)]">
                    <HighlightMatch text={command.name} query={slash.query} />
                  </span>
                  <span className="block truncate text-[11px] text-[var(--text-3)]">
                    <HighlightMatch text={command.text.replace(/\s+/g, " ").trim()} query={slash.query} />
                  </span>
                </span>
              </button>
            ))
          )}
          {slashCandidates.length > 0 ? (
            <div className="mt-1 hidden items-center gap-2 border-t border-[var(--hairline)] px-2 pb-0.5 pt-1.5 text-[10.5px] text-[var(--text-3)] sm:flex">
              <span>↑↓ 选择</span>
              <span>Tab/Enter 确认</span>
              <span className="ml-auto">Esc 关闭</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {mention ? (
        <div
          role="listbox"
          aria-label="选择要 @ 的 Bot"
          data-testid="mention-menu"
          className="thin-scroll absolute bottom-full left-0 right-0 z-30 mb-2 max-h-[min(40dvh,380px)] w-full overflow-y-auto rounded-xl border border-[var(--hairline)] bg-[var(--elevated)] p-1.5 shadow-[var(--shadow-2)] sm:right-auto sm:w-[min(18rem,calc(100vw-2rem))] sm:max-h-none sm:overflow-visible"
        >
          <div className="px-2 pb-1 pt-1 text-[11px] text-[var(--text-3)]">发送给其他 Bot</div>
          {mentionCandidates.length === 0 ? (
            <div className="px-2 py-2.5 text-[12px] text-[var(--text-3)]">没有匹配的 Bot</div>
          ) : (
            mentionCandidates.map((candidate, index) => (
              <button
                key={candidate.id}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                data-testid="mention-option"
                onMouseEnter={() => setMentionIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyMention(candidate)}
                className={cn(
                  "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition sm:min-h-0",
                  index === mentionIndex
                    ? "bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)]"
                    : "hover:bg-[color-mix(in_srgb,var(--text-1)_4%,transparent)]",
                )}
              >
                <Avatar name={candidate.name} seed={candidate.id} size={24} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium text-[var(--text-1)]">
                    <HighlightMatch text={candidate.name} query={mention.query} />
                  </span>
                  <span className="block truncate font-mono text-[11px] text-[var(--text-3)]">
                    @<HighlightMatch text={mentionToken(candidate)} query={mention.query} />
                  </span>
                </span>
              </button>
            ))
          )}
          {mentionCandidates.length > 0 ? (
            <div className="mt-1 hidden items-center gap-2 border-t border-[var(--hairline)] px-2 pb-0.5 pt-1.5 text-[10.5px] text-[var(--text-3)] sm:flex">
              <span>↑↓ 选择</span>
              <span>Tab/Enter 确认</span>
              <span className="ml-auto">Esc 关闭</span>
            </div>
          ) : null}
        </div>
      ) : null}
      <div
        className={cn(
          "relative rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] shadow-[var(--shadow-1)] transition focus-within:border-[var(--focus)] focus-within:ring-2 focus-within:ring-[color-mix(in_srgb,var(--focus)_16%,transparent)]",
          dragging && "border-[var(--accent)] ring-2 ring-[color-mix(in_srgb,var(--accent)_22%,transparent)]",
        )}
      >
        {dragging ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))] text-[12.5px] font-medium text-[var(--accent)]">
            松开以上传文件
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="thin-scroll flex gap-1.5 overflow-x-auto px-3 pb-1 pt-3 sm:flex-wrap sm:overflow-visible sm:pb-0">
            {attachments.map((attachment) => (
              <div key={attachment.id} className="shrink-0">
                <AttachmentChip
                  botId=""
                  attachment={attachment}
                  pending={attachment.uploading}
                  onRemove={() => removeAttachment(attachment.id)}
                />
              </div>
            ))}
          </div>
        ) : null}
        <Textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => {
              const target = event.currentTarget;
              suggestionsDismissedRef.current = false;
              onDraftChange(target.value);
              syncSuggestions(target.value, target.selectionStart ?? target.value.length);
            }}
            onSelect={(event) => {
              if (skipSelectSyncRef.current || suggestionsDismissedRef.current) return;
              const target = event.currentTarget;
              syncSuggestions(target.value, target.selectionStart ?? target.value.length);
            }}
            onBlur={() => {
              setMention(null);
              setSlash(null);
            }}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (files.length > 0) {
                event.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(event) => {
              const target = event.currentTarget;
              if (
                (event.metaKey || event.ctrlKey) &&
                event.key === "Enter" &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                handleSubmit();
                return;
              }
              if (event.key === "Escape" && (slash || mention)) {
                event.preventDefault();
                suggestionsDismissedRef.current = true;
                setSlash(null);
                setMention(null);
                return;
              }
              if (slash && slashCandidates.length > 0) {
                const count = slashCandidates.length;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSlashIndex((index) => (index + 1) % count);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSlashIndex((index) => (index - 1 + count) % count);
                  return;
                }
                if (
                  (event.key === "Tab" || (event.key === "Enter" && !mobileInteraction)) &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  const selected = slashCandidates[Math.min(slashIndex, count - 1)]!;
                  if (
                    event.key === "Enter" &&
                    /^\/(compact|压缩|openui|openui-demo|ui-demo|界面演示|computer|电脑操作|电脑)$/i.test(
                      draft.trim(),
                    )
                  ) {
                    event.preventDefault();
                    setMention(null);
                    setSlash(null);
                    handleSubmit();
                    return;
                  }
                  event.preventDefault();
                  applyQuickCommand(selected);
                  return;
                }
              }
              if (mention && mentionCandidates.length > 0) {
                const count = mentionCandidates.length;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setMentionIndex((index) => (index + 1) % count);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setMentionIndex((index) => (index - 1 + count) % count);
                  return;
                }
                if (
                  (event.key === "Tab" || (event.key === "Enter" && !mobileInteraction)) &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  const selected = mentionCandidates[Math.min(mentionIndex, count - 1)]!;
                  applyMention(selected);
                  return;
                }
              }
              const atStart = target.selectionStart === 0 && target.selectionEnd === 0;
              const singleLine = !draft.includes("\n");
              if (
                event.key === "ArrowUp" &&
                !event.shiftKey &&
                inputHistory.length > 0 &&
                (draft.length === 0 || atStart || singleLine)
              ) {
                event.preventDefault();
                setMention(null);
                setSlash(null);
                recallInput(-1);
                focusEnd();
                return;
              }
              if (event.key === "ArrowDown" && !event.shiftKey && historyIndex >= 0) {
                event.preventDefault();
                setMention(null);
                setSlash(null);
                recallInput(1);
                focusEnd();
                return;
              }
              if (event.key === "Escape" && historyIndex >= 0) {
                event.preventDefault();
                resetHistory();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                if (mobileInteraction) return;
                event.preventDefault();
                handleSubmit();
              }
            }}
            rows={1}
            enterKeyHint={mobileInteraction ? "enter" : "send"}
            data-testid="composer-input"
            disabled={disabled}
            placeholder={
              mobileInteraction
                ? `给 ${botName} 发消息…`
                : `给 ${botName} 发消息…（@ 提及，/ 指令）`
            }
            aria-label="输入消息"
            spellCheck={false}
            className="thin-scroll block min-h-[44px] max-h-[min(132px,32dvh)] w-full flex-none resize-none border-0 bg-transparent px-3.5 pb-1 pt-3 text-[16px] leading-6 shadow-none focus:border-transparent focus:ring-0 sm:min-h-[48px] sm:max-h-[240px] sm:pointer-fine:text-[13.5px]"
          />
        <div className="flex min-h-11 items-center gap-1 px-2 pb-1.5 pt-0.5 sm:min-h-9">
          {mobileInteraction ? (
            <>
              <IconButton
                label="添加附件"
                tooltip="添加文件或图片"
                className="h-11 w-11 rounded-xl"
                disabled={disabled}
                onClick={() => setAttachMenuOpen(true)}
              >
                <Plus size={18} />
              </IconButton>
              <IconButton
                label="提及其他 Bot"
                tooltip={hasMentionTargets ? "提及其他 Bot" : "暂无其他活跃 Bot"}
                className="h-11 w-11 rounded-xl"
                disabled={disabled || !hasMentionTargets}
                onMouseDown={(event) => event.preventDefault()}
                onClick={openMentionPicker}
              >
                <AtSign size={17} />
              </IconButton>
            </>
          ) : (
            <>
              <IconButton
                label="添加附件"
                tooltip="添加文件或图片"
                className="h-9 w-9 rounded-lg"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip size={15} />
              </IconButton>
              <IconButton
                label="拍照或录像"
                tooltip="拍照 / 录像（使用摄像头拍摄并上传）"
                className="h-9 w-9 rounded-lg"
                disabled={disabled}
                onClick={() => setCameraOpen(true)}
              >
                <Camera size={15} />
              </IconButton>
              {canScreenCapture ? (
                <IconButton
                  label="截图"
                  tooltip="截图（框选、标注后作为图片发送）"
                  className="h-9 w-9 rounded-lg"
                  disabled={disabled || capture.busy}
                  onClick={startScreenCapture}
                >
                  <Scissors size={15} />
                </IconButton>
              ) : null}
            </>
          )}
          <div className="ml-auto flex min-w-0 items-center gap-1.5 sm:gap-2">
            {sending || uploading ? (
              <span
                className={cn(
                  "hidden truncate text-[11px] sm:inline",
                  sending && "text-[var(--text-2)]",
                )}
              >
                {sending ? "正在发送…" : "附件上传中…"}
              </span>
            ) : null}
            {contextUsage ? <ContextUsageButton botId={botId} contextUsage={contextUsage} /> : null}
            <ModelPicker botId={botId} fallbackModel={botModel} />
            {running && onStop ? (
              <Button
                type="button"
                variant="secondary"
                size="md"
                className="h-11 w-11 shrink-0 rounded-xl px-0 sm:h-9 sm:w-9"
                loading={stopping}
                aria-label="停止生成"
                title="停止生成"
                icon={!stopping ? <Square size={13} /> : undefined}
                onClick={onStop}
              />
            ) : (
              <Button
                type="submit"
                variant="primary"
                size="md"
                className="h-11 w-11 shrink-0 rounded-xl px-0 sm:h-9 sm:w-9"
                disabled={!canSubmit}
                loading={sending}
                aria-label="发送消息"
                icon={!sending ? <Send size={15} /> : undefined}
                onMouseDown={(event) => event.preventDefault()}
              />
            )}
          </div>
        </div>
      </div>
    </form>
  );
}
