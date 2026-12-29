import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Folder, Plus, RefreshCw, X } from "lucide-react";
import type { BotSettingsView, SkillSummaryView } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Switch,
} from "../../../ui/kit/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { api } from "../../../core/index.ts";
import { errorMessage } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery } from "../hooks/useBotData.ts";
import { workspaceEnvOptions, workspacePathPlaceholder } from "../helpers/workspace.ts";

type SkillEnv = "windows" | "wsl" | "remote";

function availableFor(settings: BotSettingsView, env: SkillEnv): SkillSummaryView[] {
  if (env === "wsl") return settings.availableSkillsWsl ?? [];
  if (env === "remote") return settings.availableSkillsRemote ?? [];
  return settings.availableSkills ?? [];
}

function enabledFor(settings: BotSettingsView, env: SkillEnv): string[] {
  const explicit =
    env === "wsl"
      ? settings.enabledSkillsWsl
      : env === "remote"
        ? settings.enabledSkillsRemote
        : settings.enabledSkills;
  return (explicit as string[] | undefined) ?? availableFor(settings, env).map((skill) => skill.name);
}

function dirsFor(settings: BotSettingsView, env: SkillEnv): string[] {
  if (env === "wsl") return settings.skillDirsWsl ?? [];
  if (env === "remote") return settings.skillDirsRemote ?? [];
  return settings.skillDirs ?? [];
}

function originLabel(origin: SkillSummaryView["origin"]): string {
  if (origin === "managed") return "已安装";
  if (origin === "local") return "本地";
  return "内置";
}

