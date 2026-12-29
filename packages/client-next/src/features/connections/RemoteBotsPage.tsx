import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bot, Check, Copy, Cpu } from "lucide-react";
import type { RemoteBotTemplate } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";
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
import { toast } from "../../ui/overlays/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { errorMessage, formatDateTime } from "./utils.ts";

type NodesResult = Awaited<ReturnType<typeof api.nodes>>;
type AgentsResult = Awaited<ReturnType<typeof api.codeAgents>>;

type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "brand" | "outline";

function friendlyError(caught: unknown, fallback: string): string {
  if (caught instanceof ApiError) {
    if (caught.status === 403 || caught.code === "FORBIDDEN") return "需要所有者或管理员权限";
    if (
      caught.status === 401 ||
      caught.code === "UNAUTHENTICATED" ||
      caught.code === "AUTH_REQUIRED"
    ) {
      return "登录已过期，请重新登录";
    }
    if (caught.code === "INVALID_ARGS") return "请求参数不合法";
    return caught.message || fallback;
  }
  return errorMessage(caught, fallback);
}

function agentStatusLabel(status: string): string {
  switch (status) {
    case "ready":
      return "就绪";
    case "needs-auth":
      return "需要登录";
    case "not-installed":
      return "未安装";
    case "error":
      return "异常";
    default:
      return status;
  }
}

function agentTone(status: string): BadgeTone {
  if (status === "ready") return "success";
  if (status === "needs-auth") return "warning";
  if (status === "error") return "danger";
  return "neutral";
}

