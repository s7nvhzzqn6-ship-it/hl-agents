import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BotSummary, Matter, TodayView } from "@hl/contracts";
import { ChevronDown, ChevronRight, Clock, Plus } from "lucide-react";
import { api } from "../../core/index.ts";
import { Button, EmptyState } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { MatterCard } from "./MatterCard.tsx";
import { errorMessage } from "./helpers.ts";
import { invalidateToday } from "./hooks.ts";

export function FollowingTab({
  view,
  matters,
  bots,
  onOpenMatter,
  onCreate,
}: {
  view: TodayView;
  matters: Matter[] | undefined;
  bots: BotSummary[];
  onOpenMatter: (matterId: string) => void;
  onCreate: () => void;
}) {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);

  const following = view.following;
  const closedMatters = (matters ?? [])
    .filter((matter) => matter.status === "done" || matter.status === "canceled")
    .sort(
      (a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt),
    );

  const wake = async (matter: Matter) => {
    if (busyId) return;
    setBusyId(matter.id);
    try {
      const result = await api.wakeMatter(matter.id);
      toast.success(
        result.wakeSkipped
          ? "负责助理暂时不可用，已记下提醒。"
          : result.wakeTurnId
            ? "已通知负责助理接着办。"
            : "已提醒负责助理。",
      );
      await invalidateToday(queryClient);
    } catch (error) {
      toast.error(`操作失败：${errorMessage(error)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-3">
      {following.length === 0 ? (
        <EmptyState
          icon={<Clock size={20} />}
          title="还没有在跟进的事"
          description="跟主助理说“帮我记着……”，或者新建一件事，就会出现在这里。"
          action={
            <Button size="sm" variant="primary" icon={<Plus size={12} />} onClick={onCreate}>
              新建事项
            </Button>
          }
        />
      ) : (
        <div className="space-y-2.5">
          {following.map((matter) => (
            <MatterCard
              key={matter.id}
              matter={matter}
              bots={bots}
              busy={busyId === matter.id}
              onOpen={() => onOpenMatter(matter.id)}
              onWake={() => void wake(matter)}
            />
          ))}
        </div>
      )}

      {closedMatters.length > 0 ? (
        <div className="border-t border-[var(--hairline)] pt-3">
          <button
            type="button"
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-2)] hover:text-[var(--text-1)]"
            onClick={() => setShowClosed((current) => !current)}
          >
            {showClosed ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            最近结束（{closedMatters.length}）
          </button>
          {showClosed ? (
            <div className="mt-2.5 space-y-2.5">
              {closedMatters.slice(0, 30).map((matter) => (
                <MatterCard
                  key={matter.id}
                  matter={matter}
                  bots={bots}
                  onOpen={() => onOpenMatter(matter.id)}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
