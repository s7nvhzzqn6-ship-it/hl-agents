import { useEffect } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import type { BotDetail, BotSettingsView } from "@hl/contracts";
import {
  ArrowLeft,
  Clock,
  Folder,
  MessageSquare,
  Monitor,
  Save,
  Wrench,
} from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  FieldLabel,
  IconButton,
  Input,
  LoadingState,
  Select,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import {
  BotStatusBadge,
  DetailItem,
  errorMessage,
  formatRelativeTime,
  workspaceEnvLabel,
} from "./shared.tsx";

function trustLabel(trust: string): string {
  if (trust === "owner") return "所有者";
  if (trust === "trusted") return "受信任";
  if (trust === "known") return "已知";
  if (trust === "external") return "外部";
  return trust;
}

function toolRiskTone(risk: string): "neutral" | "info" | "success" | "warning" | "danger" {
  const value = risk.toLowerCase();
  if (value.includes("high") || value.includes("danger") || value.includes("critical")) return "danger";
  if (value.includes("medium") || value.includes("warn")) return "warning";
  if (value.includes("low") || value.includes("safe") || value.includes("read")) return "success";
  return "neutral";
}

function runningOnLabel(runningOn: string): string {
  if (runningOn === "local") return "本机";
  if (runningOn === "remote") return "SSH 远端";
  if (runningOn === "node") return "远端节点";
  return runningOn;
}

