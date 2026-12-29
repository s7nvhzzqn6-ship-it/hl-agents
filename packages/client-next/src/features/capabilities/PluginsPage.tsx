import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Puzzle, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  Switch,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { ActiveBotBanner, errorMessage, useActiveBot } from "./shared.tsx";

interface PluginView {
  id: string;
  version: string;
  description: string;
  trusted: boolean;
  enabledFor: string[];
  tools: string[];
  error?: string;
}

const PLUGINS_KEY = ["capabilities", "plugins"] as const;

const MANIFEST_PLACEHOLDER =
  '{"manifest":{"id":"my-plugin","version":"1.0.0","description":"...","permissions":[{"kind":"tools","names":["my_tool"]}]},"contribution":{"tools":[{"name":"my_tool","description":"...","inputSchema":{"type":"object"},"risk":"read","idempotent":true}]},"trusted":false}';

function parseManifest(text: string): { input?: Record<string, unknown>; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "JSON 解析失败，请检查格式" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "manifest 必须是一个 JSON 对象" };
  }
  const record = parsed as Record<string, unknown>;
  const manifest = record.manifest as Record<string, unknown> | undefined;
  const contribution = record.contribution as Record<string, unknown> | undefined;
  if (
    !manifest ||
    typeof manifest.id !== "string" ||
    !manifest.id ||
    typeof manifest.version !== "string" ||
    !Array.isArray(manifest.permissions)
  ) {
    return { error: "manifest 需要 id、version 与 permissions 数组" };
  }
  if (!contribution || !Array.isArray(contribution.tools)) {
    return { error: "contribution 需要 tools 数组" };
  }
  return { input: record };
}