export function RemoteBotsPage() {
  const navigate = useNavigate();
  const [nodesData, setNodesData] = useState<NodesResult | null>(null);
  const [templates, setTemplates] = useState<RemoteBotTemplate[]>([]);
  const [agents, setAgents] = useState<AgentsResult | null>(null);
  const [nodesError, setNodesError] = useState<string | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const [nodesRes, templatesRes, agentsRes] = await Promise.allSettled([
      api.nodes(),
      api.remoteBotTemplates(),
      api.codeAgents(),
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
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const copyText = async (text: string, key: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
      toast.success("已复制");
    } catch {
      toast.error("复制失败，请手动选择文本");
    }
  };

  const instances = nodesData?.instances ?? [];
  const nodes = nodesData?.nodes ?? [];
  const onlineInstances = instances.reduce(
    (count, instance) => count + (instance.online ? 1 : 0),
    0,
  );
  const onlineNodes = nodes.reduce((count, node) => count + (node.online ? 1 : 0), 0);

  const envGroups: Array<{
    key: string;
    label: string;
    providers: AgentsResult["windows"];
  }> = agents
    ? [
        { key: "windows", label: "本机 Windows", providers: agents.windows ?? [] },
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
      count + group.providers.reduce((sum, provider) => sum + (provider.status === "ready" ? 1 : 0), 0),
    0,
  );

  const header = (
    <PageHeader
      title="远端 Bot 实例"
      subtitle="查看已部署的远端 Bot 实例、节点连接、部署模板与执行手状态。"
      actions={
        <div className="flex items-center gap-1.5">
          <Button variant="secondary" size="sm" onClick={() => navigate("/remote-hosts")}>
            远端主机
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
            刷新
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

        <Card>
          <CardHeader>
            <div>
              <CardTitle>已登记实例</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                通过部署或签发凭证接入的远端 Bot 实例
              </p>
            </div>
            <Badge tone={onlineInstances > 0 ? "success" : "neutral"}>
              {onlineInstances} 在线 / {instances.length}
            </Badge>
          </CardHeader>
          <CardContent>
            {nodesError ? (
              <EmptyState
                icon={<Bot size={20} />}
                title="无法读取远端 Bot 实例"
                description={nodesError}
              />
            ) : instances.length === 0 ? (
              <EmptyState
                icon={<Bot size={20} />}
                title="还没有远端 Bot 实例"
                description="在远端主机上部署 worker 或签发接入凭证后，实例会显示在这里。"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => navigate("/remote-hosts")}
                  >
                    管理远端主机
                  </Button>
                }
              />
            ) : (
              <div className="space-y-2">
                {instances.map((instance) => {
                  const endpoint = instance.endpoint;
                  return (
                    <div
                      key={instance.instanceId}
                      className="flex flex-wrap items-start gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5"
                    >
                      <span
                        className={
                          "mt-1 h-2.5 w-2.5 shrink-0 rounded-full " +
                          (instance.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]")
                        }
                      />
                      <div className="min-w-[180px] flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="min-w-0 truncate font-mono text-[12.5px] font-medium text-[var(--text-1)]">
                            {instance.instanceId}
                          </code>
                          <Badge tone={instance.online ? "success" : "neutral"}>
                            {instance.online ? "在线" : "离线"}
                          </Badge>
                          {instance.deployTemplateName ? (
                            <Badge tone="neutral">模板 {instance.deployTemplateName}</Badge>
                          ) : null}
                          {instance.modelName ? (
                            <Badge tone="info">模型 {instance.modelName}</Badge>
                          ) : null}
                        </div>
                        {endpoint ? (
                          <div className="mt-1 flex items-center gap-1.5">
                            <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-[var(--text-3)]">
                              {endpoint}
                            </code>
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() =>
                                void copyText(endpoint, `endpoint-${instance.instanceId}`)
                              }
                              icon={
                                copied === `endpoint-${instance.instanceId}` ? (
                                  <Check size={11} />
                                ) : (
                                  <Copy size={11} />
                                )
                              }
                            >
                              复制
                            </Button>
                          </div>
                        ) : (
                          <div className="mt-1 text-[11px] text-[var(--text-3)]">
                            尚未部署访问端点，等待节点启动
                          </div>
                        )}
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-3)]">
                          {instance.remoteHost ? (
                            <span>
                              主机：{instance.remoteHost}
                              {instance.port ? `:${instance.port}` : ""}
                            </span>
                          ) : null}
                          {instance.connectionId ? (
                            <span>SSH 连接：{instance.connectionId}</span>
                          ) : null}
                        </div>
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
              <CardTitle>节点连接</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                节点最近一次心跳上报的在线状态与能力
              </p>
            </div>
            <Badge tone={onlineNodes > 0 ? "success" : "neutral"}>
              {onlineNodes} 在线
            </Badge>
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
                        <code className="truncate font-mono text-[12.5px] font-medium text-[var(--text-1)]">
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
                      <span className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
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

        <Card>
          <CardHeader>
            <div>
              <CardTitle>执行手状态</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                本机、WSL 与远端环境探测到的代码执行手
              </p>
            </div>
            <Badge tone={agentsError ? "warning" : readyAgents > 0 ? "success" : "neutral"}>
              {agentsError ? "不可用" : `${readyAgents} 项就绪`}
            </Badge>
          </CardHeader>
          <CardContent>
            {agentsError ? (
              <EmptyState
                icon={<Cpu size={20} />}
                title="无法读取执行手状态"
                description={agentsError}
              />
            ) : envGroups.every((group) => group.providers.length === 0) ? (
              <EmptyState
                icon={<Cpu size={20} />}
                title="未检测到执行手"
                description="当前环境的 Windows / WSL / 远端均没有可用执行手。"
              />
            ) : (
              <div className="space-y-3">
                {envGroups.map((group) =>
                  group.providers.length === 0 ? null : (
                    <div key={group.key}>
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-3)]">
                        {group.label}
                        <Badge tone="neutral">{group.providers.length}</Badge>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {group.providers.map((provider) => (
                          <div
                            key={`${group.key}-${provider.provider}`}
                            className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2"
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
                          </div>
                        ))}
                      </div>
                    </div>
                  ),
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </PageLayout>
  );
}
