import type { KeyboardEvent, MouseEvent } from "react";
import { Link } from "react-router-dom";
import type { BotSummary } from "@hl/contracts";
import {
  Archive,
  Bot as BotIcon,
  Folder,
  MessageSquare,
  RotateCcw,
  Settings,
  Trash2,
} from "lucide-react";
import { Avatar, Badge, Button, buttonVariants, Card } from "../../../ui/kit/index.ts";
import { BotStatusBadge, formatRelativeTime } from "../shared.tsx";

export type PendingAgentAction = { kind: "archive" | "restore" | "delete"; bot: BotSummary };

export function AgentCard({
  bot,
  archived = false,
  onOpen,
  onAction,
}: {
  bot: BotSummary;
  archived?: boolean;
  onOpen: (botId: string) => void;
  onAction: (action: PendingAgentAction) => void;
}) {
  const primary = bot.primary || bot.id === "main";
  const open = () => onOpen(bot.id);
  const stop = (event: MouseEvent) => event.stopPropagation();
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  };
  const examples = bot.capability?.examples ?? [];
  const specialties = bot.specialties ?? [];
  const statusText = bot.needsYou
    ? "等你决定"
    : bot.currentMatter
      ? bot.currentMatter.status === "waiting"
        ? "在等结果"
        : "在跟进"
      : undefined;

  return (
    <Card
      role="link"
      tabIndex={0}
      aria-label={`查看 ${bot.name} 详情`}
      onClick={open}
      onKeyDown={onKeyDown}
      className="flex cursor-pointer flex-col p-4 transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
    >
      <div className="flex items-start gap-3">
        <Avatar
          name={bot.name}
          seed={bot.id}
          size={40}
          square={Boolean(bot.avatar?.shape && bot.avatar.shape !== "circle")}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-[var(--text-1)]">{bot.name}</span>
            {primary ? <Badge tone="brand">主助理</Badge> : null}
            <BotStatusBadge bot={bot} />
            {!archived && bot.needsYou ? <Badge tone="warning">{bot.needsYou} 件等你决定</Badge> : null}
            {!archived && bot.following ? <Badge tone="neutral">{bot.following} 件在跟进</Badge> : null}
            {!archived && !bot.needsYou && bot.unread > 0 ? <Badge tone="brand">{bot.unread} 未读</Badge> : null}
          </div>
          <p className="mt-1 line-clamp-2 text-[12px] leading-5 text-[var(--text-3)]">
            {bot.purpose?.trim() || bot.currentActivity?.title || "暂无职责说明"}
          </p>
          {examples.length ? (
            <div className="mt-2">
              <div className="text-[10.5px] font-medium text-[var(--text-3)]">你可以这样找我</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {examples.slice(0, 3).map((example) => (
                  <span
                    key={example}
                    title={example}
                    className="max-w-full truncate rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-2 py-0.5 text-[11px] text-[var(--text-2)]"
                  >
                    {example}
                  </span>
                ))}
              </div>
            </div>
          ) : specialties.length ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {bot.group?.trim() ? <Badge tone="outline">{bot.group}</Badge> : null}
              {specialties.slice(0, 3).map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-[var(--surface-3)] px-1.5 py-px text-[10.5px] font-medium text-[var(--text-2)]"
                >
                  {tag}
                </span>
              ))}
              {specialties.length > 3 ? (
                <span className="text-[10.5px] text-[var(--text-3)]">+{specialties.length - 3}</span>
              ) : null}
            </div>
          ) : bot.group?.trim() ? (
            <div className="mt-2">
              <Badge tone="outline">{bot.group}</Badge>
            </div>
          ) : null}
        </div>
      </div>

      <div className="mt-3 grid gap-1.5 border-t border-[var(--hairline)] pt-3 text-[11.5px] text-[var(--text-3)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <BotIcon size={12} className="shrink-0" />
          <span className="shrink-0">模型</span>
          <span className="truncate font-mono text-[var(--text-2)]">{bot.model?.trim() || "未设置"}</span>
        </div>
        <div className="flex min-w-0 items-center gap-1.5">
          <Folder size={12} className="shrink-0" />
          <span className="shrink-0">工作区</span>
          <span className="truncate font-mono text-[var(--text-2)]">
            {bot.workspace?.trim() || bot.deployment?.workspace || "未设置"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {statusText ? <span className="text-[var(--text-2)]">{statusText}</span> : null}
          <span>{formatRelativeTime(bot.lastActiveAt)}</span>
          {!archived && bot.queuedTasks ? <Badge tone="warning">排队 {bot.queuedTasks}</Badge> : null}
          {!archived && bot.activeTasks ? <Badge tone="brand">运行 {bot.activeTasks}</Badge> : null}
        </div>
      </div>

      <div
        className="mt-3 flex flex-wrap items-center gap-1.5 [&_a]:min-h-9 [&_button]:min-h-9 sm:[&_a]:min-h-8 sm:[&_button]:min-h-8"
        onClick={stop}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {!archived ? (
          <Link
            to={`/chats?bot=${encodeURIComponent(bot.id)}`}
            className={buttonVariants({ variant: "primary", size: "sm" })}
            onClick={stop}
          >
            <MessageSquare size={13} />
            对话
          </Link>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          onClick={(event) => {
            event.stopPropagation();
            open();
          }}
        >
          详情
        </Button>
        {!archived ? (
          <Link
            to={`/agents/${encodeURIComponent(bot.id)}?tab=identity`}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
            onClick={stop}
          >
            <Settings size={13} />
            设置
          </Link>
        ) : null}
        {archived ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<RotateCcw size={13} />}
            onClick={(event) => {
              event.stopPropagation();
              onAction({ kind: "restore", bot });
            }}
          >
            恢复
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            icon={<Archive size={13} />}
            onClick={(event) => {
              event.stopPropagation();
              onAction({ kind: "archive", bot });
            }}
          >
            归档
          </Button>
        )}
        <Button
          size="sm"
          variant="danger-ghost"
          icon={<Trash2 size={13} />}
          onClick={(event) => {
            event.stopPropagation();
            onAction({ kind: "delete", bot });
          }}
        >
          删除
        </Button>
      </div>
    </Card>
  );
}