export function PluginsPage() {
  const queryClient = useQueryClient();
  const { bots, bot, botId, setBotId } = useActiveBot();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [manifestText, setManifestText] = useState("");
  const [installError, setInstallError] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<PluginView | null>(null);

  const pluginsQuery = useQuery({
    queryKey: PLUGINS_KEY,
    queryFn: () => api.pluginList(),
  });
  const plugins: PluginView[] = pluginsQuery.data?.plugins ?? [];

  interface ActionInput {
    action: () => Promise<{ plugins: PluginView[] }>;
    success: string;
  }

  const act = useMutation({
    mutationFn: (input: ActionInput) => input.action(),
    onSuccess: (data, input) => {
      queryClient.setQueryData(PLUGINS_KEY, data);
      toast.success(input.success);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const install = useMutation({
    mutationFn: (input: Record<string, unknown>) => api.pluginInstall(input),
    onSuccess: (data) => {
      queryClient.setQueryData(PLUGINS_KEY, data);
      setInstallOpen(false);
      setManifestText("");
      setInstallError(null);
      toast.success("插件已安装");
    },
    onError: (error) => {
      const message = errorMessage(error);
      setInstallError(message);
      toast.error(message);
    },
  });

  async function run(key: string, action: () => Promise<{ plugins: PluginView[] }>, success: string): Promise<boolean> {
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

  function submitInstall(): void {
    setInstallError(null);
    const parsed = parseManifest(manifestText);
    if (parsed.error || !parsed.input) {
      setInstallError(parsed.error ?? "manifest 格式不正确");
      return;
    }
    install.mutate(parsed.input);
  }

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Puzzle size={16} />}
          title="插件"
          badges={plugins.length > 0 ? <Badge tone="neutral">{plugins.length} 个</Badge> : null}
          subtitle="工具级能力插件：安装后对下一轮对话生效，无需重启。"
          actions={
            <>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={13} />}
                aria-label="刷新插件"
                loading={pluginsQuery.isFetching && !pluginsQuery.isLoading}
                onClick={() => void pluginsQuery.refetch()}
              />
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                onClick={() => {
                  setInstallError(null);
                  setInstallOpen(true);
                }}
                aria-label="安装"
                title="安装"
              >
                <span className="hidden sm:inline">安装</span>
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="plugins-page" className="space-y-4">
        <ActiveBotBanner
          bot={bot}
          bots={bots}
          onSelect={setBotId}
          hint="插件安装为全局；敏感权限插件需先信任，并可为当前 Bot 单独启用。"
        />

        {pluginsQuery.isLoading ? (
          <LoadingState label="正在读取插件列表…" />
        ) : pluginsQuery.isError && !pluginsQuery.data ? (
          <ErrorState
            title="无法加载插件列表"
            message={errorMessage(pluginsQuery.error)}
            onRetry={() => void pluginsQuery.refetch()}
          />
        ) : plugins.length === 0 ? (
          <EmptyState
            fill
            icon={<Puzzle size={20} />}
            title="还没有安装插件"
            description="粘贴插件 manifest JSON 即可安装工具级能力插件；安装后对下一轮对话生效，无需重启。"
            action={
              <Button
                variant="primary"
                icon={<Plus size={13} />}
                onClick={() => {
                  setInstallError(null);
                  setInstallOpen(true);
                }}
              >
                安装第一个插件
              </Button>
            }
          />
        ) : (
          <div className="grid gap-2">
            {plugins.map((plugin) => {
              const enabled = botId ? plugin.enabledFor.includes(botId) : false;
              const busy = busyKey !== null;
              const uninstalling = busyKey === `uninstall:${plugin.id}`;
              return (
                <Card key={plugin.id} className="p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                          {plugin.id}
                        </span>
                        <Badge tone="neutral">v{plugin.version}</Badge>
                        <Badge tone={plugin.trusted ? "success" : "warning"}>
                          {plugin.trusted ? "已信任" : "未信任"}
                        </Badge>
                        {botId ? (
                          <Badge tone={enabled ? "info" : "neutral"}>
                            {enabled ? "当前 Bot 已启用" : "当前 Bot 未启用"}
                          </Badge>
                        ) : null}
                        {plugin.enabledFor.length > 0 ? (
                          <Badge tone="outline">{plugin.enabledFor.length} 个 Bot 启用</Badge>
                        ) : null}
                      </div>
                      {plugin.description ? (
                        <p className="text-[12px] leading-5 text-[var(--text-2)]">
                          {plugin.description}
                        </p>
                      ) : null}
                      <div className="flex items-start gap-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                        <span className="shrink-0 font-medium">工具</span>
                        <span className="min-w-0 break-words font-mono">
                          {plugin.tools.length ? plugin.tools.join(", ") : "无"}
                        </span>
                      </div>
                      {plugin.error ? (
                        <div className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[12px] text-[var(--danger)]">
                          {plugin.error}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                      {botId ? (
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] text-[var(--text-3)]">当前 Bot 启用</span>
                          <Switch
                            checked={enabled}
                            disabled={busy}
                            aria-label={`${enabled ? "停用" : "启用"}插件 ${plugin.id}`}
                            onCheckedChange={(checked) =>
                              void run(
                                `enable:${plugin.id}`,
                                () => api.pluginSetEnabled(plugin.id, botId, checked),
                                checked
                                  ? `已为 ${bot?.name ?? "当前 Bot"} 启用 ${plugin.id}`
                                  : `已停用 ${plugin.id}`,
                              )
                            }
                          />
                        </div>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        loading={busyKey === `trust:${plugin.id}`}
                        onClick={() =>
                          void run(
                            `trust:${plugin.id}`,
                            () => api.pluginSetTrusted(plugin.id, !plugin.trusted),
                            plugin.trusted
                              ? `已取消信任 ${plugin.id}`
                              : `已信任 ${plugin.id}`,
                          )
                        }
                      >
                        {plugin.trusted ? "取消信任" : "信任"}
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="sm"
                        icon={<Trash2 size={12} />}
                        disabled={busy}
                        loading={uninstalling}
                        onClick={() => setUninstallTarget(plugin)}
                        aria-label={`卸载插件 ${plugin.id}`}
                      >
                        卸载
                      </Button>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={installOpen}
        onOpenChange={(open) => {
          if (!install.isPending) setInstallOpen(open);
        }}
        title="安装插件"
        description="粘贴插件 manifest JSON；安装后仅对启用的 Bot 生效，带敏感权限的插件需要再信任。"
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={install.isPending}
              onClick={() => setInstallOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={install.isPending}
              disabled={!manifestText.trim()}
              onClick={submitInstall}
            >
              安装插件
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Textarea
            value={manifestText}
            onChange={(event) => {
              setManifestText(event.target.value);
              setInstallError(null);
            }}
            placeholder={MANIFEST_PLACEHOLDER}
            spellCheck={false}
            aria-label="插件 manifest JSON"
            className="min-h-64 font-mono text-[11.5px] leading-5"
          />
          {installError ? (
            <div className="rounded-xl bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
              {installError}
            </div>
          ) : null}
          <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
            安装后可在列表中为当前 Bot 启用，敏感权限插件需先点击「信任」。
          </p>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(uninstallTarget)}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
        title="卸载插件"
        description={
          uninstallTarget
            ? `卸载插件「${uninstallTarget.id}」？卸载后其对所有 Bot 立即失效。`
            : undefined
        }
        confirmLabel="卸载"
        destructive
        busy={busyKey?.startsWith("uninstall:") ?? false}
        onConfirm={() => {
          if (!uninstallTarget) return;
          const target = uninstallTarget;
          void run(
            `uninstall:${target.id}`,
            () => api.pluginUninstall(target.id),
            `已卸载 ${target.id}`,
          ).then((ok) => {
            if (ok) setUninstallTarget(null);
          });
        }}
      />
    </PageLayout>
  );
}
