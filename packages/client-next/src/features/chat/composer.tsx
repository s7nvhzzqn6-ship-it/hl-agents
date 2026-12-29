import { useEffect, useRef } from "react";
import { Camera, Paperclip, Send } from "lucide-react";
import { Button, IconButton, Textarea, cn } from "../../ui/kit/index.ts";
import { AttachmentChip } from "./content/attachment-chip.tsx";
import { useScreenCapture } from "./content/screen-capture.tsx";
import type { ChatComposerController } from "./use-chat-composer.ts";

export function ChatComposer({
  botName,
  composer,
  sending,
  disabled = false,
}: {
  botName: string;
  composer: ChatComposerController;
  sending: boolean;
  disabled?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const {
    draft,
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
  const capture = useScreenCapture((file) => {
    void addFiles([file]);
  });
  const canScreenCapture =
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const uploading = attachments.some((item) => item.uploading);
  const canSubmit =
    !disabled && !sending && !uploading && (draft.trim().length > 0 || attachments.length > 0);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const fit = (): void => {
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 200) + "px";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [draft]);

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
    void submit();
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
      <div
        className={cn(
          "rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] shadow-[var(--shadow-1)] transition focus-within:border-[var(--focus)] focus-within:ring-2 focus-within:ring-[color-mix(in_srgb,var(--focus)_16%,transparent)]",
          dragging && "border-[var(--accent)] ring-2 ring-[color-mix(in_srgb,var(--accent)_22%,transparent)]",
        )}
      >
        {dragging ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))] text-[12.5px] font-medium text-[var(--accent)]">
            松开以上传文件
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {attachments.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                botId=""
                attachment={attachment}
                pending={attachment.uploading}
                onRemove={() => removeAttachment(attachment.id)}
              />
            ))}
          </div>
        ) : null}
        <div className="flex items-end gap-1 p-1.5 pl-2">
          <Textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (files.length > 0) {
                event.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(event) => {
              const target = event.currentTarget;
              const atStart = target.selectionStart === 0 && target.selectionEnd === 0;
              const singleLine = !draft.includes("\n");
              if (
                event.key === "ArrowUp" &&
                !event.shiftKey &&
                inputHistory.length > 0 &&
                (draft.length === 0 || atStart || singleLine)
              ) {
                event.preventDefault();
                recallInput(-1);
                focusEnd();
                return;
              }
              if (event.key === "ArrowDown" && !event.shiftKey && historyIndex >= 0) {
                event.preventDefault();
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
                event.preventDefault();
                handleSubmit();
              }
            }}
            rows={1}
            enterKeyHint="send"
            data-testid="composer-input"
            disabled={disabled}
            placeholder={`给 ${botName} 发消息…`}
            aria-label="输入消息"
            className="thin-scroll min-h-[40px] max-h-[200px] flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[16px] leading-6 shadow-none focus:border-transparent focus:ring-0 sm:pointer-fine:text-[13.5px]"
          />
          <Button
            type="submit"
            variant="primary"
            size="md"
            className="h-9 w-9 shrink-0 rounded-xl px-0"
            disabled={!canSubmit}
            loading={sending}
            aria-label="发送消息"
            icon={!sending ? <Send size={15} /> : undefined}
            onMouseDown={(event) => event.preventDefault()}
          />
        </div>
        <div className="flex items-center gap-1 px-2 pb-1.5">
          <IconButton
            label="添加附件"
            tooltip="添加文件或图片"
            className="h-8 w-8 rounded-lg"
            disabled={disabled}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={15} />
          </IconButton>
          {canScreenCapture ? (
            <IconButton
              label="截图"
              tooltip="截图（框选、标注后作为图片发送）"
              className="h-8 w-8 rounded-lg"
              disabled={disabled || capture.busy}
              onClick={() => void capture.start()}
            >
              <Camera size={15} />
            </IconButton>
          ) : null}
          <span className="ml-auto hidden text-[11px] text-[var(--text-3)] sm:inline">
            Enter 发送 · Shift+Enter 换行
          </span>
          <span className={cn("truncate text-[11px] sm:hidden", sending && "text-[var(--text-2)]")}>
            {sending ? "正在发送…" : uploading ? "附件上传中…" : "Enter 发送"}
          </span>
          <span className={cn("hidden truncate text-[11px] text-[var(--text-3)] sm:inline-flex", sending && "text-[var(--text-2)]")}>
            {sending ? "正在发送…" : uploading ? "附件上传中…" : "内容由 AI 生成，请核对重要信息"}
          </span>
        </div>
      </div>
    </form>
  );
}
