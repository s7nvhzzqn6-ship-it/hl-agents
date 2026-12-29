import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, RefreshCw } from "lucide-react";
import type {
  BotSettingsView,
  CodeAgentCapabilitySettings,
  CodeAgentProvider,
  CodeAgentProviderView,
  CodeAgentProvidersView,
} from "@hl/contracts";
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
  Switch,
} from "../../../ui/kit/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { api } from "../../../core/index.ts";
import { errorMessage } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery } from "../hooks/useBotData.ts";
import { workspaceEnvShortLabel } from "../helpers/workspace.ts";

type EnvKey = "windows" | "wsl" | "remote";
type CapField = "tools" | "mcpServers" | "skills";

function providersFor(data: CodeAgentProvidersView | undefined, env: EnvKey): CodeAgentProviderView[] {
  if (!data) return [];
  if (env === "wsl") return data.wsl;
  if (env === "remote") return data.remote;
  return data.windows;
}

function capabilitiesFor(
  settings: BotSettingsView,
  env: EnvKey,
): Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>> {
  if (env === "wsl") return settings.codeAgentCapabilitiesWsl ?? {};
  if (env === "remote") return settings.codeAgentCapabilitiesRemote ?? {};
  return settings.codeAgentCapabilities ?? {};
}

function capabilitiesPatch(env: EnvKey, next: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>) {
  if (env === "wsl") return { codeAgentCapabilitiesWsl: next };
  if (env === "remote") return { codeAgentCapabilitiesRemote: next };
  return { codeAgentCapabilities: next };
}

function statusLabel(status: CodeAgentProviderView["status"]): string {
  if (status === "ready") return "就绪";
  if (status === "needs-auth") return "需登录";
  if (status === "not-installed") return "未安装";
  return "异常";
}

function statusTone(status: CodeAgentProviderView["status"]): "success" | "warning" | "danger" | "neutral" {
  if (status === "ready") return "success";
  if (status === "needs-auth") return "warning";
  if (status === "not-installed") return "neutral";
  return "danger";
}

