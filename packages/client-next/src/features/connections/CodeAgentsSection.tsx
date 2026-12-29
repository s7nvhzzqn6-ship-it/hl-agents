import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { BotSummary, CodeAgentProviderView, RemoteConnectionView } from "@hl/contracts";
import { Cpu, RefreshCw, Settings, Terminal } from "lucide-react";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  LoadingState,
  Select,
} from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { CodeAgentConfigModal } from "./CodeAgentConfigModal.tsx";
import {
  agentStatusLabel,
  agentTone,
  ENV_LABEL,
  friendlyError,
  type AgentEnv,
  type AgentsResult,
} from "./remote-bots-shared.ts";
import { formatDateTime } from "./utils.ts";

function CodeAgentRunsModal({
  botId,
  botName,
  provider,
  onClose,
}: {
  botId: string;
  botName: string;
  provider: CodeAgentProviderView;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const runsQuery = useQuery({
    queryKey: ["code-agent-runs", botId, provider.provider],
    queryFn: () => api.codeAgentRuns(botId, provider.provider),
  });
  const runs = runsQuery.data ?? [];
  const activeTaskId =
    selected && runs.some((run) => run.taskId === selected) ? selected : runs[0]?.taskId ?? null;
  const logQuery = useQuery({
    queryKey: ["code-agent-run-log", botId, activeTaskId],
    queryFn: () => api.codeAgentRunLog(botId, activeTaskId!),
    enabled: Boolean(activeTaskId),
  });

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`${provider.label} · ${botName} 执行记录`}
      description="查看该 Bot 使用此执行手时的历史任务日志。"
      size="lg"
    >
      {runsQuery.isLoading ? (
        <LoadingState label="正在读取执行记录…" />
      ) : runsQuery.error ? (
        <ErrorState
          title="读取执行记录失败"
          message={friendlyError(runsQuery.error, "读取执行记录失败")}
          onRetry={() => void runsQuery.refetch()}
        />
      ) : runs.length === 0 ? (
        <EmptyState
          icon={<Terminal size={20} />}
          title="还没有执行记录"
          description="该 Bot 调用此执行手完成任务后，日志会显示在这里。"
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-[200px_minmax(0,1fr)]">
          <div className="thin-scroll max-h-[55dvh] space-y-1 overflow-y-auto">
            {runs.map((run) => (
              <button
                key={run.taskId}
                type="button"
                onClick={() => setSelected(run.taskId)}
                className={
                  "flex w-full flex-col rounded-lg border px-2.5 py-2 text-left text-[12px] transition " +
                  (activeTaskId === run.taskId
                    ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] text-[var(--text-1)]"
                    : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
                }
              >
                <span className="truncate font-mono">{run.taskId}</span>
                <span className="mt-0.5 text-[10.5px] text-[var(--text-3)]">
                  {formatDateTime(run.updatedAt)} · {run.bytes} B
                </span>
              </button>
            ))}
          </div>
          <div className="min-w-0">
            {logQuery.isLoading ? (
              <LoadingState label="正在读取日志…" />
            ) : logQuery.error ? (
              <ErrorState
                title="读取日志失败"
                message={friendlyError(logQuery.error, "读取日志失败")}
                onRetry={() => void logQuery.refetch()}
              />
            ) : (
              <pre className="thin-scroll max-h-[55dvh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3 font-mono text-[11.5px] leading-5 text-[var(--text-2)]">
                {logQuery.data || "（日志为空）"}
              </pre>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

export function CodeAgentsSection({
  agents,
  error,
  connections,
  bots,
  onReload,
}: {
  agents: AgentsResult | null;
  error: string | null;
  connections: RemoteConnectionView[];
  bots: BotSummary[];
  onReload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [remoteConnectionId, setRemoteConnectionId] = useState(connections[0]?.id ?? "");
  const [botId, setBotId] = useState(
    bots.find((bot) => bot.status === "active")?.id ?? bots[0]?.id ?? "",
  );
  const [configProvider, setConfigProvider] = useState<CodeAgentProviderView | null>(null);
  const [runsProvider, setRunsProvider] = useState<CodeAgentProviderView | null>(null);

  useEffect(() => {
    if (!remoteConnectionId && connections.length > 0) {
      setRemoteConnectionId(connections[0]!.id);
    }
  }, [connections, remoteConnectionId]);

  useEffect(() => {
    if ((!botId || !bots.some((bot) => bot.id === botId)) && bots.length > 0) {
      setBotId(bots.find((bot) => bot.status === "active")?.id ?? bots[0]!.id);
    }
  }, [bots, botId]);

  const envGroups: Array<{ key: AgentEnv; label: string; providers: CodeAgentProviderView[] }> =
    agents
      ? [
          { key: "windows", label: ENV_LABEL.windows, providers: agents.windows ?? [] },
          {
            key: "wsl",
            label: agents.wslDistro ? `WSL (${agents.wslDistro})` : "WSL",
            providers: agents.wslSupported ? agents.wsl ?? [] : [],
          },
          {
            key: "remote",
            label: "远端环境",
            providers: agents.remoteSupported ? agents.remote ?? [] : [],
          },
        ]
      : [];

  const readyAgents = envGroups.reduce(
    (count, group) =>
      count +
      group.providers.reduce((sum, provider) => sum + (provider.status === "ready" ? 1 : 0), 0),
    0,
  );

  const runAction = async (
    key: string,
    action: () => Promise<void>,
    success: string,
  ): Promise<void> => {
    if (busy) return;
    setBusy(key);
    try {
      await action();
      toast.success(success);
      await onReload();
    } catch (caught) {
      toast.error(friendlyError(caught, "执行手操作失败"));
    } finally {
      setBusy(null);
    }
  };

  const envConnectionId = (env: AgentEnv): string | undefined =>
    env === "remote" ? remoteConnectionId || undefined : undefined;

  const refresh = (env: AgentEnv, provider: CodeAgentProviderView): Promise<void> =>
    runAction(
      `${env}:${provider.provider}:refresh`,
      async () => {
        await api.refreshCodeAgent(provider.provider, env, envConnectionId(env));
      },
      `${provider.label} 已重新检测`,
    );

  const install = (env: AgentEnv, provider: CodeAgentProviderView): Promise<void> =>
    runAction(
      `${env}:${provider.provider}:install`,
      async () => {
        const result = await api.installCodeAgent(provider.provider, env, envConnectionId(env));
        if (!result.ok) throw new Error(result.message || "安装失败");
      },
      `${provider.label} 安装完成`,
    );

  const update = (env: AgentEnv, provider: CodeAgentProviderView): Promise<void> =>
    runAction(
      `${env}:${provider.provider}:update`,
      async () => {
        const result = await api.updateCodeAgent(provider.provider, env, envConnectionId(env));
        if (result.message && !result.updated) toast.info(result.message);
      },
      `${provider.label} 已更新`,
    );

  const selectedBot = bots.find((bot) => bot.id === botId);

  return (
    <Card>
      <CardHeader className="flex-wrap">
        <div>
          <CardTitle>执行手状态</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            本机、WSL 与远端环境探测到的代码执行手，可安装、更新、配置与查看运行记录
          </p>
        </div>
        <Badge tone={error ? "warning" : readyAgents > 0 ? "success" : "neutral"}>
          {error ? "不可用" : `${readyAgents} 项就绪`}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? (
          <EmptyState
            icon={<Cpu size={20} />}
            title="无法读取执行手状态"
            description={error}
            action={
              <Button variant="secondary" size="sm" onClick={() => void onReload()}>
                重试
              </Button>
            }
          />
        ) : envGroups.every((group) => group.providers.length === 0) ? (
          <EmptyState
            icon={<Cpu size={20} />}
            title="未检测到执行手"
            description="当前环境的 Windows / WSL / 远端均没有可用执行手。"
          />
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <span className="mb-1 block text-[11.5px] font-medium text-[var(--text-2)]">
                  查看执行记录的 Bot
                </span>
                <Select
                  value={botId}
                  aria-label="查看执行记录的 Bot"
                  onChange={(event) => setBotId(event.target.value)}
                  disabled={bots.length === 0}
                  className="h-8 text-[12px]"
                >
                  {bots.length === 0 ? <option value="">暂无 Bot</option> : null}
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}（{bot.id}）
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <span className="mb-1 block text-[11.5px] font-medium text-[var(--text-2)]">
                  远端执行手使用的 SSH 主机
                </span>
                <Select
                  value={remoteConnectionId}
                  aria-label="远端执行手 SSH 主机"
                  onChange={(event) => setRemoteConnectionId(event.target.value)}
                  disabled={connections.length === 0}
                  className="h-8 text-[12px]"
                >
                  {connections.length === 0 ? (
                    <option value="">暂无远端主机</option>
                  ) : null}
                  {connections.map((conn) => (
                    <option key={conn.id} value={conn.id}>
                      {conn.name} · {conn.host}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            {envGroups.map((group) =>
              group.providers.length === 0 ? null : (
                <div key={group.key}>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-3)]">
                    {group.label}
                    <Badge tone="neutral">{group.providers.length}</Badge>
                    {group.key === "remote" && connections.length === 0 ? (
                      <span className="font-normal text-[var(--warning)]">
                        未配置远端主机，远端操作可能失败
                      </span>
                    ) : null}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {group.providers.map((provider) => {
                      const actionKey = `${group.key}:${provider.provider}`;
                      return (
                        <div
                          key={`${group.key}-${provider.provider}`}
                          className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[12.5px] font-medium text-[var(--text-1)]">
                              {provider.label}
                            </span>
                            <Badge tone={agentTone(provider.status)}>
                              {agentStatusLabel(provider.status)}
                            </Badge>
                            {provider.version ? (
                              <span className="text-[11px] text-[var(--text-3)]">
                                v{provider.version}
                              </span>
                            ) : null}
                          </div>
                          {provider.hint ? (
                            <div className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
                              {provider.hint}
                            </div>
                          ) : null}
                          {provider.binaryPath ? (
                            <div className="mt-1 break-all font-mono text-[10.5px] text-[var(--text-3)]">
                              {provider.binaryPath}
                            </div>
                          ) : null}
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {provider.status === "not-installed" ? (
                              <Button
                                size="xs"
                                variant="primary"
                                loading={busy === `${actionKey}:install`}
                                disabled={busy !== null}
                                onClick={() => void install(group.key, provider)}
                              >
                                安装
                              </Button>
                            ) : (
                              <Button
                                size="xs"
                                variant="secondary"
                                loading={busy === `${actionKey}:update`}
                                disabled={busy !== null}
                                onClick={() => void update(group.key, provider)}
                              >
                                更新
                              </Button>
                            )}
                            <Button
                              size="xs"
                              variant="secondary"
                              icon={<RefreshCw size={11} />}
                              loading={busy === `${actionKey}:refresh`}
                              disabled={busy !== null}
                              onClick={() => void refresh(group.key, provider)}
                            >
                              重新检测
                            </Button>
                            <Button
                              size="xs"
                              variant="secondary"
                              icon={<Settings size={11} />}
                              disabled={busy !== null}
                              onClick={() => setConfigProvider(provider)}
                            >
                              配置
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              icon={<Terminal size={11} />}
                              disabled={busy !== null || !botId}
                              onClick={() => setRunsProvider(provider)}
                            >
                              运行记录
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ),
            )}
            {!agents && error ? (
              <LoadingState label="正在读取执行手状态…" />
            ) : null}
          </>
        )}
      </CardContent>

      {configProvider ? (
        <CodeAgentConfigModal
          key={configProvider.provider}
          provider={configProvider}
          onClose={() => setConfigProvider(null)}
          onSaved={() => void onReload()}
        />
      ) : null}

      {runsProvider && botId ? (
        <CodeAgentRunsModal
          key={`${runsProvider.provider}-${botId}`}
          botId={botId}
          botName={selectedBot?.name ?? botId}
          provider={runsProvider}
          onClose={() => setRunsProvider(null)}
        />
      ) : null}
    </Card>
  );
}
