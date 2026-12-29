import { useEffect, useMemo, useState } from "react";
import type { BotProposalView, BotSummary } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { BotAvatar } from "../../bot-avatar.tsx";
import { BotIcon, MessageSquareIcon, PlusIcon, SearchIcon, SettingsIcon, XIcon } from "../../icons.tsx";
import { Badge, Button, Card, PageContent } from "../ui/controls.tsx";
import { PageHeader } from "../primitives.tsx";
import {
  botPresence,
  displayPhaseOf,
  presenceDotClass,
  presenceLabel,
  statusLabel,
  type Connection,
} from "../helpers.ts";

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

function BotCard({
  bot,
  connection,
  active,
  onOpenAgent,
  onOpenChat,
  onOpenAgentSettings,
}: {
  bot: BotSummary;
  connection: Connection;
  active: boolean;
  onOpenAgent: (botId: string) => void;
  onOpenChat: (botId: string) => void;
  onOpenAgentSettings: (botId: string) => void;
}) {
  const phase = displayPhaseOf(bot);
  const presence = botPresence(bot, connection);
  return (
    <article
      className={
        "group flex flex-col rounded-[var(--radius-lg)] border bg-[var(--surface-1)] p-4 transition-colors " +
        (active
          ? "border-[color-mix(in_srgb,var(--accent)_40%,var(--hairline))]"
          : "border-[var(--hairline)] hover:bg-[var(--surface-2)]")
      }
    >
      <button
        type="button"
        onClick={() => onOpenAgent(bot.id)}
        className="flex min-w-0 items-start gap-3 text-left"
      >
        <div className="relative shrink-0">
          <BotAvatar
            name={bot.name}
            seed={bot.id}
            avatar={bot.avatar}
            phase={phase}
            size={40}
            animated={active}
          />
          <span
            title={presenceLabel(presence)}
            className={
              "presence-ring absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full " +
              presenceDotClass(presence)
            }
          />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-[var(--text-1)]">{bot.name}</span>
            {bot.primary || bot.id === "main" ? <Badge tone="accent">主助理</Badge> : null}
            {bot.needsYou ? <Badge tone="warning">{bot.needsYou} 件等你决定</Badge> : null}
            {bot.following ? <Badge tone="neutral">{bot.following} 件在跟进</Badge> : null}
            {!bot.needsYou && bot.unread > 0 ? <Badge tone="accent">{bot.unread} 未读</Badge> : null}
          </div>
          <div className="mt-1 line-clamp-2 text-[12px] leading-5 text-[var(--text-3)]">
            {bot.purpose ||
              (bot.primary || bot.id === "main"
                ? "日常聊天、记录与统筹委派"
                : bot.group?.trim()
                  ? `分组：${bot.group}`
                  : "暂无职责说明")}
          </div>
          {bot.capability?.examples?.length ? (
            <div className="mt-2">
              <div className="text-[10.5px] font-medium text-[var(--text-3)]">你可以这样找我</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {bot.capability.examples.slice(0, 3).map((example) => (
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
          ) : bot.specialties?.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {bot.specialties.slice(0, 4).map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-2)]"
                >
                  {tag}
                </span>
              ))}
              {bot.specialties.length > 4 ? (
                <span className="text-[10.5px] text-[var(--text-3)]">+{bot.specialties.length - 4}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      </button>
      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-[var(--hairline)] pt-3 text-[11.5px] text-[var(--text-3)]">
        <span className="inline-flex items-center gap-1.5">
          <span className={"status-dot " + presenceDotClass(presence)} />
          {bot.needsYou
            ? "等你决定"
            : bot.currentMatter
              ? bot.currentMatter.status === "waiting"
                ? "在等结果"
                : "在跟进"
              : statusLabel(phase)}
        </span>
        <span>·</span>
        <span>{formatLastActive(bot.lastActiveAt)}</span>
        {bot.queuedTasks ? <Badge tone="warning">排队 {bot.queuedTasks}</Badge> : null}
        {bot.activeTasks ? <Badge tone="accent">运行 {bot.activeTasks}</Badge> : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" onClick={() => onOpenChat(bot.id)}>
          <MessageSquareIcon size={13} />
          对话
        </Button>
        <Button size="sm" variant="secondary" onClick={() => onOpenAgent(bot.id)}>
          概览
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onOpenAgentSettings(bot.id)}>
          <SettingsIcon size={13} />
          设置
        </Button>
      </div>
    </article>
  );
}

export function AgentsPage({
  bots,
  activeBotId,
  connection,
  onOpenAgent,
  onOpenChat,
  onOpenAgentSettings,
  onCreateBot,
  refreshToken = 0,
  onBotsChanged,
}: {
  bots: BotSummary[];
  activeBotId: string;
  connection: Connection;
  onOpenAgent: (botId: string) => void;
  onOpenChat: (botId: string) => void;
  onOpenAgentSettings: (botId: string) => void;
  onCreateBot: () => void;
  refreshToken?: number;
  onBotsChanged?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [proposals, setProposals] = useState<BotProposalView[]>([]);
  const [proposalBusy, setProposalBusy] = useState<string | null>(null);
  const [proposalError, setProposalError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void api.botProposals()
      .then((result) => {
        if (alive) setProposals(result.proposals.filter((proposal) => proposal.status === "pending"));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [refreshToken]);

  const decideProposal = async (proposal: BotProposalView, accept: boolean) => {
    if (proposalBusy) return;
    setProposalBusy(proposal.id);
    setProposalError(null);
    try {
      if (accept) await api.acceptBotProposal(proposal.id);
      else await api.declineBotProposal(proposal.id);
      setProposals((current) => current.filter((entry) => entry.id !== proposal.id));
      onBotsChanged?.();
    } catch (caught) {
      setProposalError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setProposalBusy(null);
    }
  };
  const primary = bots.find((bot) => bot.primary || bot.id === "main") ?? bots[0];
  const others = bots.filter((bot) => bot.id !== primary?.id);
  const search = query.trim().toLowerCase();
  const filtered = search
    ? others.filter(
        (bot) =>
          bot.name.toLowerCase().includes(search) ||
          bot.id.toLowerCase().includes(search) ||
          (bot.purpose ?? "").toLowerCase().includes(search) ||
          (bot.specialties ?? []).some((tag) => tag.toLowerCase().includes(search)) ||
          (bot.group ?? "").toLowerCase().includes(search),
      )
    : others;
  const grouped = useMemo(() => {
    const map = new Map<string, BotSummary[]>();
    for (const bot of filtered) {
      const key = bot.group?.trim() || "未分组";
      map.set(key, [...(map.get(key) ?? []), bot]);
    }
    return [...map.entries()].sort(([a], [b]) => {
      if (a === "未分组") return 1;
      if (b === "未分组") return -1;
      return a.localeCompare(b, "zh-CN");
    });
  }, [filtered]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="agents-hub">
      <PageHeader
        icon={<BotIcon size={16} />}
        title="我的助理"
        subtitle="主助理是你的总入口；其他助理各有一种擅长的事。需要你决定的事会集中到「今天」。"
        actions={
          <Button variant="primary" onClick={onCreateBot}>
            <PlusIcon size={14} />
            新建助理
          </Button>
        }
      />
      <PageContent>
        {proposalError ? (
          <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">
            {proposalError}
          </div>
        ) : null}
        {proposals.length > 0 ? (
          <section className="mb-5 space-y-2.5">
            <h2 className="text-[11.5px] font-semibold tracking-[0.02em] text-[var(--text-3)]">
              主助理建议新增的助理
            </h2>
            {proposals.map((proposal) => (
              <Card key={proposal.id} className="p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-[var(--text-1)]">{proposal.name}</span>
                      <Badge tone="accent">创建建议</Badge>
                      <span className="text-[11px] text-[var(--text-3)]">
                        {proposal.proposerName || "主助理"} 提议
                      </span>
                    </div>
                    <p className="mt-1 text-[12.5px] leading-5 text-[var(--text-2)]">{proposal.purpose}</p>
                    {proposal.reason ? (
                      <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">原因：{proposal.reason}</p>
                    ) : null}
                    {proposal.examples.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {proposal.examples.slice(0, 4).map((example) => (
                          <span key={example} className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[11px] text-[var(--text-2)]">
                            {example}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <p className="mt-2 text-[11.5px] text-[var(--text-3)]">
                      自主级别：{proposal.autonomy === "cautious" ? "更谨慎" : "标准"} · 主动性：
                      {proposal.proactive.lookAround ? "只读巡视（只进建议）" : "关闭巡视"}
                      {proposal.proactive.followUps ? " · 到期跟进" : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={proposalBusy !== null}
                      onClick={() => void decideProposal(proposal, true)}
                    >
                      {proposalBusy === proposal.id ? "处理中…" : "创建助理"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={proposalBusy !== null}
                      onClick={() => void decideProposal(proposal, false)}
                    >
                      暂不
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </section>
        ) : null}
        <div className="mb-5 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <SearchIcon
              size={13}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
            />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索助理名称、职责、专长或分组…"
              aria-label="搜索助理"
              spellCheck={false}
              className="field h-8 w-full rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] pl-8 pr-8 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:outline-none"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="清除搜索"
                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
              >
                <XIcon size={11} />
              </button>
            ) : null}
          </div>
          <span className="text-[12px] text-[var(--text-3)]">{bots.length} 位助理</span>
        </div>

        {primary ? (
          <section className="mb-6">
            <h2 className="mb-2 text-[11.5px] font-semibold tracking-[0.02em] text-[var(--text-3)]">
              主助理 · 你的日常入口
            </h2>
            <BotCard
              bot={primary}
              connection={connection}
              active={primary.id === activeBotId}
              onOpenAgent={onOpenAgent}
              onOpenChat={onOpenChat}
              onOpenAgentSettings={onOpenAgentSettings}
            />
          </section>
        ) : null}

        {grouped.length === 0 ? (
          <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] px-4 py-10 text-center text-[12px] text-[var(--text-3)]">
            {search ? "没有匹配的 Bot" : "还没有其他 Bot，点击右上角「新建 Bot」开始。"}
          </p>
        ) : (
          grouped.map(([group, items]) => (
            <section key={group} className="mb-6 last:mb-0">
              <h2 className="mb-2 flex items-center gap-2 text-[11.5px] font-semibold tracking-[0.02em] text-[var(--text-3)]">
                {group}
                <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium">
                  {items.length}
                </span>
              </h2>
              <div className="grid gap-3 md:grid-cols-2">
                {items.map((bot) => (
                  <BotCard
                    key={bot.id}
                    bot={bot}
                    connection={connection}
                    active={bot.id === activeBotId}
                    onOpenAgent={onOpenAgent}
                    onOpenChat={onOpenChat}
                    onOpenAgentSettings={onOpenAgentSettings}
                  />
                ))}
              </div>
            </section>
          ))
        )}
      </PageContent>
    </div>
  );
}
