import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { History } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Button, EmptyState, ErrorState, LoadingState, Modal } from "../../../ui/index.ts";
import { errorMessage, formatDateTime } from "../shared.tsx";

export function KnowledgeHistoryModal({
  botId,
  docId,
  docTitle,
  open,
  onClose,
}: {
  botId: string;
  docId: string | null;
  docTitle?: string;
  open: boolean;
  onClose: () => void;
}) {
  const [selectedHash, setSelectedHash] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSelectedHash(null);
    }
  }, [open, docId]);

  const commitsQuery = useQuery({
    queryKey: ["knowledge-commits", botId, docId],
    queryFn: () => api.knowledgeCommits(botId, docId ?? undefined),
    enabled: open && Boolean(botId) && Boolean(docId),
  });

  const diffQuery = useQuery({
    queryKey: ["knowledge-diff", botId, selectedHash],
    queryFn: () => api.knowledgeDiff(botId, selectedHash!),
    enabled: open && Boolean(botId) && Boolean(selectedHash),
  });

  const commits = commitsQuery.data?.commits ?? [];

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="版本历史"
      description={
        docTitle ? (
          <span className="break-words">「{docTitle}」的 Git 提交记录与差异</span>
        ) : undefined
      }
      size="xl"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      {commitsQuery.isLoading && !commitsQuery.data ? (
        <LoadingState label="正在加载提交记录…" />
      ) : commitsQuery.isError && !commitsQuery.data ? (
        <ErrorState
          title="提交记录加载失败"
          message={errorMessage(commitsQuery.error)}
          onRetry={() => void commitsQuery.refetch()}
        />
      ) : commits.length === 0 ? (
        <EmptyState
          icon={<History size={18} />}
          title="还没有提交记录"
          description="修改或归档知识后，会自动在知识库 Git 仓库生成一次提交。"
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,300px)_minmax(0,1fr)]">
          <div className="thin-scroll max-h-[52vh] space-y-1 overflow-y-auto pr-1">
            {commits.map((commit) => {
              const active = selectedHash === commit.hash;
              return (
                <button
                  key={commit.hash}
                  type="button"
                  onClick={() => setSelectedHash(commit.hash)}
                  className={
                    "block w-full rounded-xl border px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
                    (active
                      ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                      : "border-transparent hover:bg-[var(--surface-2)]")
                  }
                >
                  <div className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
                    {commit.subject || "(无提交说明)"}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--text-3)]">
                    <span>{commit.hash.slice(0, 8)}</span>
                    <span>·</span>
                    <span>{formatDateTime(commit.date)}</span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="min-h-[200px] rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            {!selectedHash ? (
              <p className="py-10 text-center text-[12px] text-[var(--text-3)]">
                从左侧选择一次提交查看差异
              </p>
            ) : diffQuery.isLoading && !diffQuery.data ? (
              <LoadingState label="正在加载差异…" />
            ) : diffQuery.isError ? (
              <ErrorState
                title="差异加载失败"
                message={errorMessage(diffQuery.error)}
                onRetry={() => void diffQuery.refetch()}
              />
            ) : (
              <pre className="thin-scroll max-h-[48vh] overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-5 text-[var(--text-1)]">
                {diffQuery.data?.diff || "(这次提交没有文本差异)"}
              </pre>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
