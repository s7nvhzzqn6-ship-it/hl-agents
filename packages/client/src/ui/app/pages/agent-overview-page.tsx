import { useEffect, useMemo, useState } from "react";
import { delegationBriefOf, type BotSettingsView, type BotSummary, type ConversationSnapshot, type TurnView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { BotAvatar } from "../../bot-avatar.tsx";
import {
  ClockIcon,
  FolderIcon,
  ListChecksIcon,
  MessageSquareIcon,
  SettingsIcon,
  SparkleIcon,
} from "../../icons.tsx";
import { Badge, Button, Card, PageContent } from "../ui/controls.tsx";
import { PageHeader } from "../primitives.tsx";
import { StatTile } from "./page-kit.tsx";
import {
  botPresence,
  displayPhaseOf,
  presenceLabel,
  statusLabel,
  turnUserText,
  type Connection,
} from "../helpers.ts";

function formatTime(value: string | number | undefined): string {
  if (value === undefined) return "";
  const ts = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return "";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function turnPreview(turn: TurnView): { role: string; text: string; time: string } {
  const assistantText = turn.assistant?.content?.trim() ?? "";
  if (assistantText) {
    return { role: "Agent", text: assistantText, time: formatTime(turn.endedAt ?? turn.startedAt) };
  }
  return {
    role: turn.forwardedBy ? "委托" : "你",
    text: (delegationBriefOf(turn)?.task ?? turnUserText(turn)).trim(),
    time: formatTime(turn.startedAt),
  };
}

/** 单个 Agent 的概览页：状态、工作目录、最近对话与快捷入口。 */
export function AgentOverviewPage({
  bot,
  connection,
  onOpenChat,
  onOpenSettings,
  onOpenHistory,
  onOpenWorkspace,
}: {
  bot: BotSummary;
  connection: Connection;
  onOpenChat: (botId: string) => void;
  onOpenSettings: (botId: string) => void;
  onOpenHistory: (botId: string) => void;
  onOpenWorkspace: (botId: string) => void;
}) {
  const [settings, setSettings] = useState<BotSettingsView | null>(null);
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setSettings(null);
    setSnapshot(null);
    void Promise.all([
      api.botSettings(bot.id).catch((caught: unknown) => {
        throw caught;
      }),
      api.conversation(bot.id, 20).catch(() => null),
    ])
      .then(([nextSettings, nextSnapshot]) => {
        if (!alive) return;
        setSettings(nextSettings);
        setSnapshot(nextSnapshot);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [bot.id]);

  const phase = displayPhaseOf(bot);
  const presence = botPresence(bot, connection);
  const primary = bot.primary || bot.id === "main";
  const recentTurns = useMemo(
    () => (snapshot?.turns ?? []).slice(-4).reverse(),
    [snapshot?.turns],
  );
  const enabledSkills = settings ? settings.enabledSkills.length + settings.enabledSkillsWsl.length + settings.enabledSkillsRemote.length : 0;
  const availableSkills = settings ? settings.availableSkills.length + settings.availableSkillsWsl.length + settings.availableSkillsRemote.length : 0;
  const enabledMcp = settings?.enabledMcpServers.length ?? 0;
  const enabledConnectors = settings?.enabledConnectors.length ?? 0;
  const enabledTools = settings?.enabledTools.length ?? 0;
  const availableTools = settings?.availableTools.length ?? 0;
  const workspace = settings?.workspace || bot.deployment?.workspace || "尚未配置工作目录";
  const workspaceEnv = settings?.workspaceEnv ?? "windows";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="agent-overview-page">
      <PageHeader
        icon={<BotAvatar name={bot.name} seed={bot.id} avatar={bot.avatar} phase={phase} size={26} />}
        title={bot.name}
        subtitle={bot.purpose || (primary ? "主 Bot · 和你的主对话" : bot.group?.trim() ? `分组：${bot.group}` : "独立 Agent")}
        badges={
          <>
            {primary ? <Badge tone="accent">主 Bot</Badge> : null}
            <Badge tone={phase === "thinking" || phase === "working" ? "accent" : bot.status === "retired" || bot.status === "paused" ? "danger" : "neutral"}>
              <span className={"status-dot " + (phase === "thinking" || phase === "working" ? "bg-[var(--accent)]" : "bg-[var(--text-3)]")} />
              {statusLabel(phase)}
            </Badge>
            {bot.unread > 0 ? <Badge>{bot.unread} 未读</Badge> : null}
          </>
        }
        actions={
          <>
            <Button variant="primary" onClick={() => onOpenChat(bot.id)}>
              <MessageSquareIcon size={14} />
              继续对话
            </Button>
            <Button variant="secondary" onClick={() => onOpenSettings(bot.id)}>
              <SettingsIcon size={14} />
              Agent 设置
            </Button>
          </>
        }
      />
      <PageContent>
        {error ? (
          <div className="mb-4 rounded-[var(--radius-lg)] border border-[var(--danger)]/30 bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2.5 text-[12px] text-[var(--danger)]">
            加载助理概览失败：{error}
          </div>
        ) : null}

        <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatTile
            label="运行状态"
            value={statusLabel(phase)}
            hint={presenceLabel(presence) + (bot.lastActiveAt ? ` · ${formatTime(bot.lastActiveAt)} 活跃` : "")}
          />
          <StatTile
            label="默认模型"
            value={loading ? "…" : settings?.model || "—"}
            hint={settings ? `思考强度 ${settings.reasoningEffort}` : undefined}
            mono
          />
          <StatTile
            label="已启用能力"
            value={loading ? "…" : `${enabledSkills + enabledMcp + enabledConnectors} 项`}
            hint={settings ? `技能 ${enabledSkills}/${availableSkills} · MCP ${enabledMcp} · 连接器 ${enabledConnectors}` : undefined}
          />
          <StatTile
            label="可用工具"
            value={loading ? "…" : `${enabledTools}/${availableTools}`}
            hint={settings ? `上限 ${settings.maxSteps} 轮 / ${settings.maxToolCalls} 步操作` : undefined}
          />
        </div>

        <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
          <div className="space-y-4">
            <Card className="p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-1)]">
                  <ClockIcon size={15} className="text-[var(--text-3)]" />
                  最近对话
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => onOpenHistory(bot.id)}>
                    查看历史
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => onOpenWorkspace(bot.id)}>
                    打开工作区
                  </Button>
                </div>
              </div>
              {loading ? (
                <p className="py-8 text-center text-[12px] text-[var(--text-3)]">正在加载最近对话…</p>
              ) : recentTurns.length === 0 ? (
                <p className="py-8 text-center text-[12px] text-[var(--text-3)]">
                  还没有对话，点击「继续对话」开始。
                </p>
              ) : (
                <div className="mt-3 divide-y divide-[var(--hairline)]">
                  {recentTurns.map((turn) => {
                    const preview = turnPreview(turn);
                    return (
                      <div key={turn.id} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                        <span
                          className={
                            "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10.5px] font-semibold " +
                            (preview.role === "你"
                              ? "bg-[var(--surface-2)] text-[var(--text-2)]"
                              : "bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]")
                          }
                        >
                          {preview.role === "你" ? "你" : "A"}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="line-clamp-2 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-[var(--text-1)]">
                            {preview.text || "（空消息）"}
                          </p>
                          <div className="mt-0.5 text-[11px] text-[var(--text-3)]">
                            {preview.role} · {preview.time}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>

            <Card className="p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-1)]">
                <FolderIcon size={15} className="text-[var(--text-3)]" />
                工作目录
              </div>
              <div className="mt-2 break-all rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 font-mono text-[12px] text-[var(--text-2)]">
                {loading ? "…" : workspace}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                <Badge>{workspaceEnv === "windows" ? "本机 Windows" : workspaceEnv === "wsl" ? "WSL" : "远端"}</Badge>
                {settings?.codeAgent ? <Badge tone="accent">编码助手已挂载</Badge> : null}
                {settings?.autoOpenRemoteDesktop ? <Badge tone="warning">自动弹出远程桌面</Badge> : null}
              </div>
            </Card>
          </div>

          <div className="space-y-4">
            <Card className="p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-1)]">
                <SparkleIcon size={15} className="text-[var(--text-3)]" />
                当前活动
              </div>
              {bot.currentActivity ? (
                <div className="mt-2 rounded-[var(--radius-md)] bg-[var(--surface-2)] px-3 py-2.5">
                  <div className="text-[12.5px] font-medium text-[var(--text-1)]">{bot.currentActivity.title}</div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-3)]">正在执行中</div>
                </div>
              ) : (
                <p className="mt-2 text-[12px] leading-5 text-[var(--text-3)]">
                  当前没有运行中的任务。
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-1.5">
                {bot.activeTasks ? <Badge tone="accent">运行中 {bot.activeTasks}</Badge> : null}
                {bot.queuedTasks ? <Badge tone="warning">排队 {bot.queuedTasks}</Badge> : null}
                {!bot.activeTasks && !bot.queuedTasks ? <Badge>空闲</Badge> : null}
              </div>
            </Card>

            <Card className="p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-1)]">
                <ListChecksIcon size={15} className="text-[var(--text-3)]" />
                已启用能力
              </div>
              <div className="mt-3 space-y-2 text-[12px]">
                {[
                  ["技能", `${enabledSkills} / ${availableSkills}`],
                  ["MCP server", `${enabledMcp} / ${settings?.availableMcpServers.length ?? 0}`],
                  ["连接器", `${enabledConnectors} / ${settings?.availableConnectors.length ?? 0}`],
                  ["工具", `${enabledTools} / ${availableTools}`],
                ].map(([label, value]) => (
                  <div key={label} className="flex items-center justify-between gap-3">
                    <span className="text-[var(--text-2)]">{label}</span>
                    <span className="font-mono text-[11.5px] text-[var(--text-1)]">{loading ? "…" : value}</span>
                  </div>
                ))}
              </div>
            </Card>

            <Card className="p-4">
              <div className="text-[13px] font-semibold text-[var(--text-1)]">人格与上下文</div>
              <p className="mt-2 line-clamp-4 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-3)]">
                {loading
                  ? "正在加载…"
                  : settings?.soul?.trim()
                    ? settings.soul.trim()
                    : "尚未设置人格（SOUL.md）。可在 Agent 设置 → 人格里编写。"}
              </p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-3"
                onClick={() => onOpenSettings(bot.id)}
              >
                打开 Agent 设置
              </Button>
            </Card>
          </div>
        </div>
      </PageContent>
    </div>
  );
}
