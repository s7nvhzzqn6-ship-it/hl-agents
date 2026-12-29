import { useEffect } from "react";
import { Link } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Save } from "lucide-react";
import type { BotSettingsView, WorkspaceEnvironment } from "@hl/contracts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Textarea,
} from "../../../ui/kit/index.ts";
import { errorMessage, workspaceEnvLabel } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery, useRemoteConnectionsQuery } from "../hooks/useBotData.ts";
import { workspaceEnvHint, workspaceEnvOptions, workspacePathPlaceholder } from "../helpers/workspace.ts";
import { IdentityAvatarCard } from "./IdentityAvatarCard.tsx";
import { IdentityTeamCards } from "./IdentityTeamCards.tsx";

const identitySchema = z.object({
  name: z.string().trim().min(1, "请输入名称").max(40, "名称不超过 40 个字符"),
  purpose: z.string().trim().max(200, "职责说明不超过 200 个字符"),
  group: z.string().trim().max(40, "分组不超过 40 个字符"),
  workspace: z.string().trim().min(1, "请填写工作目录").max(1000, "工作目录过长"),
  workspaceEnv: z.enum(["windows", "wsl", "remote"]),
  workspaceConnectionId: z.string(),
});

type IdentityFormValues = z.infer<typeof identitySchema>;

function toFormValues(settings: BotSettingsView): IdentityFormValues {
  return {
    name: settings.name ?? "",
    purpose: settings.purpose ?? "",
    group: settings.group ?? "",
    workspace: settings.workspace ?? "",
    workspaceEnv: settings.workspaceEnv ?? "windows",
    workspaceConnectionId: settings.workspaceConnectionId ?? "",
  };
}

