import { useCallback, useEffect, useState } from "react";
import type { CheckpointView } from "@hl/contracts";
import { Clock, Plus, RotateCcw } from "lucide-react";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../../ui/kit/index.ts";
import { Modal, toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../helpers.ts";

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

/** 检查点：列出某 Bot 的检查点，支持手动创建与恢复（恢复前二次确认）。 */
export function CheckpointDialog({
  open,
  botId,
  onClose,
  onRestored,
}: {
  open: boolean;
  botId: string;
  onClose: () => void;
  onRestored?: (turnIndex: number) => void;
}) {
  const [items, setItems] = useState<CheckpointView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingError, setLoadingError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadingError(null);
    api
      .listCheckpoints(botId)
      .then((view) => setItems(view.checkpoints))
      .catch((caught: unknown) => {
        setItems([]);
        setLoadingError(errorMessage(caught));
      });
  }, [botId]);

  useEffect(() => {
    if (!open) return;
    setItems(null);
    setError(null);
    setConfirmId(null);
    load();
  }, [open, load]);

  const createManual = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      // 手动快照记在当前轮次 0，仅用于文件级回滚锚点。
      await api.createCheckpoint(botId, { turnIndex: 0, source: "manual" });
      toast.success("已创建检查点");
      load();
    } catch (caught) {
      setError("创建检查点失败：" + errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const restore = async (id: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.restoreCheckpoint(botId, id);
      if (!result.ok) throw new Error("检查点记录已损坏");
      setConfirmId(null);
      toast.success(`已恢复到第 ${result.turnIndex} 轮`);
      onRestored?.(result.turnIndex);
      load();
    } catch (caught) {
      setError("恢复失败：" + errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="检查点"
      description="恢复对话与此之前的工作区文件；执行任务时会自动创建，也可手动创建。"
      size="lg"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={() => load()} disabled={busy}>
            刷新
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<Plus size={12} />}
            loading={busy && confirmId === null}
            disabled={busy}
            onClick={() => void createManual()}
          >
            创建检查点
          </Button>
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="space-y-3" data-testid="checkpoint-dialog">
        {error ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3.5 py-2.5 text-[12px] text-[var(--danger)]">
            {error}
          </div>
        ) : null}
        {loadingError ? (
          <ErrorState title="加载检查点失败" message={loadingError} onRetry={load} />
        ) : items === null ? (
          <LoadingState label="正在读取检查点…" />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Clock size={20} />}
            title="还没有检查点"
            description="执行任务时会自动创建检查点，也可以点下方「创建检查点」手动保存当前时点。"
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((cp) => (
              <li
                key={cp.id}
                className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3.5 py-3"
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-3)]">
                  <Clock size={14} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-[var(--text-1)]">
                    <span>{formatTime(cp.createdAt)}</span>
                    <Badge tone="neutral">{cp.source === "manual" ? "手动" : "自动"}</Badge>
                    {cp.remote ? <Badge tone="outline">远端</Badge> : null}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                    第 {cp.turnIndex} 轮 · {cp.fileCount} 个文件 · {(cp.bytes / 1024).toFixed(1)} KB
                  </div>
                </div>
                {confirmId === cp.id ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmId(null)}>
                      取消
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<RotateCcw size={11} />}
                      loading={busy}
                      onClick={() => void restore(cp.id)}
                    >
                      确认恢复
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setConfirmId(cp.id)}
                  >
                    恢复
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
