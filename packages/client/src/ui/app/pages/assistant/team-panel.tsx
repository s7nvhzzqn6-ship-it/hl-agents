import type { BotSummary } from "@hl/contracts";
import { BotAvatar } from "../../../bot-avatar.tsx";
import { MessageSquareIcon, PlusIcon, SettingsIcon, SparkleIcon } from "../../../icons.tsx";
import { displayPhaseOf, statusLabel } from "../../helpers.ts";
import { Badge, Button, Card, EmptyState, PageContent } from "../../ui/controls.tsx";

function formatLastActive(value: string): string {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return "—";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚活跃";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  try {
    return new Date(ts).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
  } catch {
    return "—";
  }
}

export function TeamPanel({
  bots,
  activeBotId,
  onOpenBotChat,
  onOpenAgentOverview,
  onOpenAgentSettings,
  onCreateBot,
}: {
  bots: BotSummary[];
  activeBotId: string;
  onOpenBotChat: (botId: string) => void;
  onOpenAgentOverview: (botId: string) => void;
  onOpenAgentSettings: (botId: string) => void;
  onCreateBot: () => void;
}) {
  const primary = bots.find((bot) => bot.primary || bot.id === "main");
  const others = bots.filter((bot) => bot.id !== primary?.id);
  const ordered = primary ? [primary, ...others] : bots;
  const running = bots.filter((bot) => displayPhaseOf(bot) === "thinking" || displayPhaseOf(bot) === "working").length;
  const tagged = bots.filter((bot) => (bot.specialties?.length ?? 0) > 0).length;

  return (
    <PageContent>
      <section className="mb-4 flex flex-wrap items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] px-4 py-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]">
          <SparkleIcon size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-[var(--text-1)]">你的个人助理团队</div>
          <div className="mt-0.5 text-[12px] leading-5 text-[var(--text-3)]">
            所有助理扁平协作、共享同一位用户：主 Bot 负责聊天与统筹，遇到专长任务会按职责和专长标签委派。当前 {bots.length} 位助理，{running} 位正在工作，{tagged} 位写了专长标签。
          </div>
        </div>
        <Button variant="primary" size="sm" onClick={onCreateBot}>
          <PlusIcon size={13} />
          新建助理
        </Button>
      </section>

      {ordered.length === 0 ? (
        <EmptyState
          icon={<SparkleIcon size={18} />}
          title="还没有助理"
          description="创建主 Bot 和几位有专长的助理，让它们分工处理聊天、资料、文档与日常事务。"
          action={
            <Button variant="primary" onClick={onCreateBot}>
              <PlusIcon size={13} />
              新建助理
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {ordered.map((bot) => {
            const phase = displayPhaseOf(bot);
            const primaryBot = bot.primary || bot.id === "main";
            return (
              <Card key={bot.id} className="flex flex-col p-4">
                <div className="flex min-w-0 items-start gap-3">
                  <BotAvatar
                    name={bot.name}
                    seed={bot.id}
                    avatar={bot.avatar}
                    phase={phase}
                    size={42}
                    animated={bot.id === activeBotId}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate text-[14px] font-semibold text-[var(--text-1)]">{bot.name}</span>
                      <Badge tone={primaryBot ? "accent" : "neutral"}>{primaryBot ? "主 Bot" : "专家助理"}</Badge>
                      {bot.group?.trim() ? <Badge tone="neutral">{bot.group}</Badge> : null}
                    </div>
                    <div className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
                      {bot.purpose || (primaryBot ? "聊天陪伴、统筹委派与日常记录" : "还没有填写职责说明")}
                    </div>
                    {bot.specialties?.length ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {bot.specialties.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-2)]"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="mt-2 text-[11.5px] text-[var(--text-3)]">未设置专长标签</div>
                    )}
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3 text-[11.5px] text-[var(--text-3)]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={"status-dot " + (phase === "waiting" ? "bg-amber-500" : phase === "thinking" || phase === "working" ? "bg-emerald-500" : "bg-zinc-300")} />
                    {statusLabel(phase)}
                  </span>
                  <span>·</span>
                  <span>{formatLastActive(bot.lastActiveAt)}</span>
                  {bot.queuedTasks ? <Badge tone="warning">排队 {bot.queuedTasks}</Badge> : null}
                  {bot.activeTasks ? <Badge tone="accent">任务 {bot.activeTasks}</Badge> : null}
                  {bot.unread ? <Badge tone="accent">{bot.unread} 未读</Badge> : null}
                </div>
                {bot.currentActivity?.title ? (
                  <div className="mt-2 truncate rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-2)]" title={bot.currentActivity.title}>
                    正在处理：{bot.currentActivity.title}
                  </div>
                ) : null}
                {bot.model || bot.workspace ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
                    {bot.model ? (
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5">模型 {bot.model}</span>
                    ) : null}
                    {bot.workspace ? (
                      <span
                        className="min-w-0 max-w-full truncate rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono"
                        title={bot.workspace}
                      >
                        {bot.workspace}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" variant="primary" onClick={() => onOpenBotChat(bot.id)}>
                    <MessageSquareIcon size={13} />
                    对话
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => onOpenAgentSettings(bot.id)}>
                    <SettingsIcon size={13} />
                    设置
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => onOpenAgentOverview(bot.id)}>
                    概览
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </PageContent>
  );
}
