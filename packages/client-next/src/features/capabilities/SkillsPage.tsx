import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Search, Sparkles } from "lucide-react";
import type { BotSettingsView, SkillLibrariesView, SkillOrigin } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Spinner,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { ActiveBotBanner, errorMessage, formatTime, useActiveBot } from "./shared.tsx";

type EnvKey = "windows" | "wsl" | "remote";

const ENV_LABEL: Record<EnvKey, string> = {
  windows: "Windows",
  wsl: "WSL",
  remote: "远端",
};

const ORIGIN_META: Record<SkillOrigin, { label: string; tone: "success" | "info" | "brand" }> = {
  managed: { label: "已安装", tone: "success" },
  local: { label: "本地", tone: "info" },
  builtin: { label: "内置", tone: "brand" },
};

function emptyLibrary() {
  return { skills: [], localDirs: [], warnings: [], scannedAt: "" };
}

function viewFromBotSettings(settings: BotSettingsView): SkillLibrariesView {
  return {
    windows: {
      skills: settings.availableSkills ?? [],
      localDirs: settings.skillDirs ?? [],
      warnings: [],
      scannedAt: "",
    },
    wsl: {
      skills: settings.skillsWslSupported ? (settings.availableSkillsWsl ?? []) : [],
      localDirs: settings.skillDirsWsl ?? [],
      warnings: [],
      scannedAt: "",
    },
    remote: {
      skills: settings.remoteSupported ? (settings.availableSkillsRemote ?? []) : [],
      localDirs: settings.skillDirsRemote ?? [],
      warnings: [],
      scannedAt: "",
    },
    hostPlatform: settings.hostPlatform,
    wslSupported: settings.skillsWslSupported,
    remoteSupported: settings.remoteSupported,
  };
}

function enabledNames(settings: BotSettingsView | undefined, env: EnvKey): string[] {
  if (!settings) return [];
  if (env === "wsl") return settings.enabledSkillsWsl ?? [];
  if (env === "remote") return settings.enabledSkillsRemote ?? [];
  return settings.enabledSkills ?? [];
}

function versionLabel(version?: { commit?: string; contentHash?: string }): string {
  if (!version) return "—";
  if (version.commit) return `commit ${version.commit.slice(0, 7)}`;
  if (version.contentHash) return version.contentHash.replace(/^sha256:/, "").slice(0, 10);
  return "—";
}

