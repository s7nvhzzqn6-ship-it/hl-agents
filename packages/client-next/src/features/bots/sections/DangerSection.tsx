import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Archive, MessageSquare, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import type { BotDetail } from "@hl/contracts";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "../../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../../ui/overlays/index.ts";
import { api } from "../../../core/index.ts";
import { errorMessage } from "../shared.tsx";

type DangerAction = "archive" | "restore" | "delete" | "resetConversation";

export function DangerSection({ bot }: { bot: BotDetail }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [action, setAction] = useState<DangerAction | null>(null);
  const primary = bot.primary || bot.id === "main";

  const mutation = useMutation({
    mutationFn: async (kind: DangerAction) => {
      if (kind === "archive") return api.archiveBot(bot.id);
      if (kind === "restore") return api.restoreBot(bot.id);
      if (kind === "resetConversation") return api.resetConversation(bot.id, true);
      return api.deleteBot(bot.id);
    },
    onSuccess: (_result, kind) => {
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
      void queryClient.invalidateQueries({ queryKey: ["meta"] });
      void queryClient.invalidateQueries({ queryKey: ["bot", bot.id] });
      void queryClient.invalidateQueries({ queryKey: ["bot-settings", bot.id] });
      if (kind === "delete") {
        queryClient.removeQueries({ queryKey: ["bot", bot.id] });
        queryClient.removeQueries({ queryKey: ["bot-settings", bot.id] });
        toast.success(`已永久删除 ${bot.name}`);
        void navigate("/agents");
        return;
      }
      if (kind === "resetConversation") {
        toast.success("对话已重置，旧对话已归档");
        return;
      }
      toast.success(kind === "archive" ? `已归档 ${bot.name}` : `已恢复 ${bot.name}`);
    },
    onError: (error) => {
      toast.error(`操作失败：${errorMessage(error)}`);
    },
    onSettled: () => {
      setAction(null);
    },
  });

  const description =
    action === "archive"
      ? `归档后「${bot.name}」将不可对话、不参与调度，名下启用的定时任务与工作流会被禁用；数据保留，可随时恢复。`
      : action === "restore"
        ? `恢复后「${bot.name}」将重新可用，并回到助理列表。`
        : action === "delete"
          ? `将永久删除「${bot.name}」及其关联的对话、任务、工作流与数据，此操作无法撤销。`
          : action === "resetConversation"
            ? `将归档「${bot.name}」当前对话并开启新对话；长期记忆、工作区文件与 Bot 配置不受影响。`
            : undefined;

  return (
    <div className="space-y-4">
      {primary ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5">
              <ShieldAlert size={14} className="text-[var(--text-3)]" />
              主 Bot 保护
            </CardTitle>
            <Badge tone="brand">主助理</Badge>
          </CardHeader>
          <CardContent>
            <p className="text-[12px] leading-5 text-[var(--text-2)]">
              主 Bot 是日常入口与默认路由，不支持归档或永久删除。你仍可在「身份与工作区」中调整名称、头像与配置。
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>生命周期</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                当前状态：{bot.status === "active" ? "活跃" : bot.status === "paused" ? "已暂停" : "已归档"}
              </p>
            </div>
            <Badge tone={bot.status === "retired" ? "neutral" : bot.status === "paused" ? "warning" : "success"}>
              {bot.status === "retired" ? "已归档" : bot.status === "paused" ? "已暂停" : "活跃"}
            </Badge>
          </CardHeader>
          <CardContent>
            {bot.status === "retired" ? (
              <div className="flex flex-wrap items-center justify-between gap-3 [&_button]:min-h-10 sm:[&_button]:min-h-9">
                <p className="min-w-0 flex-1 text-[12px] leading-5 text-[var(--text-2)]">
                  该 Bot 已归档，不在对话列表中，也不会参与调度。所有数据仍完整保留。
                </p>
                <Button
                  variant="primary"
                  icon={<RotateCcw size={14} />}
                  disabled={mutation.isPending}
                  onClick={() => setAction("restore")}
                >
                  恢复 Bot
                </Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 [&_button]:min-h-10 sm:[&_button]:min-h-9">
                <p className="min-w-0 flex-1 text-[12px] leading-5 text-[var(--text-2)]">
                  归档后该 Bot 不再出现在对话列表、无法被委派，名下启用的定时任务与工作流会被禁用。数据保留，可随时恢复。
                </p>
                <Button
                  variant="secondary"
                  icon={<Archive size={14} />}
                  disabled={mutation.isPending}
                  onClick={() => setAction("archive")}
                >
                  归档 Bot
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-1.5">
              <MessageSquare size={14} className="text-[var(--text-3)]" />
              重置对话
            </CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              归档当前对话并开启新对话；长期记忆、工作区文件与 Bot 配置不受影响。
            </p>
          </div>
        </CardHeader>
        <CardContent>
          <Button
            variant="secondary"
            icon={<MessageSquare size={14} />}
            disabled={mutation.isPending}
            onClick={() => setAction("resetConversation")}
          >
            重置当前对话
          </Button>
        </CardContent>
      </Card>

      {!primary ? (
        <Card className="border-[var(--danger)]/30">
          <CardHeader>
            <div className="min-w-0">
              <CardTitle className="text-[var(--danger)]">永久删除</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                删除后无法恢复；建议先归档观察，或先用「模板」保存需要的配置。
              </p>
            </div>
            <Trash2 size={15} className="shrink-0 text-[var(--danger)]" />
          </CardHeader>
          <CardContent>
            <Button
              variant="danger"
              icon={<Trash2 size={14} />}
              disabled={mutation.isPending}
              onClick={() => setAction("delete")}
            >
              永久删除 Bot
            </Button>
          </CardContent>
        </Card>
      ) : null}

      <ConfirmDialog
        open={action !== null}
        onOpenChange={(open) => {
          if (!open && !mutation.isPending) setAction(null);
        }}
        title={
          action === "archive"
            ? "归档 Bot"
            : action === "restore"
              ? "恢复 Bot"
              : action === "resetConversation"
                ? "重置当前对话"
                : "永久删除 Bot"
        }
        description={description}
        confirmLabel={
          action === "archive"
            ? "归档"
            : action === "restore"
              ? "恢复"
              : action === "resetConversation"
                ? "重置对话"
                : "永久删除"
        }
        destructive={action === "delete" || action === "resetConversation"}
        busy={mutation.isPending}
        onConfirm={() => {
          if (action) mutation.mutate(action);
        }}
      />
    </div>
  );
}
