import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, RotateCcw } from "lucide-react";
import { api } from "../../../core/index.ts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ErrorState,
  LoadingState,
  Textarea,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";

export function MemoryContentPanel({
  botId,
  onSaved,
}: {
  botId: string;
  onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  useEffect(() => {
    setDraft(null);
    setWarning(null);
  }, [botId]);

  const contentQuery = useQuery({
    queryKey: ["memory-content", botId],
    queryFn: () => api.botMemoryContent(botId),
    enabled: Boolean(botId),
  });

  const saveMutation = useMutation({
    mutationFn: (content: string) => api.saveBotMemoryContent(botId, content),
    onSuccess: (result) => {
      queryClient.setQueryData(["memory-content", botId], { content: result.content });
      setDraft(null);
      setWarning(result.warning ?? null);
      toast.success("MEMORY.md 已保存");
      onSaved();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const content = contentQuery.data?.content ?? "";
  const value = draft ?? content;
  const dirty = draft !== null && draft !== content;

  return (
    <Card>
      <CardHeader className="flex-wrap items-center">
        <div className="min-w-0">
          <CardTitle>MEMORY.md</CardTitle>
          <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
            手写笔记与结论；自动事实投影块由系统维护，保存时不会覆盖手写之外的内容。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setDraft(null)}
            disabled={!dirty || saveMutation.isPending}
            icon={<RotateCcw size={12} />}
          >
            重置
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => saveMutation.mutate(value)}
            disabled={!dirty}
            loading={saveMutation.isPending}
            icon={<Check size={12} />}
          >
            保存
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        {warning ? (
          <div
            role="status"
            className="rounded-lg border border-[var(--warning)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]"
          >
            {warning}
          </div>
        ) : null}
        {contentQuery.isLoading && !contentQuery.data ? (
          <LoadingState label="正在读取 MEMORY.md…" />
        ) : contentQuery.isError && !contentQuery.data ? (
          <ErrorState
            title="MEMORY.md 加载失败"
            message={errorMessage(contentQuery.error)}
            onRetry={() => void contentQuery.refetch()}
          />
        ) : (
          <>
            <Textarea
              value={value}
              onChange={(event) => setDraft(event.target.value)}
              aria-label="MEMORY.md 正文"
              placeholder={"# 核心记忆\n\n## 手写笔记\n\n- …"}
              className="thin-scroll min-h-[420px] font-mono text-[12px] leading-5"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-3)]">
              <span>
                {value.length} 字{dirty ? " · 有未保存修改" : " · 已保存"}
              </span>
              <span>事实本身请在「长期事实」中管理。</span>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
