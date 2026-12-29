import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, RefreshCw, Settings, Wrench } from "lucide-react";
import type {
  CodeAgentProviderView,
  CodeAgentProvidersView,
  CodeAgentStatus,
  WorkspaceEnvironment,
} from "@hl/contracts";
import { api } from "../../../core/index.ts";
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
  cn,
} from "../../../ui/kit/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage, nativeEnvLabel } from "../schema.ts";
import { CodeAgentConfigModal } from "./CodeAgentConfigModal.tsx";

const AGENTS_KEY = ["settings", "code-agents"] as const;

const STATUS_META: Record<
  CodeAgentStatus,
  { label: string; tone: "success" | "warning" | "neutral" | "danger" }
> = {
  ready: { label: "就绪", tone: "success" },
  "needs-auth": { label: "需登录", tone: "warning" },
  "not-installed": { label: "未安装", tone: "neutral" },
  error: { label: "异常", tone: "danger" },
};

type ActionName = "refresh" | "install" | "update";

export function CodeAgentsSection() {
  const queryClient = useQueryClient();
  const [env, setEnv] = useState<WorkspaceEnvironment>("windows");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [configProvider, setConfigProvider] = useState<CodeAgentProviderView | null>(null);

  const agentsQuery = useQuery({
    queryKey: AGENTS_KEY,
    queryFn: () => api.codeAgents(),
    retry: false,
  });
  const data: CodeAgentProvidersView | undefined = agentsQuery.data;

  const envOptions: Array<{ value: WorkspaceEnvironment; label: string }> = data
    ? [
        { value: "windows", label: nativeEnvLabel(data.hostPlatform) },
        ...(data.wslSupported
          ? [
              {
                value: "wsl" as const,
                label: data.wslDistro ? `WSL · ${data.wslDistro}` : "WSL · Linux",
              },
            ]
          : []),
        ...(data.remoteSupported ? [{ value: "remote" as const, label: "远端 · SSH" }] : []),
      ]
    : [];

  const providers = data
    ? env === "wsl"
      ? data.wsl
      : env === "remote"
        ? data.remote
        : data.windows
    : [];

  async function runAction(
    provider: CodeAgentProviderView,
    action: ActionName,
  ): Promise<void> {
    const key = `${env}:${provider.provider}:${action}`;
    if (busyKey) return;
    setBusyKey(key);
    try {
      if (action === "refresh") {
        await api.refreshCodeAgent(provider.provider, env);
        toast.success(`已重新检测 ${provider.label}`);
      } else if (action === "install") {
        const result = await api.installCodeAgent(provider.provider, env);
        if (!result.ok) {
          toast.error(result.message ?? `${provider.label} 安装失败`);
          return;
        }
        toast.success(
          result.version
            ? `${provider.label} 安装完成 · v${result.version}`
            : result.message ?? `${provider.label} 安装完成`,
        );
      } else {
        const result = await api.updateCodeAgent(provider.provider, env);
        toast.success(result.message || (result.updated ? "已更新" : "已是最新版本"));
      }
      await queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
    } catch (caught) {
      const label =
        action === "install" ? "安装" : action === "update" ? "更新" : "重新检测";
      toast.error(`${label}失败：${errorMessage(caught)}`);
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>编码执行手（Code Agent）</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              管理 pi / CodeBuddy 等执行手的本地安装、登录状态与全局默认配置；配置按执行手全局生效。
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={agentsQuery.isFetching}
            disabled={agentsQuery.isFetching || Boolean(busyKey)}
            icon={<RefreshCw size={13} />}
            onClick={() => void agentsQuery.refetch()}
          >
            刷新列表
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {envOptions.length > 0 ? (
            <div className="inline-flex flex-wrap gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] p-1">
              {envOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={env === option.value}
                  onClick={() => setEnv(option.value)}
                  className={cn(
                    "min-h-9 rounded-md px-3 py-1.5 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] sm:min-h-0",
                    env === option.value
                      ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                      : "text-[var(--text-2)] hover:text-[var(--text-1)]",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}

          {agentsQuery.isError && data ? (
            <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[11.5px] text-[var(--warning)]">
              刷新执行手列表失败：{errorMessage(agentsQuery.error)}。当前显示的是上一次数据。
            </div>
          ) : null}
        </CardContent>
      </Card>

      {agentsQuery.isError && !data ? (
        <ErrorState
          title="无法加载执行手"
          message={errorMessage(agentsQuery.error)}
          onRetry={() => void agentsQuery.refetch()}
        />
      ) : !data ? (
        <LoadingState label="正在检测执行手…" />
      ) : providers.length === 0 ? (
        <EmptyState
          title={env === "remote" ? "暂无远端执行手探测结果" : "暂无可用执行手"}
          description={
            env === "remote"
              ? "请先在「连接」中配置远端 SSH 连接，再刷新或重新检测。"
              : "宿主尚未返回执行手列表，请尝试刷新。"
          }
        />
      ) : (
        <div className="space-y-3">
          {providers.map((provider) => {
            const status = STATUS_META[provider.status] ?? STATUS_META.error;
            const isBusy = busyKey?.startsWith(`${env}:${provider.provider}:`) === true;
            const installed = provider.status === "ready" || provider.status === "needs-auth";
            return (
              <Card key={provider.provider}>
                <CardHeader>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <CardTitle>{provider.label}</CardTitle>
                      <Badge tone={status.tone}>{status.label}</Badge>
                      {provider.version ? (
                        <span className="font-mono text-[11px] text-[var(--text-3)]">
                          v{provider.version}
                        </span>
                      ) : null}
                      {provider.supportsReadOnly ? <Badge tone="outline">支持只读</Badge> : null}
                      {provider.supportsMcp ? <Badge tone="outline">MCP</Badge> : null}
                      {provider.supportsSkills ? <Badge tone="outline">Skills</Badge> : null}
                    </div>
                    {provider.hint ? (
                      <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                        {provider.hint}
                      </p>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  {provider.binaryPath ? (
                    <div className="truncate font-mono text-[11.5px] text-[var(--text-3)]" title={provider.binaryPath}>
                      路径：{provider.binaryPath}
                    </div>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      loading={busyKey === `${env}:${provider.provider}:refresh`}
                      disabled={Boolean(busyKey)}
                      icon={<RefreshCw size={13} />}
                      onClick={() => void runAction(provider, "refresh")}
                    >
                      重新检测
                    </Button>
                    {!installed ? (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        loading={busyKey === `${env}:${provider.provider}:install`}
                        disabled={Boolean(busyKey)}
                        icon={<Download size={13} />}
                        onClick={() => void runAction(provider, "install")}
                      >
                        安装
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={busyKey === `${env}:${provider.provider}:update`}
                        disabled={Boolean(busyKey)}
                        icon={<Download size={13} />}
                        onClick={() => void runAction(provider, "update")}
                      >
                        检测更新
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isBusy}
                      icon={<Settings size={13} />}
                      onClick={() => setConfigProvider(provider)}
                    >
                      配置默认值
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <div className="flex items-start gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 text-[11.5px] leading-5 text-[var(--text-3)]">
        <Wrench size={13} className="mt-0.5 shrink-0" />
        <span>
          安装与更新在宿主机执行对应 CLI 的包管理器命令；密钥只加密存入保管库，不会以明文落盘或回显。
        </span>
      </div>

      {configProvider ? (
        <CodeAgentConfigModal
          provider={configProvider}
          onClose={() => setConfigProvider(null)}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
          }}
        />
      ) : null}
    </div>
  );
}
