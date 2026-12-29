import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, Unlock } from "lucide-react";
import type { MemoryCategoryView, MemoryTimelineItem } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  ConfirmDialog,
  FieldLabel,
  Input,
  Modal,
  Select,
  Textarea,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import {
  ACTOR_LABEL,
  KIND_LABEL,
  UNCATEGORIZED,
  categoryOf,
  shortDateTime,
  splitJournalBody,
} from "./helpers.ts";

export function MemoryDetailModal({
  botId,
  item,
  categories,
  onClose,
  onChanged,
}: {
  botId: string;
  item: MemoryTimelineItem;
  categories: readonly MemoryCategoryView[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const fact = item.fact;
  const episode = item.episode;
  const journal = item.kind === "journal";
  const parsed = episode && journal ? splitJournalBody(episode.body, episode.title) : null;

  const [body, setBody] = useState(
    fact?.body ?? (journal ? parsed?.text ?? "" : episode?.body ?? item.summary),
  );
  const [title, setTitle] = useState(episode ? item.title : "");
  const [summary, setSummary] = useState(episode && !journal ? episode.summary ?? "" : "");
  const [date, setDate] = useState(journal ? item.day : "");
  const [categoryId, setCategoryId] = useState(item.categoryId ?? UNCATEGORIZED);
  const [confirmArchive, setConfirmArchive] = useState(false);

  const historyQuery = useQuery({
    queryKey: ["memory-history-entity", botId, item.id],
    queryFn: () => api.memoryHistory(botId, { entityId: item.id, limit: 8 }),
    enabled: Boolean(botId),
  });

  const lockMutation = useMutation({
    mutationFn: async () => {
      if (fact) {
        return api.updateBotFactFields(botId, fact.id, { locked: !item.locked });
      }
      if (episode) {
        return api.updateBotEpisode(botId, episode.id, { locked: !item.locked });
      }
      return null;
    },
    onSuccess: () => {
      invalidateMemory(queryClient, botId);
      toast.success(item.locked ? "已解锁，可交给自动整理" : "已锁定，自动整理不会改写");
      onChanged();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (fact) {
        return api.updateBotFactFields(botId, fact.id, {
          ...(body.trim() !== fact.body ? { body: body.trim() } : {}),
          ...(categoryId !== (fact.categoryId ?? UNCATEGORIZED) ? { categoryId } : {}),
        });
      }
      if (episode) {
        if (journal) {
          return api.updateBotEpisode(botId, episode.id, {
            title,
            text: body,
            date,
            ...(categoryId !== item.categoryId ? { categoryId } : {}),
          });
        }
        return api.updateBotEpisode(botId, episode.id, {
          title,
          summary,
          body,
          ...(categoryId !== item.categoryId ? { categoryId } : {}),
        });
      }
      return null;
    },
    onSuccess: () => {
      invalidateMemory(queryClient, botId);
      toast.success("已保存");
      onChanged();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const archiveMutation = useMutation({
    mutationFn: async () => {
      if (fact) {
        await api.forgetBotFact(botId, fact.id);
      } else if (episode) {
        await api.archiveBotEpisode(botId, episode.id);
      }
    },
    onSuccess: () => {
      setConfirmArchive(false);
      invalidateMemory(queryClient, botId);
      toast.success(fact ? "已遗忘，可在已归档中恢复" : "已归档，可在已归档中恢复");
      onChanged();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const busy = saveMutation.isPending || lockMutation.isPending || archiveMutation.isPending;
  const category = categoryOf(categories, categoryId);
  const historyRows = historyQuery.data?.rows ?? [];
  const titleText = fact ? "事实详情" : journal ? "每日记录详情" : "情景详情";

  return (
    <>
      <Modal
        open
        onOpenChange={(next) => {
          if (!next && !busy) onClose();
        }}
        title={titleText}
        description={<span className="break-words">{item.title}</span>}
        size="lg"
        footer={
          <>
            {!journal ? (
              <Button
                variant="ghost"
                className="mr-auto"
                onClick={() => lockMutation.mutate()}
                loading={lockMutation.isPending}
                disabled={busy}
                icon={item.locked ? <Unlock size={12} /> : <Lock size={12} />}
              >
                {item.locked ? "解锁（允许自动整理）" : "锁定（保护内容）"}
              </Button>
            ) : null}
            <Button
              variant="danger-ghost"
              onClick={() => setConfirmArchive(true)}
              disabled={busy}
            >
              {fact ? "遗忘" : "归档"}
            </Button>
            <Button variant="secondary" onClick={onClose} disabled={busy}>
              关闭
            </Button>
            <Button
              variant="primary"
              onClick={() => saveMutation.mutate()}
              loading={saveMutation.isPending}
              disabled={busy || !body.trim()}
            >
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
            <Badge tone="neutral">{KIND_LABEL[item.kind] ?? item.kind}</Badge>
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[var(--text-2)]">
              <span
                className="inline-block h-2 w-2 rounded-full"
                style={{ backgroundColor: category?.color || "var(--text-3)" }}
              />
              {category?.name ?? "未分类"}
            </span>
            <span>{shortDateTime(item.occurredAt)}</span>
          </div>

          <div>
            <FieldLabel htmlFor="memory-detail-category">分类</FieldLabel>
            <Select
              id="memory-detail-category"
              value={categoryId}
              onChange={(event) => setCategoryId(event.target.value)}
              className="h-8 max-w-[220px] text-[12px]"
            >
              {categories.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </Select>
          </div>

          {journal ? (
            <div className="grid gap-3 sm:grid-cols-[150px_minmax(0,1fr)]">
              <div>
                <FieldLabel htmlFor="memory-detail-date">日期</FieldLabel>
                <Input
                  id="memory-detail-date"
                  type="date"
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                  className="h-8 text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="memory-detail-title">标题</FieldLabel>
                <Input
                  id="memory-detail-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={80}
                  className="h-8 text-[12px]"
                />
              </div>
            </div>
          ) : episode ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <FieldLabel htmlFor="memory-detail-title">标题</FieldLabel>
                <Input
                  id="memory-detail-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={120}
                  className="h-8 text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="memory-detail-summary">一句话摘要</FieldLabel>
                <Input
                  id="memory-detail-summary"
                  value={summary}
                  onChange={(event) => setSummary(event.target.value)}
                  maxLength={400}
                  className="h-8 text-[12px]"
                />
              </div>
            </div>
          ) : null}

          <div>
            <FieldLabel htmlFor="memory-detail-body">
              {journal ? "正文" : fact ? "内容" : "详情"}
            </FieldLabel>
            <Textarea
              id="memory-detail-body"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              maxLength={fact ? 800 : 2000}
              className="min-h-[140px] text-[12.5px]"
            />
          </div>

          <div>
            <div className="mb-1 text-[12px] font-medium text-[var(--text-2)]">来源回合</div>
            {item.sources.length === 0 ? (
              <p className="text-[11.5px] text-[var(--text-3)]">
                这条记忆没有可展示的对话来源（可能来自手动添加、每日记录或旧数据）。
              </p>
            ) : (
              <div className="space-y-1">
                {item.sources.map((source) => (
                  <div
                    key={source.turnId}
                    className="flex items-start gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-2 text-[12px] text-[var(--text-2)]"
                  >
                    <span className="mt-0.5 shrink-0 rounded bg-[var(--surface-1)] px-1.5 py-px text-[11px] text-[var(--text-3)]">
                      {shortDateTime(source.createdAt)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      {source.excerpt || source.turnId}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="mb-1 text-[12px] font-medium text-[var(--text-2)]">相关变更</div>
            {historyQuery.isLoading ? (
              <p className="text-[11.5px] text-[var(--text-3)]">正在加载变更记录…</p>
            ) : historyRows.length === 0 ? (
              <p className="text-[11.5px] text-[var(--text-3)]">还没有这条记忆的变更记录。</p>
            ) : (
              <div className="space-y-1">
                {historyRows.map((row) => (
                  <div
                    key={row.id}
                    className="rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-2)]"
                  >
                    <span className="mr-1.5 text-[var(--text-1)]">{row.summary}</span>
                    <span className="text-[var(--text-3)]">
                      {ACTOR_LABEL[row.actor] ?? row.actor} · {shortDateTime(row.at)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmArchive}
        onOpenChange={(next) => {
          if (!next && !archiveMutation.isPending) setConfirmArchive(false);
        }}
        title={fact ? "遗忘这条事实？" : "归档这条记录？"}
        description={
          fact
            ? "遗忘后不再作为长期事实使用，可在已遗忘区或变更记录中恢复。"
            : "归档后不再参与时间线，可在已归档或变更记录中恢复。"
        }
        confirmLabel={fact ? "遗忘" : "归档"}
        destructive
        busy={archiveMutation.isPending}
        onConfirm={() => archiveMutation.mutate()}
      />
    </>
  );
}