export function CodeAgentSection({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const settingsQuery = useBotSettingsQuery(botId);
  const { patch, isPending } = useBotSettingsPatch(botId);
  const providersQuery = useQuery<CodeAgentProvidersView>({
    queryKey: ["code-agents"],
    queryFn: () => api.codeAgents(),
  });
  const settings = settingsQuery.data;
  const providers = providersQuery.data;

  const installMutation = useMutation({
    mutationFn: async ({ provider, env }: { provider: string; env: EnvKey }) => {
      const connectionId = env === "remote" ? settings?.workspaceConnectionId : undefined;
      const result = await api.installCodeAgent(provider, env, connectionId);
      if (!result.ok) throw new Error(result.message ?? "安装失败");
      return api.refreshCodeAgent(provider, env, connectionId);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["code-agents"] });
      toast.success("执行手已安装");
    },
    onError: (error) => toast.error(`安装失败：${errorMessage(error)}`),
  });

  const updateMutation = useMutation({
    mutationFn: ({ provider, env }: { provider: string; env: EnvKey }) => {
      const connectionId = env === "remote" ? settings?.workspaceConnectionId : undefined;
      return api.updateCodeAgent(provider, env, connectionId);
    },
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["code-agents"] });
      toast.success(`${result.view.label}：${result.message}`);
    },
    onError: (error) => toast.error(`更新失败：${errorMessage(error)}`),
  });

  const reloadMutation = useMutation({
    mutationFn: async () => {
      const base = await api.codeAgents();
      const envs: EnvKey[] = ["windows"];
      if (base.wslSupported) envs.push("wsl");
      if (base.remoteSupported) envs.push("remote");
      await Promise.all(
        envs.flatMap((env) =>
          base[env].map((item) =>
            api.refreshCodeAgent(
              item.provider,
              env,
              env === "remote" ? settings?.workspaceConnectionId : undefined,
            ),
          ),
        ),
      );
      return api.codeAgents();
    },
    onSuccess: (data) => {
      queryClient.setQueryData(["code-agents"], data);
      toast.success("已重新检测执行手");
    },
    onError: (error) => toast.error(`重新检测失败：${errorMessage(error)}`),
  });

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载执行手配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载执行手配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的执行手配置。" />;

  const activeEnv: EnvKey = settings.workspaceEnv ?? "windows";
  const platform = providers?.hostPlatform ?? settings.hostPlatform;
  const activeProviders = providersFor(providers, activeEnv);
  const agent = settings.codeAgent;

  const selectProvider = (provider: CodeAgentProvider | null) => {
    if (provider === null) {
      void patch({ codeAgent: null }, "已切换为不使用执行手");
      return;
    }
    const current = settings.codeAgent;
    const providerView = activeProviders.find((item) => item.provider === provider);
    void patch(
      {
        codeAgent: {
          provider,
          permission:
            current?.permission === "read-only" && providerView?.supportsReadOnly
              ? "read-only"
              : "workspace-write",
          ...(current?.provider === provider && current.model ? { model: current.model } : {}),
          ...(current?.codeOnly ? { codeOnly: true } : {}),
        },
      },
      "执行手已切换",
    );
  };

  const setCodeAgentField = (field: CapField, value: string[] | undefined, env: EnvKey) => {
    if (!agent) return;
    const all = capabilitiesFor(settings, env);
    const entry: CodeAgentCapabilitySettings = { ...(all[agent.provider] ?? {}) };
    if (value === undefined) delete entry[field];
    else entry[field] = value;
    const next = { ...all };
    if (entry.tools === undefined && entry.mcpServers === undefined && entry.skills === undefined) {
      delete next[agent.provider];
    } else {
      next[agent.provider] = entry;
    }
    void patch(capabilitiesPatch(env, next), "执行手能力配置已更新");
  };

  const toggleCodeAgentField = (
    field: CapField,
    name: string,
    enabled: boolean,
    all: string[],
    env: EnvKey,
  ) => {
    if (!agent) return;
    const existing = capabilitiesFor(settings, env)[agent.provider]?.[field] ?? all;
    const next = enabled ? Array.from(new Set([...existing, name])) : existing.filter((entry) => entry !== name);
    setCodeAgentField(field, next, env);
  };

  const skillOptions = activeEnv === "wsl"
    ? settings.availableSkillsWsl
    : activeEnv === "remote"
      ? settings.availableSkillsRemote
      : settings.availableSkills;
  const activeProviderMeta = agent
    ? activeProviders.find((item) => item.provider === agent.provider)
    : undefined;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>执行手</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              选择编码任务交给谁；当前 Bot 使用 {workspaceEnvShortLabel(activeEnv, platform)} 环境。
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw size={13} />}
            loading={reloadMutation.isPending}
            onClick={() => reloadMutation.mutate()}
          >
            重新检测
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {providersQuery.isLoading && !providers ? (
            <LoadingState label="正在检测执行手…" />
          ) : providersQuery.isError && !providers ? (
            <ErrorState
              title="检测执行手失败"
              message={errorMessage(providersQuery.error)}
              onRetry={() => void providersQuery.refetch()}
              className="mx-0 max-w-none"
            />
          ) : !providers || providers.windows.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-5 text-center text-[12px] text-[var(--text-3)]">
              当前没有可用的编码执行手。
            </p>
          ) : (
            <div className="space-y-1.5">
              <button
                type="button"
                disabled={isPending}
                onClick={() => selectProvider(null)}
                className={
                  "flex w-full items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-[12.5px] transition disabled:opacity-50 " +
                  (!agent
                    ? "border-[var(--accent)] bg-[var(--surface-1)] ring-1 ring-[var(--accent)]"
                    : "border-[var(--hairline)] bg-[var(--surface-2)] hover:bg-[var(--surface-1)]")
                }
              >
                <span
                  className={
                    "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border " +
                    (!agent ? "border-[var(--accent)]" : "border-[var(--hairline-strong)]")
                  }
                >
                  {!agent ? <span className="h-2 w-2 rounded-full bg-[var(--accent)]" /> : null}
                </span>
                <span className="font-medium text-[var(--text-1)]">不使用（自己干）</span>
              </button>

              {providers.windows.map((windowsView) => {
                const wslView = providers.wsl.find((item) => item.provider === windowsView.provider);
                const remoteView = providers.remote.find((item) => item.provider === windowsView.provider);
                const current =
                  activeProviders.find((item) => item.provider === windowsView.provider) ?? windowsView;
                const envs: Array<{ env: EnvKey; view: CodeAgentProviderView }> = [
                  { env: "windows", view: windowsView },
                  ...(wslView ? [{ env: "wsl" as const, view: wslView }] : []),
                  ...(remoteView ? [{ env: "remote" as const, view: remoteView }] : []),
                ];
                const active = agent?.provider === windowsView.provider;
                const selectable = current.status === "ready";
                return (
                  <div
                    key={windowsView.provider}
                    className={
                      "rounded-xl border px-3 py-2.5 transition " +
                      (active
                        ? "border-[var(--accent)] bg-[var(--surface-1)] ring-1 ring-[var(--accent)]"
                        : "border-[var(--hairline)] bg-[var(--surface-2)]")
                    }
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isPending || !selectable}
                        onClick={() => selectProvider(windowsView.provider)}
                        title={selectable ? undefined : "先安装并完成登录后才能选用"}
                        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span
                          className={
                            "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border " +
                            (active ? "border-[var(--accent)]" : "border-[var(--hairline-strong)]")
                          }
                        >
                          {active ? <span className="h-2 w-2 rounded-full bg-[var(--accent)]" /> : null}
                        </span>
                        <span className="truncate text-[12.5px] font-medium text-[var(--text-1)]">
                          {windowsView.label}
                        </span>
                        {envs.map(({ env, view: envView }) => (
                          <Badge
                            key={env}
                            tone={statusTone(envView.status)}
                            title={envView.binaryPath ?? envView.hint ?? undefined}
                          >
                            {workspaceEnvShortLabel(env, platform)} {statusLabel(envView.status)}
                            {envView.version ? ` ${envView.version}` : ""}
                          </Badge>
                        ))}
                      </button>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {envs.map(({ env, view: envView }) =>
                          envView.status === "not-installed" ? (
                            <Button
                              key={env}
                              size="xs"
                              variant="secondary"
                              loading={
                                installMutation.isPending &&
                                installMutation.variables?.provider === windowsView.provider &&
                                installMutation.variables?.env === env
                              }
                              disabled={installMutation.isPending || updateMutation.isPending}
                              onClick={() => installMutation.mutate({ provider: windowsView.provider, env })}
                            >
                              安装 {workspaceEnvShortLabel(env, platform)}
                            </Button>
                          ) : (
                            <Button
                              key={env}
                              size="xs"
                              variant="secondary"
                              loading={
                                updateMutation.isPending &&
                                updateMutation.variables?.provider === windowsView.provider &&
                                updateMutation.variables?.env === env
                              }
                              disabled={updateMutation.isPending || installMutation.isPending}
                              onClick={() => updateMutation.mutate({ provider: windowsView.provider, env })}
                            >
                              更新 {workspaceEnvShortLabel(env, platform)}
                            </Button>
                          ),
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              {activeProviders.every((provider) => provider.status !== "ready") ? (
                <p className="px-1 text-[11.5px] text-[var(--text-3)]">
                  当前环境（{workspaceEnvShortLabel(activeEnv, platform)}）还没有就绪的执行手：先安装并完成登录。
                </p>
              ) : null}
            </div>
          )}
        </CardContent>
      </Card>

      {agent ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>权限与委托</CardTitle>
              <span className="text-[11.5px] text-[var(--text-3)]">
                {agent.permission === "read-only" ? "只读" : "可写"}
              </span>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <div className="text-[12px] font-medium text-[var(--text-2)]">权限</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {(["workspace-write", "read-only"] as const).map((mode) => {
                    const supported =
                      mode === "workspace-write" || (activeProviderMeta?.supportsReadOnly ?? false);
                    const active = (agent.permission ?? "workspace-write") === mode;
                    return (
                      <Button
                        key={mode}
                        size="sm"
                        variant={active ? "primary" : "secondary"}
                        disabled={!supported || isPending}
                        onClick={() => {
                          if (!active) void patch({ codeAgent: { ...agent, permission: mode } }, "执行手权限已更新");
                        }}
                      >
                        {mode === "read-only" ? "只读" : "可写"}
                      </Button>
                    );
                  })}
                </div>
                {!activeProviderMeta?.supportsReadOnly ? (
                  <p className="mt-1.5 text-[11.5px] text-[var(--text-3)]">只读档需执行手自身支持。</p>
                ) : null}
              </div>
              <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-[var(--text-1)]">全权委托给执行手</div>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                    打开后 Skills、MCP、连接器不再注入，任务尽量派给执行手；read / write / edit / bash 仍保留。
                  </p>
                </div>
                <Switch
                  checked={agent.codeOnly === true}
                  disabled={isPending}
                  aria-label="全权委托给执行手"
                  onCheckedChange={(checked) =>
                    void patch({ codeAgent: { ...agent, codeOnly: checked } }, "执行手委托模式已更新")
                  }
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>能力范围</CardTitle>
              <span className="text-[11.5px] text-[var(--text-3)]">
                当前环境：{workspaceEnvShortLabel(activeEnv, platform)}
              </span>
            </CardHeader>
            <CardContent className="space-y-2.5">
              <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
                只约束执行手，不影响 Bot 自己的工具与技能。工具与 MCP 默认跟随执行手全局配置；Skills 默认全部关闭，逐项打开才会注入。
              </p>
              {(
                [
                  {
                    field: "tools" as const,
                    title: "工具",
                    hint: "只允许执行手使用勾选的工具",
                    supported: (activeProviderMeta?.tools ?? []).length > 0,
                    reason: "该执行手没有工具白名单开关",
                    options: (activeProviderMeta?.tools ?? []).map((name) => ({ name, note: "" })),
                  },
                  {
                    field: "mcpServers" as const,
                    title: "MCP",
                    hint: "只把勾选的 MCP server 交给执行手，忽略它自己的 MCP 配置",
                    supported: activeProviderMeta?.supportsMcp ?? false,
                    reason: activeProviderMeta?.mcpUnsupportedReason ?? "该执行手不支持由宿主下发 MCP",
                    options: settings.availableMcpServers.map((server) => ({
                      name: server.name,
                      note: server.state === "connected" ? `${server.toolCount} 个工具` : "未连接",
                    })),
                  },
                  {
                    field: "skills" as const,
                    title: "Skills",
                    hint: "默认全部关闭；打开开关才会把该技能交给执行手",
                    supported: activeProviderMeta?.supportsSkills ?? false,
                    reason: activeProviderMeta?.skillsUnsupportedReason ?? "该执行手没有技能白名单开关",
                    options: skillOptions.map((skill) => ({
                      name: skill.name,
                      note: skill.description || skill.whenToUse,
                    })),
                  },
                ] as const
              ).map((group) => {
                const allNames = group.options.map((option) => option.name);
                const selected = agent
                  ? capabilitiesFor(settings, activeEnv)[agent.provider]?.[group.field]
                  : undefined;
                const strict = selected !== undefined;
                return (
                  <div
                    key={group.field}
                    className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-[var(--text-1)]">{group.title}</div>
                        <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                          {group.supported ? group.hint : group.reason}
                        </div>
                      </div>
                      {group.supported ? (
                        group.field === "skills" ? (
                          <Badge tone="neutral">默认关闭</Badge>
                        ) : (
                          <Switch
                            checked={strict}
                            disabled={isPending}
                            aria-label={`仅用所选${group.title}`}
                            onCheckedChange={(checked) =>
                              setCodeAgentField(group.field, checked ? allNames : undefined, activeEnv)
                            }
                          />
                        )
                      ) : (
                        <Badge tone="neutral">不支持</Badge>
                      )}
                    </div>

                    {group.supported && group.field === "skills" ? (
                      <div className="thin-scroll mt-2 max-h-72 space-y-0.5 overflow-y-auto border-t border-[var(--hairline)] pt-2">
                        {group.options.length === 0 ? (
                          <span className="text-[11.5px] text-[var(--text-3)]">当前环境没有可选项。</span>
                        ) : null}
                        {group.options.map((option) => {
                          const checked = (selected ?? []).includes(option.name);
                          return (
                            <div
                              key={option.name}
                              className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-1)]"
                            >
                              <span className="w-[110px] shrink-0 truncate text-[12px] text-[var(--text-1)] sm:w-[140px]" title={option.name}>
                                {option.name}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]" title={option.note}>
                                {option.note || "—"}
                              </span>
                              <Switch
                                checked={checked}
                                disabled={isPending}
                                aria-label={`${checked ? "移除" : "添加"}执行手技能 ${option.name}`}
                                onCheckedChange={(next) =>
                                  toggleCodeAgentField("skills", option.name, next, [], activeEnv)
                                }
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : null}

                    {group.supported && strict && group.field !== "skills" ? (
                      <div className="thin-scroll mt-2 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto border-t border-[var(--hairline)] pt-2">
                        {group.options.length === 0 ? (
                          <span className="text-[11.5px] text-[var(--text-3)]">
                            暂无可选项：打开后执行手将完全不使用{group.title}
                          </span>
                        ) : null}
                        {group.options.map((option) => {
                          const checked = (selected ?? []).includes(option.name);
                          return (
                            <button
                              key={option.name}
                              type="button"
                              disabled={isPending}
                              onClick={() =>
                                toggleCodeAgentField(group.field, option.name, !checked, allNames, activeEnv)
                              }
                              title={option.note}
                              className={
                                "flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-50 " +
                                (checked
                                  ? "bg-[var(--accent)] text-[var(--accent-text)]"
                                  : "bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-3)]")
                              }
                            >
                              {checked ? <Check size={10} /> : null}
                              {option.name}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}
