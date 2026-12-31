import { Component, Suspense, useEffect, useState, type ErrorInfo, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, FileText, Play, RefreshCw, RotateCw, Square, Wrench } from "lucide-react";
import type { PluginView } from "@hl/contracts";
import { useHostEvent } from "../../core/index.ts";
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { PluginUiProvider } from "./bridge.tsx";
import { getBuiltinPluginUi } from "./builtin/registry.tsx";
import { IframePluginHost } from "./IframePluginHost.tsx";
import { PluginLogsModal } from "./PluginLogsModal.tsx";
import {
  errorMessage,
  KIND_LABEL,
  PLUGINS_KEY,
  PluginIcon,
  PluginStatusBadge,
  pluginApi,
  pluginDisplayName,
  stoppedReasonLabel,
  type PluginListData,
} from "./shared.tsx";
import { usePluginLease } from "./usePluginLease.ts";

class PluginUiErrorBoundary extends Component<
  { children: ReactNode; onReload: () => void },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("plugin ui crashed", error, info);
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
          <ErrorState title="插件界面出错" message={this.state.error.message} />
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw size={13} />}
            onClick={this.props.onReload}
          >
            重新加载
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

function CenteredCard({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto p-4">
      <Card className="w-full max-w-lg p-5">{children}</Card>
    </div>
  );
}