export function IdentitySection({ botId }: { botId: string }) {
  const settingsQuery = useBotSettingsQuery(botId);
  const connectionsQuery = useRemoteConnectionsQuery();
  const { patch, isPending } = useBotSettingsPatch(botId);
  const settings = settingsQuery.data;

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    watch,
    setError,
    formState: { errors, isDirty },
  } = useForm<IdentityFormValues>({
    resolver: zodResolver(identitySchema),
    defaultValues: settings ? toFormValues(settings) : undefined,
  });

  useEffect(() => {
    if (!settings) return;
    reset(toFormValues(settings));
    // 仅在身份/工作区字段变化时回填，避免头像/能力等其他设置更新覆盖未保存草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    settings?.name,
    settings?.purpose,
    settings?.group,
    settings?.workspace,
    settings?.workspaceEnv,
    settings?.workspaceConnectionId,
    reset,
  ]);

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载基础配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载基础配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的可编辑配置。" />;

  const workspaceEnv = watch("workspaceEnv");
  const connectionId = watch("workspaceConnectionId");
  const envOptions = workspaceEnvOptions(
    settings.hostPlatform,
    settings.skillsWslSupported,
    settings.remoteSupported,
  );
  const connections = connectionsQuery.data?.connections ?? [];

  const submit = handleSubmit(async (values) => {
    if (values.workspaceEnv === "remote" && !values.workspaceConnectionId) {
      setError("workspaceConnectionId", { message: "请选择远端连接" });
      return;
    }
    const updated = await patch(
      {
        name: values.name.trim(),
        purpose: values.purpose.trim(),
        group: values.group.trim(),
        workspace: values.workspace.trim(),
        workspaceEnv: values.workspaceEnv as WorkspaceEnvironment,
        ...(values.workspaceEnv === "remote"
          ? { workspaceConnectionId: values.workspaceConnectionId }
          : {}),
      },
      "基础信息已保存",
    );
    if (updated) reset(toFormValues(updated));
  });

  const switchEnv = (next: WorkspaceEnvironment) => {
    if (next === workspaceEnv) return;
    setValue("workspaceEnv", next, { shouldDirty: true });
    setValue("workspace", "", { shouldDirty: true });
    if (next === "remote") {
      const fallbackConnection = settings.workspaceConnectionId || connections[0]?.id || "";
      setValue("workspaceConnectionId", fallbackConnection, { shouldDirty: true });
    }
  };

  return (
    <div className="space-y-4">
      <IdentityAvatarCard botId={botId} settings={settings} patch={patch} saving={isPending} />

      <form onSubmit={submit} className="space-y-4">
        <Card>
          <CardHeader className="flex-wrap gap-y-1">
            <CardTitle className="min-w-0">身份与工作区</CardTitle>
            <span className="min-w-0 max-w-full break-all font-mono text-[11px] text-[var(--text-3)]">
              {botId}
            </span>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="bot-settings-name">名称</FieldLabel>
              <Input
                id="bot-settings-name"
                {...register("name")}
                maxLength={40}
                spellCheck={false}
                placeholder="Bot 名称"
                disabled={isPending}
                aria-invalid={Boolean(errors.name)}
              />
              {errors.name ? <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.name.message}</p> : null}
            </div>
            <div>
              <FieldLabel htmlFor="bot-settings-group">分组</FieldLabel>
              <Input
                id="bot-settings-group"
                {...register("group")}
                list="bot-settings-groups"
                maxLength={40}
                spellCheck={false}
                placeholder="输入分组或从已有分组选择"
                disabled={isPending}
                aria-invalid={Boolean(errors.group)}
              />
              <datalist id="bot-settings-groups">
                {settings.groups.map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
              {errors.group ? <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.group.message}</p> : null}
            </div>
            <div className="sm:col-span-2">
              <FieldLabel htmlFor="bot-settings-purpose">职责说明</FieldLabel>
              <Textarea
                id="bot-settings-purpose"
                {...register("purpose")}
                rows={2}
                maxLength={200}
                placeholder="一句说明这个助理负责什么，主助理选人时会参考"
                disabled={isPending}
                aria-invalid={Boolean(errors.purpose)}
              />
              {errors.purpose ? (
                <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.purpose.message}</p>
              ) : null}
            </div>

            <div className="sm:col-span-2">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-[var(--text-2)]">工作目录</span>
                <div className="flex flex-wrap gap-1">
                  {envOptions.map((option) => (
                    <button
                      key={option.env}
                      type="button"
                      onClick={() => switchEnv(option.env)}
                      disabled={isPending}
                      className={
                        "min-h-9 rounded-lg px-2.5 text-[11.5px] font-medium transition disabled:opacity-50 sm:min-h-7 " +
                        (workspaceEnv === option.env
                          ? "bg-[var(--accent)] text-[var(--accent-text)]"
                          : "bg-[var(--surface-2)] text-[var(--text-2)] hover:bg-[var(--surface-3)]")
                      }
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>
              {workspaceEnv === "remote" ? (
                <div className="mb-2">
                  <FieldLabel htmlFor="bot-settings-connection">远端连接</FieldLabel>
                  <Select
                    id="bot-settings-connection"
                    {...register("workspaceConnectionId")}
                    disabled={isPending || connections.length === 0}
                    aria-invalid={Boolean(errors.workspaceConnectionId)}
                  >
                    <option value="">
                      {connections.length === 0 ? "请先添加远端 SSH 连接" : "请选择远端连接"}
                    </option>
                    {connections.map((connection) => (
                      <option key={connection.id} value={connection.id}>
                        {connection.name} · {connection.user}@{connection.host}:{connection.port}
                      </option>
                    ))}
                  </Select>
                  {errors.workspaceConnectionId ? (
                    <p className="mt-1 text-[11.5px] text-[var(--danger)]">
                      {errors.workspaceConnectionId.message}
                    </p>
                  ) : null}
                  {connections.length === 0 ? (
                    <p className="mt-1 text-[11.5px] text-[var(--text-3)]">
                      还没有远端连接，先到 <Link to="/remote-hosts" className="text-[var(--link)] underline">远端主机</Link> 添加。
                    </p>
                  ) : null}
                </div>
              ) : null}
              <Input
                id="bot-settings-workspace"
                {...register("workspace")}
                spellCheck={false}
                placeholder={workspacePathPlaceholder(workspaceEnv, settings.hostPlatform)}
                disabled={isPending}
                aria-invalid={Boolean(errors.workspace)}
              />
              <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">
                {workspaceEnvHint(workspaceEnv, settings.hostPlatform)} 当前：
                {workspaceEnvLabel(workspaceEnv, settings.hostPlatform)}
                {connections.find((item) => item.id === connectionId)?.name
                  ? ` · ${connections.find((item) => item.id === connectionId)?.name}`
                  : ""}
              </p>
              {errors.workspace ? (
                <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.workspace.message}</p>
              ) : null}
            </div>
          </CardContent>
        </Card>

        <div className="flex flex-wrap items-center justify-end gap-2 [&_button]:min-h-10 sm:[&_button]:min-h-9">
          <Button variant="ghost" disabled={!isDirty || isPending} onClick={() => reset(toFormValues(settings))}>
            重置
          </Button>
          <Button type="submit" variant="primary" icon={<Save size={14} />} loading={isPending} disabled={!isDirty}>
            保存基础信息
          </Button>
        </div>
      </form>

      <IdentityTeamCards settings={settings} patch={patch} saving={isPending} />
    </div>
  );
}
