/**
 * 检查点面板：列出某 Bot 的检查点，支持手动创建与恢复。
 * 恢复是危险操作（回退对话+文件），需二次确认；确认后由父级处理对话截断。
 */
import { useCallback, useEffect, useState } from "react";
import type { CheckpointView } from "@hl/contracts";
import { api, ApiError } from "../core/index.ts";
import { DialogShell } from "./dialog-shell.tsx";
import { Skeleton } from "./app/primitives.tsx";

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  } catch { return iso; }
}

export function CheckpointDialog({
  botId,
  onClose,
  onRestored,
}: {
  botId: string;
  onClose: () => void;
  onRestored?: (turnIndex: number) => void;
}) {
  const [items, setItems] = useState<CheckpointView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api.listCheckpoints(botId)
      .then((view) => setItems(view.checkpoints))
      .catch((err) => setError(err instanceof ApiError ? err.message : "加载检查点失败"));
  }, [botId]);

  useEffect(() => { load(); }, [load]);

  const createManual = async () => {
    setBusy(true);
    setError(null);
    try {
      // 手动快照记在当前轮次 0（前端不强制精确轮次），仅用于文件级回滚锚点。
      await api.createCheckpoint(botId, { turnIndex: 0, source: "manual" });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "创建检查点失败");
    } finally { setBusy(false); }
  };

  const restore = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.restoreCheckpoint(botId, id);
      if (!result.ok) throw new Error("检查点记录已损坏");
      setConfirmId(null);
      onRestored?.(result.turnIndex);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : (err instanceof Error ? err.message : "恢复失败"));
    } finally { setBusy(false); }
  };

  return (
    <DialogShell title="检查点" subtitle="恢复对话与此之前的工作区文件" onClose={onClose}>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] text-[var(--text-3)]">
            每个检查点记录了当时的文件快照；恢复后对话与文件都会回退到该时点。
          </p>
          <button
            type="button"
            onClick={() => void createManual()}
            disabled={busy}
            className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-text)] disabled:opacity-50"
          >
            创建检查点
          </button>
        </div>
        {error ? (
          <div className="rounded-[var(--radius-sm)] border border-[var(--danger)]/30 bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--danger)]">{error}</div>
        ) : null}
        {items === null ? (
          <Skeleton rows={4} />
        ) : items.length === 0 ? (
          <p className="py-8 text-center text-[12px] text-[var(--text-3)]">还没有检查点。执行任务时会自动创建，也可手动创建。</p>
        ) : (
          <ul className="thin-scroll max-h-[50vh] space-y-1.5 overflow-auto">
            {items.map((cp) => (
              <li
                key={cp.id}
                className="flex items-center gap-3 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-1)]">
                    <span>{formatTime(cp.createdAt)}</span>
                    <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-3)]">
                      {cp.source === "manual" ? "手动" : "自动"}
                    </span>
                    {cp.remote ? (
                      <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-3)]">远端</span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-3)]">
                    第 {cp.turnIndex} 轮 · {cp.fileCount} 个文件 · {(cp.bytes / 1024).toFixed(1)} KB
                  </div>
                </div>
                {confirmId === cp.id ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button type="button" onClick={() => setConfirmId(null)} className="rounded-[var(--radius-sm)] border border-[var(--hairline)] px-2 py-1 text-[11px] text-[var(--text-2)]">取消</button>
                    <button type="button" onClick={() => void restore(cp.id)} disabled={busy} className="rounded-[var(--radius-sm)] bg-[var(--danger)] px-2 py-1 text-[11px] text-white disabled:opacity-50">确认恢复</button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmId(cp.id)}
                    className="shrink-0 rounded-[var(--radius-sm)] border border-[var(--hairline)] px-2.5 py-1 text-[11px] text-[var(--text-2)] hover:bg-[var(--surface-2)]"
                  >
                    恢复
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </DialogShell>
  );
}