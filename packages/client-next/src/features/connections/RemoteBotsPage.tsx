import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bot, Cpu, Monitor, RefreshCw } from "lucide-react";
import type { BotSummary, RemoteBotTemplate, RemoteConnectionView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  LoadingState,
} from "../../ui/kit/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { BotDeploymentSection } from "./BotDeploymentSection.tsx";
import { CodeAgentsSection } from "./CodeAgentsSection.tsx";
import { RemoteBotInstancesSection } from "./RemoteBotInstancesSection.tsx";
import {
  friendlyError,
  type AgentsResult,
  type NodesResult,
} from "./remote-bots-shared.ts";
import { formatDateTime } from "./utils.ts";

export function RemoteBotsPage() {
  const navigate = useNavigate();
  const [nodesData, setNodesData] = useState<NodesResult | null>(null);
  const [templates, setTemplates] = useState<RemoteBotTemplate[]>([]);
  const [agents, setAgents] = useState<AgentsResult | null>(null);
  const [connections, setConnections] = useState<RemoteConnectionView[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [nodesError, setNodesError] = useState<string | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const [nodesRes, templatesRes, agentsRes, connectionsRes, botsRes, settingsRes] =
      await Promise.allSettled([
        api.nodes(),
        api.remoteBotTemplates(),
        api.codeAgents(),
        api.remoteConnections(),
        api.bots(),
        api.settings(),
      ]);
    if (nodesRes.status === "fulfilled") {
      setNodesData(nodesRes.value);
      setNodesError(null);
    } else {
      setNodesData(null);
      setNodesError(friendlyError(nodesRes.reason, "无法读取远端 Bot 实例"));
    }
    if (templatesRes.status === "fulfilled") {
      setTemplates(
        Array.isArray(templatesRes.value.templates) ? templatesRes.value.templates : [],
      );
      setTemplatesError(null);
    } else {
      setTemplates([]);
      setTemplatesError(friendlyError(templatesRes.reason, "无法读取远端模板"));
    }
    if (agentsRes.status === "fulfilled") {
      setAgents(agentsRes.value);
      setAgentsError(null);
    } else {
      setAgents(null);
      setAgentsError(friendlyError(agentsRes.reason, "无法读取执行手状态"));
    }
    if (connectionsRes.status === "fulfilled") {
      setConnections(
        Array.isArray(connectionsRes.value.connections)
          ? connectionsRes.value.connections
          : [],
      );
    } else {
      setConnections([]);
    }
    if (botsRes.status === "fulfilled") {
      setBots(Array.isArray(botsRes.value) ? botsRes.value : []);
    } else {
      setBots([]);
    }
    if (settingsRes.status === "fulfilled") {
      setModels(settingsRes.value.models.map((model) => model.name));
    } else {
      setModels([]);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const instances = nodesData?.instances ?? [];
  const nodes = nodesData?.nodes ?? [];
  const onlineInstances = instances.reduce(
    (count, instance) => count + (instance.online ? 1 : 0),
    0,
  );
  const onlineNodes = nodes.reduce((count, node) => count + (node.online ? 1 : 0), 0);
  const readyAgents = agents
    ? [
        ...(agents.windows ?? []),
        ...(agents.wslSupported ? agents.wsl ?? [] : []),
        ...(agents.remoteSupported ? agents.remote ?? [] : []),
      ].reduce((count, provider) => count + (provider.status === "ready" ? 1 : 0), 0)
    : 0;

  const header = (
    <PageHeader
      title="远端 Bot 实例"
      subtitle="部署与绑定 Bot、管理远端节点与凭证、查看执行手状态与运行记录。"
      actions={
        <div className="flex items-center gap-1">
          <Button
            variant="secondary"
            size="sm"
            icon={<Monitor size={13} />}
            aria-label="远端主机"
            title="远端主机"
            onClick={() => navigate("/remote-hosts")}
          >
            <span className="hidden sm:inline">远端主机</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw size={13} />}
            aria-label="刷新"
            title="刷新"
            onClick={() => void load()}
            loading={loading}
          >
            <span className="hidden sm:inline">刷新</span>
          </Button>
        </div>
      }
    />
  );

  if (loading && !nodesData && !agents && templates.length === 0) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在读取远端 Bot 状态…" />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Card>
            <CardContent className="py-3">
              <div className="text-[11px] text-[var(--text-3)]">已登记实例</div>
              <div className="mt-1 text-[18px] font-semibold text-[var(--text-1)]">
                {instances.length}
              </div>
              <div className="text-[11px] text-[var(--text-3)]">{onlineInstances} 个在线</div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="py-3">
              <div className="text-[11px] text-[var(--text-3)]">节点连接</div>
              <div className="mt-1 text-[18px] font-semibold text-[var(--text-1)]">
                {onlineNodes} / {nodes.length}
              </div>
              <div className="text-[11px] text-[var(--text-3)]">在线节点 / 已上报节点</div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="py-3">
              <div className="text-[11px] text-[var(--text-3)]">远端部署模板</div>
              <div className="mt-1 text-[18px] font-semibold text-[var(--text-1)]">
                {templates.length}
              </div>
              <div className="text-[11px] text-[var(--text-3)]">用于 worker 能力声明</div>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="py-3">
              <div className="text-[11px] text-[var(--text-3)]">执行手</div>
              <div className="mt-1 text-[18px] font-semibold text-[var(--text-1)]">
                {readyAgents}
              </div>
              <div className="text-[11px] text-[var(--text-3)]">项就绪</div>
            </CardContent>
          </Card>
        </div>

        <RemoteBotInstancesSection
          instances={instances}
          connections={connections}
          templates={templates}
          models={models}
          error={nodesError}
          onReload={load}
        />

        <BotDeploymentSection bots={bots} connections={connections} instances={instances} />

        <Card>
          <CardHeader>
            <div>
              <CardTitle>节点连接</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                节点最近一次心跳上报的在线状态与能力
              </p>
            </div>
            <Badge tone={onlineNodes > 0 ? "success" : "neutral"}>{onlineNodes} 在线</Badge>
          </CardHeader>
          <CardContent>
            {nodesError ? (
              <EmptyState
                icon={<Cpu size={20} />}
                title="无法读取节点状态"
                description={nodesError}
              />
            ) : nodes.length === 0 ? (
              <EmptyState
                icon={<Cpu size={20} />}
                title="暂无节点心跳"
                description="远端实例启动并接入后会在这里上报在线状态与能力。"
              />
            ) : (
              <div className="space-y-2">
                {nodes.map((node) => {
                  const capabilities = node.capabilities?.capabilities ?? [];
                  return (
                    <div
                      key={node.instanceId}
                      className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <code className="min-w-0 max-w-full truncate font-mono text-[12.5px] font-medium text-[var(--text-1)]">
                          {node.instanceId}
                        </code>
                        <Badge tone={node.online ? "success" : "neutral"}>
                          {node.online ? "在线" : "离线"}
                        </Badge>
                        <Badge tone="outline">
                          协议 v{node.capabilities?.version ?? "—"}
                        </Badge>
                        <span className="ml-auto text-[11px] text-[var(--text-3)]">
                          最近心跳：
                          {node.lastSeen ? formatDateTime(node.lastSeen) : "—"}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {capabilities.length === 0 ? (
                          <span className="text-[11px] text-[var(--text-3)]">未上报能力</span>
                        ) : (
                          capabilities.map((capability) => (
                            <Badge key={capability} tone="neutral">
                              {capability}
                            </Badge>
                          ))
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>远端部署模板</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                部署远端 worker 时下发的能力声明
              </p>
            </div>
            <Badge tone="neutral">{templates.length}</Badge>
          </CardHeader>
          <CardContent>
            {templatesError ? (
              <EmptyState
                icon={<Bot size={20} />}
                title="无法读取远端模板"
                description={templatesError}
              />
            ) : templates.length === 0 ? (
              <EmptyState
                icon={<Bot size={20} />}
                title="暂无远端模板"
                description="未配置自定义模板时，部署会使用默认全功能模板。"
              />
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {templates.map((template) => (
                  <div
                    key={template.id}
                    className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 max-w-full truncate text-[12.5px] font-medium text-[var(--text-1)]">
                        {template.name}
                      </span>
                      {template.builtin ? <Badge tone="info">内置</Badge> : null}
                      <Badge tone="outline">v{template.version}</Badge>
                    </div>
                    {template.description ? (
                      <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">
                        {template.description}
                      </p>
                    ) : null}
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {template.capabilities.length === 0 ? (
                        <span className="text-[11px] text-[var(--text-3)]">未声明能力</span>
                      ) : (
                        template.capabilities.map((capability) => (
                          <Badge key={capability} tone="neutral">
                            {capability}
                          </Badge>
                        ))
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <CodeAgentsSection
          agents={agents}
          error={agentsError}
          connections={connections}
          bots={bots}
          onReload={load}
        />
      </div>
    </PageLayout>
  );
}