export function PluginHostPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pluginId = "" } = useParams<{ pluginId: string }>();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [boundaryKey, setBoundaryKey] = useState(0);
  const [logsOpen, setLogsOpen] = useState(false);

  const pluginsQuery = useQuery<PluginListData>({
    queryKey: PLUGINS_KEY,
    queryFn: () => pluginApi.pluginList(),
  });
  const plugins = pluginsQuery.data?.plugins ?? [];
  const plugin = plugins.find((item) => item.id === pluginId) ?? null;

  usePluginLease(plugin);

  useEffect(() => {
    setBoundaryKey(0);
    setLogsOpen(false);
  }, [pluginId]);

  useHostEvent("plugin.status", (event) => {
    if (event.pluginId !== pluginId) return;
    void queryClient.invalidateQueries({ queryKey: PLUGINS_KEY });
  });

  const act = useMutation({
    mutationFn: (input: { action: () => Promise<PluginListData>; success: string }) => input.action(),
    onSuccess: (data, input) => {
      queryClient.setQueryData(PLUGINS_KEY, data);
      toast.success(input.success);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const trust = useMutation({
    mutationFn: () => pluginApi.pluginSetTrusted(pluginId, true),
    onSuccess: async (data) => {
      queryClient.setQueryData(PLUGINS_KEY, data);
      await queryClient.invalidateQueries({ queryKey: PLUGINS_KEY });
      toast.success("已信任插件");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  async function run(key: string, action: () => Promise<PluginListData>, success: string): Promise<boolean> {
    setBusyKey(key);
    try {
      await act.mutateAsync({ action, success });
      return true;
    } catch {
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  const name = plugin ? pluginDisplayName(plugin) : pluginId;
  const busy = busyKey !== null || trust.isPending;

  let body: ReactNode;
  if (pluginsQuery.isLoading && !pluginsQuery.data) {
    body = <LoadingState className="flex-1" label="正在读取插件…" />;
  } else if (pluginsQuery.isError && !pluginsQuery.data) {
    body = (
      <div className="flex flex-1 items-center justify-center p-4">
        <ErrorState
          title="无法加载插件"
          message={errorMessage(pluginsQuery.error)}
          onRetry={() => void pluginsQuery.refetch()}
        />
      </div>
    );
  } else if (!plugin) {
    body = (
      <div className="flex flex-1 items-center justify-center p-4">
        <EmptyState
          icon={<PluginIcon size={20} />}
          title="未找到插件"
          description={`插件「${pluginId}」不存在或已卸载。`}
          action={
            <Button
              variant="secondary"
              size="sm"
              icon={<ArrowLeft size={13} />}
              onClick={() => void navigate("/plugins")}
            >
              返回插件列表
            </Button>
          }
        />
      </div>
    );
  } else {
    body = renderPluginBody(plugin);
  }

  function renderPluginBody(current: PluginView): ReactNode {
    if (current.disabled) {
      return (
        <CenteredCard>
          <div className="space-y-3" data-testid="plugin-disabled-card">
            <div className="flex items-center gap-2">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-2)]">
                <PluginIcon token={current.icon} size={17} />
              </span>
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--text-1)]">插件已停用</div>
                <div className="text-[11.5px] text-[var(--text-3)]">
                  {KIND_LABEL[current.kind] ?? current.kind}插件 · v{current.version}
                </div>
              </div>
            </div>
            <p className="text-[12px] leading-5 text-[var(--text-2)]">
              该插件已在全局停用，不会注入工具或启动进程。请前往插件应用中心启用。
            </p>
            <div className="flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                icon={<ArrowLeft size={13} />}
                onClick={() => void navigate("/plugins")}
              >
                在插件应用中心启用
              </Button>
            </div>
          </div>
        </CenteredCard>
      );
    }

    if (
      current.kind !== "legacy" &&
      current.status === "stopped" &&
      current.stoppedReason === "manual"
    ) {
      const starting = busyKey === "start";
      return (
        <CenteredCard>
          <div className="space-y-3" data-testid="plugin-stopped-card">
            <div className="flex items-center gap-2">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-2)]">
                <PluginIcon token={current.icon} size={17} />
              </span>
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--text-1)]">插件已停止</div>
                <div className="text-[11.5px] text-[var(--text-3)]">
                  {KIND_LABEL[current.kind] ?? current.kind}插件 · v{current.version}
                </div>
              </div>
            </div>
            <p className="text-[12px] leading-5 text-[var(--text-2)]">
              插件进程已手动停止，点击启动重新加载。
            </p>
            <div className="flex justify-end">
              <Button
                variant="primary"
                size="sm"
                icon={<Play size={13} />}
                disabled={busy}
                loading={starting}
                onClick={() => {
                  void run(
                    "start",
                    () => pluginApi.pluginRestart(current.id),
                    `已启动 ${pluginDisplayName(current)}`,
                  ).then(() => queryClient.invalidateQueries({ queryKey: PLUGINS_KEY }));
                }}
              >
                启动
              </Button>
            </div>
          </div>
        </CenteredCard>
      );
    }

    const needsTrust = current.kind !== "builtin" && !current.trusted;
    if (needsTrust) {
      return (
        <CenteredCard>
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-2)]">
                <PluginIcon token={current.icon} size={17} />
              </span>
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold text-[var(--text-1)]">需要信任此插件</div>
                <div className="text-[11.5px] text-[var(--text-3)]">
                  {KIND_LABEL[current.kind] ?? current.kind}插件 · v{current.version}
                </div>
              </div>
            </div>
            <p className="text-[12px] leading-5 text-[var(--text-2)]">
              该插件尚未被信任，信任后才会运行并加载界面。请确认来源可靠后再继续。
            </p>
            {current.error ? (
              <div className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[12px] text-[var(--danger)]">
                {current.error}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => void navigate("/plugins")}>
                返回列表
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={trust.isPending}
                disabled={busy && !trust.isPending}
                onClick={() => trust.mutate()}
              >
                信任
              </Button>
            </div>
          </div>
        </CenteredCard>
      );
    }

    if (current.error) {
      return (
        <div className="flex flex-1 items-center justify-center p-4">
          <ErrorState
            title="插件加载失败"
            message={current.error}
            onRetry={() => {
              if (current.status === "failed") {
                void run(
                  "restart",
                  () => pluginApi.pluginRestart(current.id),
                  `已重启 ${pluginDisplayName(current)}`,
                );
              } else {
                void pluginsQuery.refetch();
              }
            }}
          />
        </div>
      );
    }

    if (!current.hasUi) {
      return (
        <CenteredCard>
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-2)]">
                <Wrench size={15} />
              </span>
              <div className="text-[13.5px] font-semibold text-[var(--text-1)]">此插件仅提供 AI 工具</div>
            </div>
            <p className="text-[12px] leading-5 text-[var(--text-2)]">
              它没有独立的应用界面；启用后，其工具会出现在 AI 的可用工具列表中。
            </p>
            <div className="flex items-start gap-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              <span className="shrink-0 font-medium">工具</span>
              <span className="min-w-0 break-words font-mono">
                {current.tools.length ? current.tools.join(", ") : "无"}
              </span>
            </div>
            <div className="text-[11.5px] leading-4 text-[var(--text-3)]">
              {current.enabledFor.length > 0
                ? `已在 ${current.enabledFor.length} 个 Bot 启用。`
                : "尚未对任何 Bot 启用，请返回插件列表为 Bot 打开启用开关。"}
            </div>
            <div className="flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                icon={<ArrowLeft size={13} />}
                onClick={() => void navigate("/plugins")}
              >
                返回插件列表
              </Button>
            </div>
          </div>
        </CenteredCard>
      );
    }

    const mode = current.ui?.mode ?? (current.kind === "builtin" ? "component" : "iframe");
    if (mode === "component") {
      const BuiltinUi = getBuiltinPluginUi(current.id);
      if (!BuiltinUi) {
        return (
          <div className="flex flex-1 items-center justify-center p-4">
            <EmptyState
              icon={<PluginIcon token={current.icon} size={20} />}
              title="未注册该内置插件界面"
              description={`没有找到内置插件「${current.id}」对应的界面组件。`}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<ArrowLeft size={13} />}
                  onClick={() => void navigate("/plugins")}
                >
                  返回插件列表
                </Button>
              }
            />
          </div>
        );
      }
      return (
        <PluginUiProvider pluginId={current.id} initialStatus={current.status}>
          <PluginUiErrorBoundary key={boundaryKey} onReload={() => setBoundaryKey((key) => key + 1)}>
            <Suspense fallback={<LoadingState className="flex-1" label="正在加载插件界面…" />}>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="plugin-ui-component">
                <BuiltinUi />
              </div>
            </Suspense>
          </PluginUiErrorBoundary>
        </PluginUiProvider>
      );
    }

    return (
      <PluginUiProvider pluginId={current.id} initialStatus={current.status}>
        <IframePluginHost plugin={current} />
      </PluginUiProvider>
    );
  }

  return (
    <div
      className="flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-[var(--canvas)] text-[var(--text-1)]"
      data-testid="plugin-host-page"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--canvas)] px-3 py-2">
        <Button
          variant="ghost"
          size="sm"
          icon={<ArrowLeft size={15} />}
          aria-label="返回插件列表"
          title="返回插件列表"
          onClick={() => void navigate("/plugins")}
        />
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-2)]">
          <PluginIcon token={plugin?.icon} size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h1 className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-1)]">{name}</h1>
            {plugin ? <PluginStatusBadge status={plugin.status} /> : null}
            {plugin?.disabled ? <Badge tone="neutral">已停用</Badge> : null}
            {plugin && !plugin.disabled && plugin.status === "stopped" && stoppedReasonLabel(plugin.stoppedReason) ? (
              <Badge tone="outline" title={stoppedReasonLabel(plugin.stoppedReason) ?? undefined}>
                {stoppedReasonLabel(plugin.stoppedReason)}
              </Badge>
            ) : null}
            {plugin && plugin.kind !== "builtin" ? (
              <Badge tone={plugin.trusted ? "success" : "warning"}>
                {plugin.trusted ? "已信任" : "未信任"}
              </Badge>
            ) : null}
          </div>
          {plugin ? (
            <div className="truncate text-[11px] leading-4 text-[var(--text-3)]">
              {plugin.kind === "builtin" ? "内置插件" : KIND_LABEL[plugin.kind] ?? plugin.kind}
              {plugin.enabledFor.length > 0 ? ` · ${plugin.enabledFor.length} 个 Bot 启用` : " · 尚未对 Bot 启用"}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {plugin && !plugin.disabled && plugin.kind !== "legacy" && plugin.status === "stopped" && plugin.stoppedReason === "manual" ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Play size={12} />}
              disabled={busy}
              loading={busyKey === "start"}
              onClick={() => {
                void run(
                  "start",
                  () => pluginApi.pluginRestart(plugin.id),
                  `已启动 ${pluginDisplayName(plugin)}`,
                ).then(() => queryClient.invalidateQueries({ queryKey: PLUGINS_KEY }));
              }}
            >
              启动
            </Button>
          ) : null}
          {plugin && !plugin.disabled && plugin.kind !== "legacy" && (plugin.status === "ready" || plugin.status === "starting" || plugin.status === "restarting") ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<Square size={12} />}
              disabled={busy}
              loading={busyKey === "stop"}
              onClick={() => {
                void run(
                  "stop",
                  () => pluginApi.pluginStop(plugin.id),
                  `已停止 ${pluginDisplayName(plugin)}`,
                ).then(() => queryClient.invalidateQueries({ queryKey: PLUGINS_KEY }));
              }}
            >
              停止
            </Button>
          ) : null}
          {plugin?.status === "failed" && !plugin.disabled ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCw size={12} />}
                disabled={busy}
                loading={busyKey === "restart"}
                onClick={() =>
                  void run(
                    "restart",
                    () => pluginApi.pluginRestart(plugin.id),
                    `已重启 ${pluginDisplayName(plugin)}`,
                  )
                }
              >
                重试
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon={<FileText size={12} />}
                disabled={busy}
                onClick={() => setLogsOpen(true)}
              >
                日志
              </Button>
            </>
          ) : null}
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{body}</div>
      <PluginLogsModal
        plugin={logsOpen ? plugin : null}
        onOpenChange={(open) => {
          if (!open) setLogsOpen(false);
        }}
      />
    </div>
  );
}