export function SkillsSection({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const settingsQuery = useBotSettingsQuery(botId);
  const { patch, isPending } = useBotSettingsPatch(botId);
  const [env, setEnv] = useState<SkillEnv>("windows");
  const [dirDraft, setDirDraft] = useState("");
  const settings = settingsQuery.data;

  const refreshMutation = useMutation({
    mutationFn: (targetEnv: SkillEnv) => api.refreshBotSkills(botId, targetEnv),
    onSuccess: (updated) => {
      queryClient.setQueryData(["bot-settings", botId], updated);
      toast.success("技能已重新扫描");
    },
    onError: (error) => toast.error(`刷新技能失败：${errorMessage(error)}`),
  });

  const options = settings
    ? workspaceEnvOptions(settings.hostPlatform, settings.skillsWslSupported, settings.remoteSupported)
    : [];

  useEffect(() => {
    if (options.length > 0 && !options.some((option) => option.env === env)) {
      setEnv(options[0]!.env);
    }
  }, [options, env]);

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载技能配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载技能配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的技能配置。" />;

  const busy = isPending || refreshMutation.isPending;
  const available = availableFor(settings, env);
  const enabled = enabledFor(settings, env);
  const enabledSet = new Set(enabled);
  const dirs = dirsFor(settings, env);
  const envLabel = options.find((option) => option.env === env)?.label ?? env;

  const patchEnvField = (
    field: "enabledSkills" | "enabledSkillsWsl" | "enabledSkillsRemote" | "skillDirs" | "skillDirsWsl" | "skillDirsRemote",
    value: string[],
    message: string,
  ) => patch({ [field]: value }, message);

  const toggleSkill = (name: string, next: boolean) => {
    const updated = next ? Array.from(new Set([...enabled, name])) : enabled.filter((entry) => entry !== name);
    const field =
      env === "wsl" ? "enabledSkillsWsl" : env === "remote" ? "enabledSkillsRemote" : "enabledSkills";
    void patchEnvField(field, updated, "技能开关已更新");
  };

  const dirField = env === "wsl" ? "skillDirsWsl" : env === "remote" ? "skillDirsRemote" : "skillDirs";

  const addSkillDir = async () => {
    const dir = dirDraft.trim();
    if (!dir || dirs.includes(dir)) {
      setDirDraft("");
      return;
    }
    const updated = await patch({ [dirField]: [...dirs, dir] }, "技能目录已保存");
    if (!updated) return;
    setDirDraft("");
    refreshMutation.mutate(env);
  };

  const removeSkillDir = async (dir: string) => {
    const updated = await patch({ [dirField]: dirs.filter((entry) => entry !== dir) }, "技能目录已保存");
    if (updated) refreshMutation.mutate(env);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>启用技能</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              启用后「名称 + 触发条件」进入 system prompt，正文由 Bot 用 skill_load 按需读取。
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="text-[11.5px] text-[var(--text-3)]">
              已启用 {enabled.filter((name) => available.some((skill) => skill.name === name)).length}/{available.length}
            </span>
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw size={13} />}
              loading={refreshMutation.isPending}
              disabled={busy}
              onClick={() => refreshMutation.mutate(env)}
              title="重新扫描当前环境的 Skills 目录"
            >
              刷新
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {options.length > 1 ? (
            <div className="flex flex-wrap gap-1 rounded-xl bg-[var(--surface-2)] p-1">
              {options.map((option) => {
                const active = env === option.env;
                return (
                  <button
                    key={option.env}
                    type="button"
                    onClick={() => {
                      setEnv(option.env);
                      setDirDraft("");
                    }}
                    className={
                      "min-h-9 flex-1 rounded-lg px-2 text-[12px] transition sm:min-h-7 " +
                      (active
                        ? "bg-[var(--surface-1)] font-medium text-[var(--text-1)] shadow-[var(--shadow-1)]"
                        : "text-[var(--text-3)] hover:text-[var(--text-1)]")
                    }
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="text-[12px] text-[var(--text-3)]">当前宿主：{envLabel} 本机环境</div>
          )}

          <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-[var(--text-1)]">专属扫描目录</div>
                <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  只对当前 Bot 生效，与全局 Skills 扫描目录叠加；同名技能仍以全局为准。
                </p>
              </div>
              <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">{dirs.length} 个目录</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <div className="relative min-w-[180px] flex-1">
                <Folder
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                />
                <Input
                  aria-label="添加技能目录"
                  value={dirDraft}
                  onChange={(event) => setDirDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void addSkillDir();
                    }
                  }}
                  spellCheck={false}
                  placeholder={workspacePathPlaceholder(env, settings.hostPlatform, "skills")}
                  className="pl-8 font-mono text-[12px]"
                />
              </div>
              <Button
                size="sm"
                variant="secondary"
                icon={<Plus size={13} />}
                disabled={busy || !dirDraft.trim()}
                onClick={() => void addSkillDir()}
              >
                添加目录
              </Button>
            </div>
            {dirs.length > 0 ? (
              <div className="mt-3 space-y-1.5">
                {dirs.map((dir) => (
                  <div
                    key={dir}
                    className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1.5"
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text-2)]" title={dir}>
                      {dir}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除技能目录 ${dir}`}
                      disabled={busy}
                      onClick={() => void removeSkillDir(dir)}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--danger)] disabled:opacity-40"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          {available.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-6 text-center text-[12px] text-[var(--text-3)]">
              {env === "remote"
                ? "远端还没有检测到技能，请确认连接可用，或在上面添加本 Bot 专属的远端目录。"
                : env === "wsl"
                  ? "WSL 里还没有检测到技能，请在上面添加本 Bot 专属目录，或到 Skills 页添加 WSL 扫描目录。"
                  : "技能库为空，请在上面添加本 Bot 专属目录，或到 Skills 页安装技能 / 添加本地目录。"}
            </p>
          ) : (
            <div className="space-y-1 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-1.5">
              {available.map((skill) => {
                const on = enabledSet.has(skill.name);
                return (
                  <div key={skill.name} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-[var(--surface-1)]">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-medium text-[var(--text-1)]" title={skill.name}>
                          {skill.name}
                        </span>
                        <Badge tone="outline">{originLabel(skill.origin)}</Badge>
                      </div>
                      <div className="truncate text-[11.5px] text-[var(--text-3)]">
                        {skill.description || skill.whenToUse || "—"}
                      </div>
                    </div>
                    <Switch
                      checked={on}
                      disabled={busy}
                      aria-label={`${on ? "停用" : "启用"}技能 ${skill.name}`}
                      onCheckedChange={(checked) => toggleSkill(skill.name, checked)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