function OverviewTab({ bot, settings }: { bot: BotDetail; settings?: BotSettingsView }) {
  const enabledTools = new Set(settings?.enabledTools ?? []);
  const tools = bot.tools ?? [];
  const deployment = bot.deployment;
  const hasDeployment = Boolean(
    deployment &&
      (deployment.ownerNodeId ||
        deployment.connectionId ||
        deployment.workspace ||
        deployment.deployTemplateName),
  );
  const skillCount = settings
    ? settings.enabledSkills.length + settings.enabledSkillsWsl.length + settings.enabledSkillsRemote.length
    : 0;
  const availableSkillCount = settings
    ? settings.availableSkills.length + settings.availableSkillsWsl.length + settings.availableSkillsRemote.length
    : 0;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>基本信息</CardTitle>
            <BotStatusBadge bot={bot} />
          </CardHeader>
          <CardContent>
            <dl className="grid gap-3 sm:grid-cols-2">
              <DetailItem label="名称">{bot.name}</DetailItem>
              <DetailItem label="Bot ID" mono>
                {bot.id}
              </DetailItem>
              <DetailItem label="分组">{bot.group?.trim() || "未分组"}</DetailItem>
              <DetailItem label="模型" mono>
                {bot.model?.trim() || settings?.model || "未设置"}
              </DetailItem>
              <DetailItem label="信任级别">{trustLabel(bot.trust)}</DetailItem>
              <DetailItem label="最近活跃">{formatRelativeTime(bot.lastActiveAt)}</DetailItem>
              <DetailItem label="职责说明" className="sm:col-span-2">
                {bot.purpose?.trim() || "暂无职责说明"}
              </DetailItem>
              {bot.specialties?.length ? (
                <DetailItem label="专长标签" className="sm:col-span-2">
                  <span className="flex flex-wrap gap-1.5">
                    {bot.specialties.map((tag) => (
                      <Badge key={tag} tone="outline">
                        {tag}
                      </Badge>
                    ))}
                  </span>
                </DetailItem>
              ) : null}
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>工作区</CardTitle>
            <Folder size={15} className="text-[var(--text-3)]" />
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid gap-3">
              <DetailItem label="工作目录" mono>
                {settings?.workspace?.trim() || bot.workspace?.trim() || "未配置工作目录"}
              </DetailItem>
              <div className="grid gap-3 sm:grid-cols-2">
                <DetailItem label="运行环境">
                  {workspaceEnvLabel(settings?.workspaceEnv, settings?.hostPlatform)}
                </DetailItem>
                <DetailItem label="配置文件" mono>
                  {bot.configPath?.trim() || "—"}
                </DetailItem>
              </div>
            </dl>
            {settings ? (
              <div className="grid grid-cols-2 gap-2 border-t border-[var(--hairline)] pt-3 text-[11.5px] text-[var(--text-3)] sm:grid-cols-4">
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {settings.enabledTools.length}/{settings.availableTools.length}
                  </div>
                  已启用工具
                </div>
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {skillCount}/{availableSkillCount}
                  </div>
                  已启用技能
                </div>
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {settings.enabledMcpServers.length}/{settings.availableMcpServers.length}
                  </div>
                  MCP 服务
                </div>
                <div>
                  <div className="font-medium text-[var(--text-2)]">
                    {settings.enabledConnectors.length}/{settings.availableConnectors.length}
                  </div>
                  连接器
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>电脑与部署</CardTitle>
          <Monitor size={15} className="text-[var(--text-3)]" />
        </CardHeader>
        <CardContent className="space-y-4">
          {bot.computer ? (
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <DetailItem label="运行位置">
                {runningOnLabel(bot.computer.runningOn)}
                {bot.computer.locationName ? (
                  <span className="text-[var(--text-3)]"> · {bot.computer.locationName}</span>
                ) : null}
              </DetailItem>
              <DetailItem label="环境">
                {workspaceEnvLabel(bot.computer.env, settings?.hostPlatform)}
              </DetailItem>
              <DetailItem label="远程桌面">{bot.computer.desktop ? "支持" : "不支持"}</DetailItem>
              <DetailItem label="模式" mono>
                {bot.computer.mode || "—"}
              </DetailItem>
            </dl>
          ) : (
            <p className="text-[12px] text-[var(--text-3)]">暂无电脑运行位置信息。</p>
          )}
          <div className="border-t border-[var(--hairline)] pt-3">
            {hasDeployment && deployment ? (
              <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <DetailItem label="归属节点" mono>
                  {deployment.ownerNodeId || "本机"}
                </DetailItem>
                <DetailItem label="远端连接" mono>
                  {deployment.connectionId || "—"}
                </DetailItem>
                <DetailItem label="部署目录" mono>
                  {deployment.workspace || "—"}
                </DetailItem>
                <DetailItem label="部署模板">
                  {deployment.deployTemplateName || deployment.deployTemplateId || "—"}
                </DetailItem>
              </dl>
            ) : (
              <p className="text-[12px] text-[var(--text-3)]">当前在本机执行，未绑定远端部署。</p>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            <Wrench size={14} className="text-[var(--text-3)]" />
            工具
          </CardTitle>
          <span className="text-[11.5px] text-[var(--text-3)]">{tools.length} 个可用</span>
        </CardHeader>
        <CardContent>
          {tools.length === 0 ? (
            <p className="text-[12px] text-[var(--text-3)]">该 Bot 暂未列出可用工具。</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {tools.map((tool) => (
                <div
                  key={tool.name}
                  className="flex min-w-0 items-start gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-[12px] font-medium text-[var(--text-1)]">
                        {tool.name}
                      </span>
                      <Badge tone={toolRiskTone(tool.risk)}>{tool.risk}</Badge>
                      {settings && enabledTools.has(tool.name) ? (
                        <Badge tone="success">已启用</Badge>
                      ) : null}
                    </div>
                    {tool.description ? (
                      <p className="mt-1 line-clamp-2 text-[11.5px] leading-4 text-[var(--text-3)]">
                        {tool.description}
                      </p>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

const settingsSchema = z.object({
  name: z.string().trim().min(1, "请输入名称").max(40, "名称不超过 40 个字符"),
  purpose: z.string().trim().max(200, "职责说明不超过 200 个字符"),
  group: z.string().trim().max(40, "分组不超过 40 个字符"),
  model: z.string(),
  workspace: z.string().trim().min(1, "请填写工作目录").max(1000, "工作目录过长"),
});

type SettingsFormValues = z.infer<typeof settingsSchema>;

function toFormValues(settings: BotSettingsView): SettingsFormValues {
  return {
    name: settings.name ?? "",
    purpose: settings.purpose ?? "",
    group: settings.group ?? "",
    model: settings.model ?? "",
    workspace: settings.workspace ?? "",
  };
}

function SettingsForm({ botId, settings }: { botId: string; settings: BotSettingsView }) {
  const queryClient = useQueryClient();
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<SettingsFormValues>({
    resolver: zodResolver(settingsSchema),
    defaultValues: toFormValues(settings),
  });

  useEffect(() => {
    reset(toFormValues(settings));
  }, [settings, reset]);

  const saveMutation = useMutation({
    mutationFn: (values: SettingsFormValues) =>
      api.updateBotSettings(botId, {
        name: values.name.trim(),
        purpose: values.purpose.trim(),
        group: values.group.trim(),
        workspace: values.workspace.trim(),
        ...(values.model ? { model: values.model } : {}),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(["bot-settings", botId], updated);
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      void queryClient.invalidateQueries({ queryKey: ["archived-bots"] });
      reset(toFormValues(updated));
      toast.success("配置已保存");
    },
    onError: (error) => {
      toast.error(`保存失败：${errorMessage(error)}`);
    },
  });

  const onSubmit = handleSubmit((values) => {
    if (saveMutation.isPending) return;
    saveMutation.mutate(values);
  });

  const models = Array.from(
    new Set([...(settings.models ?? []), settings.model].map((item) => item?.trim()).filter(Boolean)),
  );
  const groups = settings.groups ?? [];

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>核心配置</CardTitle>
          <span className="font-mono text-[11px] text-[var(--text-3)]">{botId}</span>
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
              disabled={saveMutation.isPending}
              aria-invalid={Boolean(errors.name)}
            />
            {errors.name ? (
              <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.name.message}</p>
            ) : null}
          </div>

          <div>
            <FieldLabel htmlFor="bot-settings-model">模型</FieldLabel>
            <Select
              id="bot-settings-model"
              {...register("model")}
              disabled={saveMutation.isPending || models.length === 0}
              aria-invalid={Boolean(errors.model)}
            >
              {models.length === 0 || !settings.model ? <option value="">未设置模型</option> : null}
              {models.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </Select>
            {errors.model ? (
              <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.model.message}</p>
            ) : null}
          </div>

          <div className="sm:col-span-2">
            <FieldLabel htmlFor="bot-settings-purpose">职责说明</FieldLabel>
            <Textarea
              id="bot-settings-purpose"
              {...register("purpose")}
              rows={2}
              maxLength={200}
              placeholder="一句说明这个助理负责什么"
              disabled={saveMutation.isPending}
              aria-invalid={Boolean(errors.purpose)}
            />
            {errors.purpose ? (
              <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.purpose.message}</p>
            ) : null}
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
              disabled={saveMutation.isPending}
              aria-invalid={Boolean(errors.group)}
            />
            <datalist id="bot-settings-groups">
              {groups.map((option) => (
                <option key={option} value={option} />
              ))}
            </datalist>
            {errors.group ? (
              <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.group.message}</p>
            ) : null}
          </div>

          <div>
            <FieldLabel htmlFor="bot-settings-workspace">工作目录</FieldLabel>
            <Input
              id="bot-settings-workspace"
              {...register("workspace")}
              spellCheck={false}
              placeholder="例如：/path/to/project"
              disabled={saveMutation.isPending}
              aria-invalid={Boolean(errors.workspace)}
            />
            <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">
              运行环境：{workspaceEnvLabel(settings.workspaceEnv, settings.hostPlatform)}
            </p>
            {errors.workspace ? (
              <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.workspace.message}</p>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="ghost"
          disabled={!isDirty || saveMutation.isPending}
          onClick={() => reset(toFormValues(settings))}
        >
          重置
        </Button>
        <Button
          type="submit"
          variant="primary"
          icon={<Save size={14} />}
          loading={saveMutation.isPending}
          disabled={!isDirty}
        >
          保存配置
        </Button>
      </div>
    </form>
  );
}

function ConfigTab({
  botId,
  settings,
  isLoading,
  error,
  onRetry,
}: {
  botId: string;
  settings?: BotSettingsView;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  if (isLoading && !settings) {
    return <LoadingState label="正在加载配置…" />;
  }
  if (error && !settings) {
    return (
      <ErrorState
        title="加载配置失败"
        message={errorMessage(error)}
        onRetry={onRetry}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) {
    return <EmptyState title="暂无配置" description="未获取到该 Bot 的可编辑配置。" />;
  }
  return <SettingsForm botId={botId} settings={settings} />;
}

export function AgentDetailPage() {
  const params = useParams<{ botId: string }>();
  const navigate = useNavigate();
  const botId = params.botId ?? "";

  const botQuery = useQuery({
    queryKey: ["bot", botId],
    queryFn: () => api.bot(botId),
    enabled: Boolean(botId),
  });
  const settingsQuery = useQuery({
    queryKey: ["bot-settings", botId],
    queryFn: () => api.botSettings(botId),
    enabled: Boolean(botId),
  });

  const bot = botQuery.data;
  const settings = settingsQuery.data;

  const header = (
    <PageHeader
      leading={
        <IconButton label="返回助理团队" tooltip="返回助理团队" onClick={() => navigate("/agents")}>
          <ArrowLeft size={16} />
        </IconButton>
      }
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{bot?.name ?? "助理配置"}</span>
        </span>
      }
      subtitle={
        bot
          ? bot.purpose?.trim() ||
            (bot.primary || bot.id === "main"
              ? "主 Bot · 日常助理"
              : bot.group?.trim()
                ? `分组：${bot.group}`
                : "独立 Agent")
          : botQuery.isLoading
            ? "正在加载…"
            : undefined
      }
      badges={bot ? <BotStatusBadge bot={bot} /> : undefined}
      actions={
        bot ? (
          <Link
            to={`/chats?bot=${encodeURIComponent(bot.id)}`}
            className={buttonVariants({ variant: "primary", size: "sm" })}
          >
            <MessageSquare size={13} />
            对话
          </Link>
        ) : undefined
      }
    />
  );

  if (!botId || botQuery.isLoading) {
    return (
      <PageLayout header={header}>
        <LoadingState label="正在加载助理信息…" />
      </PageLayout>
    );
  }

  if (botQuery.isError) {
    return (
      <PageLayout header={header}>
        <ErrorState
          title="加载助理信息失败"
          message={errorMessage(botQuery.error)}
          onRetry={() => void botQuery.refetch()}
        />
      </PageLayout>
    );
  }

  if (!bot) {
    return (
      <PageLayout header={header}>
        <EmptyState
          title="未找到该 Bot"
          description="它可能已被删除或归档。"
          action={
            <Button variant="secondary" onClick={() => navigate("/agents")}>
              返回助理团队
            </Button>
          }
        />
      </PageLayout>
    );
  }

  return (
    <PageLayout header={header}>
      <Tabs defaultValue="overview" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList>
            <TabsTrigger value="overview">概览</TabsTrigger>
            <TabsTrigger value="config">配置</TabsTrigger>
          </TabsList>
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-3)]">
            <Clock size={12} />
            最近活跃 {formatRelativeTime(bot.lastActiveAt)}
          </div>
        </div>
        <TabsContent value="overview">
          <OverviewTab bot={bot} settings={settings} />
        </TabsContent>
        <TabsContent value="config">
          <ConfigTab
            botId={botId}
            settings={settings}
            isLoading={settingsQuery.isLoading}
            error={settingsQuery.error}
            onRetry={() => void settingsQuery.refetch()}
          />
        </TabsContent>
      </Tabs>
    </PageLayout>
  );
}
