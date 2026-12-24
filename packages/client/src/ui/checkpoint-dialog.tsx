/**
 * 检查点页面：列出某 Bot 的检查点，支持手动创建与恢复。
 * 恢复是危险操作（回退对话+文件），需二次确认；确认后由父级处理对话截断。
 */
import { useCallback, useEffect, useState } from "react";
import type { CheckpointView } from "@hl/contracts";
import { api, ApiError } from "../core/index.ts";
import { PageHeader, Skeleton } from "./app/primitives.tsx";
import { ClockIcon, PlusIcon, TrashIcon } from "./icons.tsx";

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  } catch { return iso; }
}

export function CheckpointPage({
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

  const toolbarButton =
    "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] disabled:opacity-40";

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--surface-1)]"
      data-testid="checkpoint-page"
    >
      <PageHeader
        icon={<ClockIcon size={16} />}
        title="检查点"
        subtitle="恢复对话与此之前的工作区文件"
        badges={
          <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11.5px] text-[var(--text-3)]">
            {items === null ? "读取中" : `${items.length} 个快照`}
          </span>
        }
        actions={
          <>
            <button type="button" className={toolbarButton} onClick={() => void load()} disabled={busy}>
              刷新
            </button>
            <button
              type="button"
              onClick={() => void createManual()}
              disabled={busy}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
            >
              <PlusIcon size={12} />
              创建检查点
            </button>
          </>
        }
        onClose={onClose}
      />

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-4 py-4 pb-[max(20px,env(safe-area-inset-bottom))] sm:px-6 sm:py-5">
          <p className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/50 px-3.5 py-2.5 text-[12px] leading-5 text-[var(--text-3)]">
            每个检查点记录了当时的文件快照；恢复后对话与文件都会回退到该时点。执行任务时会自动创建，也可手动创建。
          </p>

          {error ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-[12px] text-rose-600">
              {error}
            </div>
          ) : null}

          {items === null ? (
            <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4">
              <Skeleton rows={4} />
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--hairline)] bg-[var(--surface-2)]/40 px-4 py-14 text-center">
              <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--surface-2)] text-[var(--text-3)]">
                <ClockIcon size={20} />
              </span>
              <p className="mt-3 text-[13px] font-medium text-[var(--text-1)]">还没有检查点</p>
              <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
                执行任务时会自动创建检查点，也可以点右上角「创建检查点」手动保存当前时点。
              </p>
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((cp) => (
                <li
                  key={cp.id}
                  className="flex items-center gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3.5 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.02)]"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-3)]">
                    <ClockIcon size={14} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-[var(--text-1)]">
                      <span>{formatTime(cp.createdAt)}</span>
                      <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[10.5px] font-normal text-[var(--text-3)]">
                        {cp.source === "manual" ? "手动" : "自动"}
                      </span>
                      {cp.remote ? (
                        <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[10.5px] font-normal text-[var(--text-3)]">
                          远端
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                      第 {cp.turnIndex} 轮 · {cp.fileCount} 个文件 · {(cp.bytes / 1024).toFixed(1)} KB
                    </div>
                  </div>
                  {confirmId === cp.id ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmId(null)}
                        className={toolbarButton}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void restore(cp.id)}
                        disabled={busy}
                        className="inline-flex h-8 items-center gap-1 rounded-lg bg-rose-600 px-2.5 text-[12px] font-medium text-white transition hover:bg-rose-700 disabled:opacity-40"
                      >
                        <TrashIcon size={11} />
                        确认恢复
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmId(cp.id)}
                      className={toolbarButton}
                    >
                      恢复
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
