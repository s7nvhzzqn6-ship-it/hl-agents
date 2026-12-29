import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, FolderPlus, KeyRound, Link2, RefreshCw, RotateCw, Trash2 } from "lucide-react";
import type { ConnectorState } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  IconButton,
  Input,
  LoadingState,
  Switch,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../ui/overlays/index.ts";
import {
  ActiveBotBanner,
  copyText,
  errorMessage,
  formatTime,
  useActiveBot,
} from "./shared.tsx";

const CONNECTORS_KEY = ["capabilities", "connectors"] as const;

const STATE_META: Record<
  ConnectorState,
  { label: string; tone: "success" | "neutral" | "warning" | "danger" }
> = {
  connected: { label: "已连接", tone: "success" },
  disconnected: { label: "未连接", tone: "neutral" },
  error: { label: "需信任 / 异常", tone: "warning" },
  disabled: { label: "已停用", tone: "neutral" },
};

function bridgeCommand(connectorId: string, script: string, token: string): string {
  const host = typeof window !== "undefined" ? window.location.origin : "";
  return `powershell.exe -ExecutionPolicy Bypass -File .\\examples\\connectors\\windows-notify\\${script} -ConnectorId ${connectorId} -HostUrl ${host} -Token ${token}`;
}

export function ConnectorsPage() {
  const queryClient = useQueryClient();
  const { bots, bot, setBotId } = useActiveBot();
  const [dirInput, setDirInput] = useState("");
  const [updateIds, setUpdateIds] = useState<Set<string>>(new Set());
  const [checking, setChecking] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const connectorsQuery = useQuery({
    queryKey: CONNECTORS_KEY,
    queryFn: () => api.connectors(),
  });
  const connectors = connectorsQuery.data?.connectors ?? [];
  const localDirs = connectorsQuery.data?.localDirs ?? [];

  interface ActionInput {
    action: () => Promise<unknown>;
    success: string;
  }

  const act = useMutation({
    mutationFn: (input: ActionInput) => input.action(),
    onSuccess: (_data, input) => {
      toast.success(input.success);
      return queryClient.invalidateQueries({ queryKey: CONNECTORS_KEY });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  async function run(key: string, action: () => Promise<unknown>, success: string): Promise<boolean> {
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

  async function copyToClipboard(text: string, label = "已复制"): Promise<void> {
    try {
      await copyText(text);
      toast.success(label);
    } catch {
      toast.error("复制失败，请手动选择文本复制");
    }
  }

  async function addDir(): Promise<void> {
    const value = dirInput.trim();
    if (!value) return;
    if (await run("add-dir", () => api.connectorAddLocalDir(value), "已添加本地扫描目录")) {
      setDirInput("");
    }
  }

  async function checkUpdates(): Promise<void> {
    setChecking(true);
    try {
      const result = await api.connectorCheckUpdates();
      const changed = result.updates.filter((item) => item.changed);
      setUpdateIds(new Set(changed.map((item) => item.id)));
      if (changed.length > 0) {
        toast.success(`发现 ${changed.length} 个连接器可更新`);
      } else {
        toast.success("所有连接器都是最新版本");
      }
      await queryClient.invalidateQueries({ queryKey: CONNECTORS_KEY });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setChecking(false);
    }
  }

  const enabledCount = connectors.filter((item) => item.enabled).length;
  const trustedCount = connectors.filter((item) => item.trusted).length;

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Link2 size={16} />}
          title="连接器"
          badges={connectors.length > 0 ? <Badge tone="neutral">{connectors.length} 个</Badge> : null}
          subtitle={
            connectorsQuery.isLoading
              ? "从本地目录或 GitHub 安装外部能力包，按 Bot 决定谁可以使用。"
              : `${connectors.length} 个连接器 · ${enabledCount} 启用 · ${trustedCount} 已信任`
          }
          actions={
            <>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={13} />}
                aria-label="刷新连接器"
                loading={connectorsQuery.isFetching && !connectorsQuery.isLoading}
                onClick={() => void connectorsQuery.refetch()}
              />
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCw size={13} />}
                loading={checking}
                onClick={() => void checkUpdates()}
                aria-label="检查更新"
                title="检查更新"
              >
                <span className="hidden sm:inline">检查更新</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<KeyRound size={13} />}
                disabled={busyKey !== null}
                onClick={() => setRotateOpen(true)}
                aria-label="重置 Token"
                title="重置 Token"
              >
                <span className="hidden sm:inline">重置 Token</span>
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="connectors-page" className="space-y-4">
        <ActiveBotBanner
          bot={bot}
          bots={bots}
          onSelect={setBotId}
          hint="连接器安装、信任与启用为全局配置；每个 Bot 可在助理设置中选择启用哪些连接器。"
        />

        {connectorsQuery.isLoading ? (
          <LoadingState label="正在加载连接器…" />
        ) : connectorsQuery.isError && !connectorsQuery.data ? (
          <ErrorState
            title="无法加载连接器"
            message={errorMessage(connectorsQuery.error)}
            onRetry={() => void connectorsQuery.refetch()}
          />
        ) : (
          <>
            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>本地扫描目录</CardTitle>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
                    只读扫描目录中的 connector.json 连接器包。
                  </p>
                </div>
              </CardHeader>
              <CardContent className="space-y-2">
                {localDirs.length === 0 ? (
                  <div className="text-[12px] text-[var(--text-3)]">还没有配置扫描目录</div>
                ) : (
                  <div className="space-y-1.5">
                    {localDirs.map((dir) => (
                      <div
                        key={dir}
                        className="flex items-center gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5"
                      >
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--text-2)]"
                          title={dir}
                        >
                          {dir}
                        </span>
                        <IconButton
                          label={`移除目录 ${dir}`}
                          size="sm"
                          variant="danger"
                          disabled={busyKey !== null}
                          onClick={() =>
                            void run(
                              `remove-dir:${dir}`,
                              () => api.connectorRemoveLocalDir(dir),
                              "已移除本地扫描目录",
                            )
                          }
                        >
                          <Trash2 size={12} />
                        </IconButton>
                      </div>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <Input
                    value={dirInput}
                    onChange={(event) => setDirInput(event.target.value)}
                    placeholder="/绝对路径/connectors"
                    aria-label="本地扫描目录"
                    spellCheck={false}
                    className="h-8 min-w-[200px] flex-1 text-[12px]"
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void addDir();
                      }
                    }}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<FolderPlus size={12} />}
                    loading={busyKey === "add-dir"}
                    disabled={!dirInput.trim() || busyKey !== null}
                    onClick={() => void addDir()}
                  >
                    添加目录
                  </Button>
                </div>
              </CardContent>
            </Card>

            {connectors.length === 0 ? (
              <EmptyState
                icon={<Link2 size={20} />}
                title="还没有连接器"
                description="把包含 connector.json 的目录添加到上方本地扫描目录，安装后可在这里信任并启用。"
              />
            ) : (
              <div className="grid gap-2">
                {connectors.map((connector) => {
                  const state = STATE_META[connector.state] ?? STATE_META.disconnected;
                  const hasUpdate = updateIds.has(connector.id);
                  const runtimeCommand = connector.runtime
                    ? [connector.runtime.command, ...connector.runtime.args].join(" ")
                    : "";
                  const script = connector.bridge?.script ?? "windows-notify-bridge.ps1";
                  const bridge =
                    connector.token && connector.kind === "windows-notify"
                      ? bridgeCommand(connector.id, script, connector.token)
                      : "";
                  return (
                    <Card key={connector.id} className="space-y-3 p-4">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                              {connector.title}
                            </span>
                            <Badge tone={state.tone}>{state.label}</Badge>
                            <Badge tone="outline">{connector.kind}</Badge>
                            <Badge tone="neutral">v{connector.version}</Badge>
                            <Badge tone={connector.origin === "managed" ? "info" : "outline"}>
                              {connector.origin === "managed" ? "已安装" : "本地"}
                            </Badge>
                            <Badge tone={connector.trusted ? "success" : "warning"}>
                              {connector.trusted ? "已信任" : "未信任"}
                            </Badge>
                            {hasUpdate ? <Badge tone="warning">有更新</Badge> : null}
                          </div>
                          <p className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">
                            {connector.description}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-3)]">
                            <span>来源：{connector.source.kind}</span>
                            <span
                              className="max-w-full truncate sm:max-w-[360px]"
                              title={connector.source.url}
                            >
                              {connector.source.url}
                            </span>
                            <span>{connector.botCount} 个 Bot 可用</span>
                            {connector.lastSeenAt ? (
                              <span>最后上线：{formatTime(connector.lastSeenAt)}</span>
                            ) : null}
                            {connector.machine ? <span>机器：{connector.machine}</span> : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center justify-between gap-2 sm:flex-col sm:items-end">
                          <span className="text-[11px] text-[var(--text-3)]">
                            {connector.enabled ? "已启用" : "未启用"}
                          </span>
                          <Switch
                            checked={connector.enabled}
                            disabled={busyKey !== null || !connector.trusted}
                            aria-label={`${connector.enabled ? "停用" : "启用"}连接器 ${connector.title}`}
                            onCheckedChange={(checked) =>
                              void run(
                                `enable:${connector.id}`,
                                () => api.connectorSetEnabled(connector.id, checked),
                                checked
                                  ? `已启用 ${connector.title}`
                                  : `已停用 ${connector.title}`,
                              )
                            }
                          />
                        </div>
                      </div>

                      {connector.lastError ? (
                        <div className="rounded-lg bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-2.5 py-2 text-[12px] text-[var(--warning)]">
                          {connector.lastError}
                        </div>
                      ) : null}
                      {!connector.trusted ? (
                        <div className="text-[11.5px] text-[var(--text-3)]">
                          需先信任此连接器后才能启用。
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3">
                        {connector.trusted ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busyKey !== null}
                            onClick={() =>
                              void run(
                                `trust:${connector.id}`,
                                () => api.connectorSetTrusted(connector.id, false),
                                `已取消信任 ${connector.title}`,
                              )
                            }
                          >
                            取消信任
                          </Button>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            icon={<Check size={12} />}
                            disabled={busyKey !== null}
                            onClick={() =>
                              void run(
                                `trust:${connector.id}`,
                                () => api.connectorSetTrusted(connector.id, true),
                                `已信任 ${connector.title}`,
                              )
                            }
                          >
                            信任此连接器
                          </Button>
                        )}
                        {connector.origin === "managed" && hasUpdate ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busyKey !== null}
                            onClick={() =>
                              void run(
                                `update:${connector.id}`,
                                () => api.connectorUpdate(connector.id),
                                `已更新 ${connector.title}`,
                              )
                            }
                          >
                            更新
                          </Button>
                        ) : null}
                        {runtimeCommand ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            icon={<Copy size={12} />}
                            onClick={() => void copyToClipboard(runtimeCommand, "已复制执行命令")}
                          >
                            复制命令
                          </Button>
                        ) : null}
                      </div>

                      <div className="grid gap-2 sm:grid-cols-2">
                        <div>
                          <div className="text-[11px] font-medium text-[var(--text-3)]">
                            工具（{connector.tools.length}）
                          </div>
                          <div className="mt-1 space-y-1">
                            {connector.tools.length === 0 ? (
                              <div className="rounded-lg bg-[var(--surface-2)] px-2 py-1.5 text-[11.5px] text-[var(--text-3)]">
                                未声明工具
                              </div>
                            ) : (
                              connector.tools.map((tool) => (
                                <div
                                  key={tool.name}
                                  className="rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5"
                                >
                                  <div className="flex items-center gap-2">
                                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--text-1)]">
                                      {tool.name}
                                    </span>
                                    <Badge
                                      tone={tool.risk === "destructive" ? "danger" : "neutral"}
                                    >
                                      {tool.risk}
                                    </Badge>
                                  </div>
                                  <div
                                    className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-[var(--text-3)]"
                                    title={tool.description}
                                  >
                                    {tool.description}
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                        {connector.runtime ? (
                          <div>
                            <div className="text-[11px] font-medium text-[var(--text-3)]">执行命令</div>
                            <div className="mt-1 break-all rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-2)]">
                              {runtimeCommand}
                            </div>
                          </div>
                        ) : null}
                      </div>

                      {connector.token ? (
                        <div className="space-y-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-[12px] font-medium text-[var(--text-1)]">
                              连接器 Token
                            </div>
                            <Button
                              variant="ghost"
                              size="xs"
                              icon={<Copy size={11} />}
                              onClick={() => void copyToClipboard(connector.token!, "已复制 Token")}
                            >
                              复制
                            </Button>
                          </div>
                          <div className="break-all font-mono text-[11.5px] text-[var(--text-2)]">
                            {connector.token}
                          </div>
                          {bridge ? (
                            <div className="border-t border-[var(--hairline)] pt-2">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="text-[11.5px] font-medium text-[var(--text-2)]">
                                  Windows 通知助手命令
                                </div>
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  icon={<Copy size={11} />}
                                  onClick={() =>
                                    void copyToClipboard(bridge, "已复制通知助手命令")
                                  }
                                >
                                  复制命令
                                </Button>
                              </div>
                              <div className="mt-1 break-all font-mono text-[11px] leading-4 text-[var(--text-2)]">
                                {bridge}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </Card>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={rotateOpen}
        onOpenChange={setRotateOpen}
        title="重新生成连接器 Token"
        description="旧的 Token 将立即失效，使用旧 Token 的通知助手需要更新命令后才能重新连接。"
        confirmLabel="重新生成"
        destructive
        busy={busyKey === "rotate-token"}
        onConfirm={() => {
          void run("rotate-token", () => api.connectorRotateToken(), "已重新生成连接器 Token").then(
            (ok) => {
              if (ok) setRotateOpen(false);
            },
          );
        }}
      />
    </PageLayout>
  );
}