export function SkillsPage() {
  const queryClient = useQueryClient();
  const { bots, bot, botId, setBotId } = useActiveBot();
  const [env, setEnv] = useState<EnvKey>("windows");
  const [search, setSearch] = useState("");
  const [detailTarget, setDetailTarget] = useState<{ name: string; env: EnvKey } | null>(null);

  const skillsKey = useMemo(() => ["capabilities", "skills-view", botId ?? "none"] as const, [botId]);

  const skillsQuery = useQuery({
    queryKey: skillsKey,
    queryFn: async (): Promise<{ view: SkillLibrariesView; fallback: boolean }> => {
      try {
        return { view: await api.skills(), fallback: false };
      } catch (error) {
        if (!botId) throw error;
        try {
          const settings = await api.botSettings(botId);
          return { view: viewFromBotSettings(settings), fallback: true };
        } catch {
          throw error;
        }
      }
    },
  });

  const settingsQuery = useQuery({
    queryKey: ["bot-settings", botId],
    queryFn: () => api.botSettings(botId!),
    enabled: Boolean(botId),
  });

  const libraries = skillsQuery.data?.view;
  const settings = settingsQuery.data;

  const envs = useMemo<EnvKey[]>(() => {
    if (!libraries) return ["windows"];
    const list: EnvKey[] = ["windows"];
    if (libraries.wslSupported) list.push("wsl");
    if (libraries.remoteSupported) list.push("remote");
    return list;
  }, [libraries]);

  useEffect(() => {
    if (!envs.includes(env)) setEnv("windows");
  }, [envs, env]);

  const toggleSkill = useMutation({
    mutationFn: async (input: { name: string; enabled: boolean; env: EnvKey }) => {
      if (!botId) throw new Error("未找到当前 Bot");
      const latest =
        queryClient.getQueryData<BotSettingsView>(["bot-settings", botId]) ?? settings;
      if (!latest) throw new Error("当前 Bot 设置尚未加载");
      const current = enabledNames(latest, input.env);
      const next = input.enabled
        ? Array.from(new Set([...current, input.name]))
        : current.filter((name) => name !== input.name);
      const patch =
        input.env === "wsl"
          ? { enabledSkillsWsl: next }
          : input.env === "remote"
            ? { enabledSkillsRemote: next }
            : { enabledSkills: next };
      return api.updateBotSettings(botId, patch);
    },
    onSuccess: (data, variables) => {
      if (botId) queryClient.setQueryData(["bot-settings", botId], data);
      void queryClient.invalidateQueries({ queryKey: ["capabilities", "skills-view"] });
      toast.success(variables.enabled ? `已为 ${bot?.name ?? "当前 Bot"} 启用 ${variables.name}` : `已停用 ${variables.name}`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const refreshMutation = useMutation({
    mutationFn: async () => {
      const libs = await api.skillRefresh();
      let botSettings: BotSettingsView | undefined;
      if (botId) {
        try {
          botSettings = await api.refreshBotSkills(botId, env);
        } catch {
          // 技能库刷新成功即可；Bot 侧刷新失败不阻断。
        }
      }
      return { libs, botSettings };
    },
    onSuccess: ({ libs, botSettings }) => {
      queryClient.setQueryData(skillsKey, { view: libs, fallback: false });
      if (botId && botSettings) queryClient.setQueryData(["bot-settings", botId], botSettings);
      void queryClient.invalidateQueries({ queryKey: ["capabilities", "skills"] });
      toast.success("已重新扫描技能目录");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const detailQuery = useQuery({
    queryKey: ["capabilities", "skill", detailTarget?.name, detailTarget?.env],
    queryFn: () => api.skill(detailTarget!.name, detailTarget!.env),
    enabled: Boolean(detailTarget),
  });

  const activeLibrary = libraries?.[env] ?? emptyLibrary();
  const enabledList = enabledNames(settings, env);
  const term = search.trim().toLowerCase();
  const visibleSkills = activeLibrary.skills.filter((skill) => {
    if (!term) return true;
    return [skill.name, skill.description, skill.whenToUse, skill.triggers.join(" ")]
      .join(" ")
      .toLowerCase()
      .includes(term);
  });

  const totalSkills = libraries
    ? envs.reduce((sum, key) => sum + (libraries[key]?.skills.length ?? 0), 0)
    : 0;

  const headerSubtitle = libraries
    ? `${ENV_LABEL[env]} · ${visibleSkills.length}/${activeLibrary.skills.length} 个技能` +
      (settings ? ` · 当前 Bot 已启用 ${enabledList.length}` : "") +
      (libraries.wslSupported ? ` · WSL ${libraries.wsl.skills.length}` : "") +
      (libraries.remoteSupported ? ` · 远端 ${libraries.remote.skills.length}` : "")
    : "管理全局技能库与当前 Bot 的技能开关。";

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Sparkles size={16} />}
          title="Skills"
          badges={libraries ? <Badge tone="neutral">{totalSkills} 个</Badge> : null}
          subtitle={headerSubtitle}
          actions={
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} />}
              loading={refreshMutation.isPending}
              onClick={() => refreshMutation.mutate()}
              aria-label="刷新扫描"
              title="刷新扫描"
            >
              <span className="hidden sm:inline">刷新扫描</span>
            </Button>
          }
        />
      }
    >
      <div data-testid="skills-page" className="space-y-4">
        <ActiveBotBanner
          bot={bot}
          bots={bots}
          onSelect={setBotId}
          hint="技能库为全局安装；开关按当前 Bot 与运行环境生效。"
        />

        {skillsQuery.data?.fallback ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
            <Badge tone="warning">回退数据</Badge>
            <span>技能库接口暂不可用，当前展示 Bot 设置中的技能列表。</span>
          </div>
        ) : null}

        {skillsQuery.isLoading ? (
          <LoadingState label="正在加载技能库…" />
        ) : skillsQuery.isError && !libraries ? (
          <ErrorState
            title="无法加载技能库"
            message={errorMessage(skillsQuery.error)}
            onRetry={() => void skillsQuery.refetch()}
          />
        ) : libraries ? (
          <>
            {settingsQuery.isError && botId ? (
              <div className="rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
                无法读取当前 Bot 的技能开关：{errorMessage(settingsQuery.error)}
              </div>
            ) : null}
            {!botId && !skillsQuery.isLoading ? (
              <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2 text-[12px] text-[var(--text-3)]">
                未找到可用的 Bot，当前仅展示全局技能库。
              </div>
            ) : null}

            <Tabs value={env} onValueChange={(value) => setEnv(value as EnvKey)}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap">
                  {envs.map((key) => (
                    <TabsTrigger key={key} value={key} className="shrink-0 whitespace-nowrap">
                      {ENV_LABEL[key]} · {libraries[key]?.skills.length ?? 0}
                    </TabsTrigger>
                  ))}
                </TabsList>
                <div className="relative min-w-[200px] flex-1 max-w-full sm:max-w-xs">
                  <Search
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                  />
                  <Input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="搜索名称、触发条件或描述"
                    aria-label="搜索技能"
                    className="h-9 pl-8 text-[12px]"
                    spellCheck={false}
                  />
                </div>
              </div>

              {envs.map((key) => {
                const library = libraries[key] ?? emptyLibrary();
                const skills = library.skills.filter((skill) => {
                  if (!term) return true;
                  return [skill.name, skill.description, skill.whenToUse, skill.triggers.join(" ")]
                    .join(" ")
                    .toLowerCase()
                    .includes(term);
                });
                return (
                  <TabsContent key={key} value={key} className="mt-3 space-y-3">
                    {library.warnings.length > 0 ? (
                      <div className="space-y-1 rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--warning)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--warning)]">
                        {library.warnings.slice(0, 3).map((warning) => (
                          <div key={warning} className="truncate" title={warning}>
                            {warning}
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {skills.length === 0 ? (
                      <EmptyState
                        title={term ? "没有匹配的技能" : "这个环境还没有技能"}
                        description={
                          term
                            ? "尝试更换关键词，或清空搜索查看全部技能。"
                            : "在技能库中安装技能，或把技能目录加入扫描目录。"
                        }
                        action={
                          term ? (
                            <Button variant="secondary" size="sm" onClick={() => setSearch("")}>
                              清空搜索
                            </Button>
                          ) : undefined
                        }
                      />
                    ) : (
                      <div className="grid gap-2 sm:grid-cols-2">
                        {skills.map((skill) => {
                          const meta = ORIGIN_META[skill.origin] ?? ORIGIN_META.local;
                          const enabled = enabledList.includes(skill.name);
                          const switchDisabled =
                            !settings || toggleSkill.isPending || skillsQuery.isFetching;
                          return (
                            <Card key={skill.name} className="p-3">
                              <div className="flex items-start gap-2">
                                <button
                                  type="button"
                                  onClick={() => setDetailTarget({ name: skill.name, env: key })}
                                  className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                                >
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="min-w-0 max-w-full truncate text-[13px] font-medium text-[var(--text-1)]">
                                      {skill.name}
                                    </span>
                                    <Badge tone={meta.tone}>{meta.label}</Badge>
                                    {skill.updateAvailable ? <Badge tone="warning">有更新</Badge> : null}
                                    {skill.userEdited ? <Badge tone="warning">本地已修改</Badge> : null}
                                  </div>
                                  <p className="mt-1 line-clamp-2 text-[12px] leading-4 text-[var(--text-2)]">
                                    {skill.description || "（无描述）"}
                                  </p>
                                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-3)]">
                                    {skill.whenToUse ? (
                                      <span className="truncate" title={skill.whenToUse}>
                                        {skill.whenToUse}
                                      </span>
                                    ) : null}
                                    <span>{skill.enabledBots} 个 Bot 启用</span>
                                    <span className="ml-auto shrink-0">{versionLabel(skill.version)}</span>
                                  </div>
                                </button>
                                {botId ? (
                                  <div className="flex shrink-0 flex-col items-end gap-1">
                                    <Switch
                                      checked={enabled}
                                      disabled={switchDisabled}
                                      aria-label={`${enabled ? "停用" : "启用"}技能 ${skill.name}`}
                                      onCheckedChange={(checked) =>
                                        toggleSkill.mutate({ name: skill.name, enabled: checked, env: key })
                                      }
                                    />
                                    <span className="text-[10.5px] text-[var(--text-3)]">
                                      {settings
                                        ? enabled
                                          ? "已启用"
                                          : "未启用"
                                        : settingsQuery.isLoading
                                          ? "加载中"
                                          : "—"}
                                    </span>
                                  </div>
                                ) : null}
                              </div>
                            </Card>
                          );
                        })}
                      </div>
                    )}

                    {library.localDirs.length > 0 ? (
                      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2">
                        <div className="text-[11.5px] font-medium text-[var(--text-2)]">本地扫描目录</div>
                        <div className="mt-1 space-y-1">
                          {library.localDirs.map((dir) => (
                            <div
                              key={dir}
                              className="truncate font-mono text-[11.5px] text-[var(--text-3)]"
                              title={dir}
                            >
                              {dir}
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    {library.scannedAt ? (
                      <div className="text-[11px] text-[var(--text-3)]">
                        最后扫描：{formatTime(library.scannedAt)}
                      </div>
                    ) : null}
                  </TabsContent>
                );
              })}
            </Tabs>
          </>
        ) : null}
      </div>

      <Modal
        open={Boolean(detailTarget)}
        onOpenChange={(open) => {
          if (!open) setDetailTarget(null);
        }}
        title={detailTarget?.name ?? "技能详情"}
        description={detailTarget ? `${ENV_LABEL[detailTarget.env]} · 技能详情` : undefined}
        size="lg"
        footer={
          <Button variant="secondary" onClick={() => setDetailTarget(null)}>
            关闭
          </Button>
        }
      >
        {detailQuery.isLoading ? (
          <LoadingState label="正在读取技能正文…" />
        ) : detailQuery.isError ? (
          <ErrorState
            title="无法读取技能详情"
            message={errorMessage(detailQuery.error)}
            onRetry={() => void detailQuery.refetch()}
          />
        ) : detailQuery.data ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={(ORIGIN_META[detailQuery.data.origin] ?? ORIGIN_META.local).tone}>
                {(ORIGIN_META[detailQuery.data.origin] ?? ORIGIN_META.local).label}
              </Badge>
              {detailQuery.data.userEdited ? <Badge tone="warning">本地已修改</Badge> : null}
              {detailQuery.data.updateAvailable ? <Badge tone="warning">有更新</Badge> : null}
              <Badge tone="neutral">{versionLabel(detailQuery.data.version)}</Badge>
            </div>
            {detailQuery.data.description ? (
              <p className="text-[12.5px] leading-5 text-[var(--text-2)]">{detailQuery.data.description}</p>
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2">
                <div className="text-[11px] text-[var(--text-3)]">触发说明</div>
                <div className="mt-0.5 text-[12px] text-[var(--text-1)]">
                  {detailQuery.data.whenToUse || "—"}
                </div>
              </div>
              <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2">
                <div className="text-[11px] text-[var(--text-3)]">启用该技能的 Bot</div>
                <div className="mt-0.5 text-[12px] text-[var(--text-1)]">
                  {detailQuery.data.enabledBots} 个
                </div>
              </div>
            </div>
            {detailQuery.data.triggers.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11.5px] text-[var(--text-3)]">触发词</span>
                {detailQuery.data.triggers.map((trigger) => (
                  <Badge key={trigger} tone="outline">
                    {trigger}
                  </Badge>
                ))}
              </div>
            ) : null}
            {detailQuery.data.source ? (
              <div className="break-all text-[11.5px] text-[var(--text-3)]">
                来源：{detailQuery.data.source.kind} · {detailQuery.data.source.url}
              </div>
            ) : null}
            <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
              <div className="mb-2 text-[11.5px] font-medium text-[var(--text-2)]">正文</div>
              <pre className="thin-scroll max-h-[420px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-5 text-[var(--text-1)]">
                {detailQuery.data.body || detailQuery.data.content || "（正文为空）"}
              </pre>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-[var(--text-3)]">
            <Spinner size={14} />
            暂无详情
          </div>
        )}
      </Modal>
    </PageLayout>
  );
}
