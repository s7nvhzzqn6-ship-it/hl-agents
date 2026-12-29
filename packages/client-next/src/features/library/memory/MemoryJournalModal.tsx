import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../core/index.ts";
import {
  Button,
  FieldLabel,
  Input,
  Modal,
  Textarea,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { todayLocal } from "./helpers.ts";

export function MemoryJournalModal({
  botId,
  open,
  onClose,
}: {
  botId: string;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [date, setDate] = useState(todayLocal());
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDate(todayLocal());
    setTitle("");
    setText("");
    setError(null);
  }, [open]);

  const saveMutation = useMutation({
    mutationFn: () =>
      api.recordJournal(botId, {
        text: text.trim(),
        date,
        ...(title.trim() ? { title: title.trim() } : {}),
      }),
    onSuccess: () => {
      invalidateMemory(queryClient, botId);
      toast.success("日记已记录");
      onClose();
    },
    onError: (err) => {
      const message = errorMessage(err);
      setError(message);
      toast.error(message);
    },
  });

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !saveMutation.isPending) onClose();
      }}
      title="记录日记"
      description="日记会进入情景记录与时间线，按日期归档，可被记忆整理引用。"
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saveMutation.isPending}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              if (!text.trim()) {
                setError("日记正文不能为空");
                return;
              }
              setError(null);
              saveMutation.mutate();
            }}
            loading={saveMutation.isPending}
            disabled={!text.trim()}
          >
            保存日记
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
          >
            {error}
          </div>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)]">
          <div>
            <FieldLabel htmlFor="journal-date">日期</FieldLabel>
            <Input
              id="journal-date"
              type="date"
              value={date}
              onChange={(event) => setDate(event.target.value)}
            />
          </div>
          <div>
            <FieldLabel htmlFor="journal-title">标题（可选）</FieldLabel>
            <Input
              id="journal-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={80}
              placeholder="例如：今天的进展"
            />
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="journal-text">正文</FieldLabel>
          <Textarea
            id="journal-text"
            value={text}
            onChange={(event) => setText(event.target.value)}
            maxLength={4000}
            placeholder="今天发生了什么、做了什么决定、有什么感受…"
            className="thin-scroll min-h-[200px] text-[12.5px]"
            autoFocus
          />
        </div>
      </div>
    </Modal>
  );
}
