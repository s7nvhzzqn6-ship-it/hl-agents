import { useCallback, useEffect, useRef, useState } from "react";
import type { AttachmentView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import {
  INPUT_HISTORY_LIMIT,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  errorMessage,
  loadInputHistory,
  saveInputHistory,
  type PendingAttachment,
} from "./helpers.ts";

/**
 * 输入框控制器：草稿、附件上传、拖拽/粘贴、输入历史与重试恢复。
 * 附件对象包含本地预览字段，发送前会剥离，只把 AttachmentView 交给宿主。
 */
export function useChatComposer({
  botId,
  onSend,
}: {
  botId: string;
  onSend: (text: string, attachments: AttachmentView[]) => Promise<boolean>;
}) {
  const [draft, setDraftState] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  const uploadSlotsRef = useRef(0);
  const historyDraftRef = useRef("");

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => {
    setInputHistory(loadInputHistory(botId));
    setHistoryIndex(-1);
    historyDraftRef.current = "";
  }, [botId]);

  useEffect(() => {
    return () => {
      for (const item of attachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const setDraft = useCallback((next: string | ((current: string) => string)) => {
    setHistoryIndex(-1);
    historyDraftRef.current = "";
    setDraftState(next);
  }, []);

  const onDraftChange = useCallback((value: string) => {
    setHistoryIndex(-1);
    historyDraftRef.current = "";
    setDraftState(value);
  }, []);

  const addFiles = useCallback(
    async (files: File[]): Promise<void> => {
      if (!botId) return;
      const selected = files.filter((file) => file.size > 0);
      if (selected.length === 0) return;
      const remaining = MAX_ATTACHMENTS - attachmentsRef.current.length - uploadSlotsRef.current;
      if (remaining <= 0) {
        toast.error(`最多添加 ${MAX_ATTACHMENTS} 个附件`);
        return;
      }
      const batch = selected.slice(0, remaining);
      uploadSlotsRef.current += batch.length;
      try {
        for (const file of batch) {
          if (file.size > MAX_ATTACHMENT_BYTES) {
            toast.error(`${file.name || "文件"} 超过 50 MB，已跳过`);
            continue;
          }
          const localId = "local-" + Math.random().toString(36).slice(2);
          const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
          const pending: PendingAttachment = {
            id: localId,
            name: file.name || "file",
            mime: file.type || "application/octet-stream",
            size: file.size,
            path: "",
            uploading: true,
            ...(previewUrl ? { previewUrl } : {}),
          };
          setAttachments((current) => [...current, pending]);
          try {
            const uploaded = await api.upload(botId, file);
            setAttachments((current) =>
              current.map((item) =>
                item.id === localId ? { ...uploaded, ...(previewUrl ? { previewUrl } : {}) } : item,
              ),
            );
          } catch (caught) {
            setAttachments((current) => current.filter((item) => item.id !== localId));
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            toast.error(`上传失败：${errorMessage(caught)}`);
          }
        }
      } finally {
        uploadSlotsRef.current -= batch.length;
      }
    },
    [botId],
  );

  const removeAttachment = useCallback((id: string) => {
    setAttachments((current) => {
      const target = current.find((item) => item.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return current.filter((item) => item.id !== id);
    });
  }, []);

  const rememberInput = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      setHistoryIndex(-1);
      historyDraftRef.current = "";
      setInputHistory((current) => {
        if (current[current.length - 1] === trimmed) return current;
        const next = [...current, trimmed].slice(-INPUT_HISTORY_LIMIT);
        saveInputHistory(botId, next);
        return next;
      });
    },
    [botId],
  );

  const submit = useCallback(async (): Promise<boolean> => {
    const text = draft.trim();
    const ready = attachments.filter((item) => !item.uploading && item.path);
    if (!text && ready.length === 0) return false;
    if (attachments.some((item) => item.uploading)) {
      toast.error("附件还在上传中，请稍候");
      return false;
    }
    const command = /^\/([^\s/]{1,24})$/.exec(text);
    if (command && ready.length === 0) {
      const name = command[1]!.toLowerCase();
      const serverCommands = [
        "compact",
        "压缩",
        "openui",
        "openui-demo",
        "ui-demo",
        "界面演示",
      ];
      if (!serverCommands.includes(name)) {
        if (name === "computer" || name === "电脑操作" || name === "电脑") {
          try {
            const result = await api.computerCommand(botId);
            toast.success(result.message);
            setDraftState("");
            setHistoryIndex(-1);
            historyDraftRef.current = "";
            return true;
          } catch (caught) {
            toast.error(errorMessage(caught));
            return false;
          }
        }
        toast.error(
          `未知命令 /${command[1]}；可用命令：/compact、/压缩、/openui、/computer`,
        );
        return false;
      }
    }
    const sent: AttachmentView[] = ready.map(({ uploading: _uploading, previewUrl: _preview, ...item }) => item);
    const previousDraft = draft;
    const previousAttachments = attachments;
    setDraftState("");
    setAttachments([]);
    setHistoryIndex(-1);
    historyDraftRef.current = "";
    const ok = await onSend(text, sent);
    if (ok) {
      rememberInput(text);
      for (const item of previousAttachments) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    } else {
      setDraftState((current) => current || previousDraft);
      setAttachments((current) => (current.length > 0 ? current : previousAttachments));
    }
    return ok;
  }, [attachments, draft, onSend, rememberInput]);

  const recallInput = useCallback(
    (direction: -1 | 1): void => {
      if (inputHistory.length === 0) return;
      if (direction === -1) {
        if (historyIndex === -1) {
          historyDraftRef.current = draft;
          const nextIndex = inputHistory.length - 1;
          setHistoryIndex(nextIndex);
          setDraftState(inputHistory[nextIndex] ?? "");
        } else if (historyIndex > 0) {
          setHistoryIndex(historyIndex - 1);
          setDraftState(inputHistory[historyIndex - 1] ?? "");
        }
      } else if (historyIndex === -1) {
        return;
      } else if (historyIndex < inputHistory.length - 1) {
        setHistoryIndex(historyIndex + 1);
        setDraftState(inputHistory[historyIndex + 1] ?? "");
      } else {
        setHistoryIndex(-1);
        setDraftState(historyDraftRef.current);
      }
    },
    [draft, historyIndex, inputHistory],
  );

  const resetHistory = useCallback(() => {
    if (historyIndex < 0) return;
    setHistoryIndex(-1);
    setDraftState(historyDraftRef.current);
  }, [historyIndex]);

  return {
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
  };
}

export type ChatComposerController = ReturnType<typeof useChatComposer>;
