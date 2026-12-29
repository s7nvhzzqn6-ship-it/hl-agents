import { useState } from "react";
import { Camera, RotateCcw } from "lucide-react";
import type { CheckpointView } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
} from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";
import { formatBytes, formatDateTime } from "../helpers/botHelpers.ts";
import {
  useCheckpointsQuery,
  useCreateCheckpoint,
  useRestoreCheckpoint,
} from "../hooks/useCheckpoints.ts";

export function CheckpointsSection({ botId }: { botId: string }) {
  const checkpointsQuery = useCheckpointsQuery(botId);
  const createMutation = useCreateCheckpoint(botId);
  const restoreMutation = useRestoreCheckpoint(botId);
  const [turnIndexDraft, setTurnIndexDraft] = useState("1");
  const [formError, setFormError] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<CheckpointView | null>(null);

  const checkpoints = [...(checkpointsQuery.data?.checkpoints ?? [])].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.turnIndex - a.turnIndex,
  );

  const create = () => {
    const parsed = Number.parseInt(turnIndexDraft, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setFormError("请输入大于等于 1 的对话轮次序号");
      return;
    }
    setFormError(null);
    createMutation.mutate({ turnIndex: parsed, source: "manual" });
  };

  const restore = async () => {
    if (!restoreTarget) return;
    try {
      await restoreMutation.mutateAsync(restoreTarget.id);
      setRestoreTarget(null);
    } catch {
      // 错误提示由 mutation hook 统一弹出
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-1.5">
              <Camera size={14} className="text-[var(--text-3)]" />
              创建检查点
            </CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              检查点保存会话轮次与工作区文件快照，可用于恢复到指定轮次。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[180px] flex-1">
              <FieldLabel htmlFor="checkpoint-turn-index">对话轮次序号（turnIndex）</FieldLabel>
              <Input
                id="checkpoint-turn-index"
                type="number"
                min={1}
                value={turnIndexDraft}
                onChange={(event) => {
                  setTurnIndexDraft(event.target.value);
                  setFormError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    create();
                  }
                }}
                disabled={createMutation.isPending}
                className="font-mono"
              />
            </div>
            <Button
              variant="primary"
              icon={<Camera size={14} />}
              loading={createMutation.isPending}
              onClick={create}
              className="min-h-10 sm:min-h-8"
            >
              创建检查点
            </Button>
          </div>
          {formError ? (
            <div className="rounded-lg border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">
              {formError}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle>检查点列表</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">最近检查点在前；恢复会同时截断对话与恢复工作区文件。</p>
          </div>
          <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">{checkpoints.length} 个</span>
        </CardHeader>
        <CardContent>
          {checkpointsQuery.isLoading && !checkpointsQuery.data ? (
            <LoadingState label="正在加载检查点…" />
          ) : checkpointsQuery.isError && !checkpointsQuery.data ? (
            <ErrorState
              title="加载检查点失败"
              message={errorMessage(checkpointsQuery.error)}
              onRetry={() => void checkpointsQuery.refetch()}
              className="mx-0 max-w-none"
            />
          ) : checkpoints.length === 0 ? (
            <EmptyState
              title="暂无检查点"
              description="创建检查点后可在此恢复到指定轮次与工作区文件快照。"
              className="mx-0 max-w-none"
            />
          ) : (
            <div className="space-y-2">
              {checkpoints.map((checkpoint) => (
                <div
                  key={checkpoint.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12.5px] font-medium text-[var(--text-1)]">
                        第 {checkpoint.turnIndex} 轮
                      </span>
                      <Badge tone={checkpoint.source === "manual" ? "brand" : "outline"}>
                        {checkpoint.source === "manual" ? "手动" : "自动"}
                      </Badge>
                      {checkpoint.remote ? <Badge tone="info">远端</Badge> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] tabular-nums text-[var(--text-3)]">
                      <span>{formatDateTime(checkpoint.createdAt)}</span>
                      <span>{checkpoint.fileCount} 个文件</span>
                      <span>{formatBytes(checkpoint.bytes)}</span>
                      <span className="font-mono" title={checkpoint.id}>
                        {checkpoint.id.slice(0, 12)}
                      </span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<RotateCcw size={13} />}
                    disabled={restoreMutation.isPending}
                    onClick={() => setRestoreTarget(checkpoint)}
                  >
                    恢复
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={restoreTarget !== null}
        onOpenChange={(open) => {
          if (!open && !restoreMutation.isPending) setRestoreTarget(null);
        }}
        title="恢复检查点"
        description={
          restoreTarget
            ? `将恢复到第 ${restoreTarget.turnIndex} 轮并覆盖当前工作区的 ${restoreTarget.fileCount} 个快照文件（敏感/过大文件会被跳过）。此操作不可撤销。`
            : undefined
        }
        confirmLabel="确认恢复"
        destructive
        busy={restoreMutation.isPending}
        onConfirm={restore}
      />
    </div>
  );
}
