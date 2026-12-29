import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileText, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  BotTemplate,
  RemoteBotCapability,
  RemoteBotTemplate,
} from "@hl/contracts";
import { REMOTE_BOT_CAPABILITIES } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { ActiveBotBanner, errorMessage, formatTime, useActiveBot } from "./shared.tsx";

const BOT_TPL_KEY = ["capabilities", "bot-templates"] as const;
const DEPLOY_TPL_KEY = ["capabilities", "remote-bot-templates"] as const;

const CAP_LABELS: Record<RemoteBotCapability, string> = {
  tools: "工具（命令执行）",
  skills: "Skills",
  mcp: "MCP",
  connectors: "连接器",
  codeAgent: "编码助手",
  computer: "电脑操作",
  remoteHost: "远程主机",
  learning: "自学习",
};

type DetailState =
  | { kind: "bot"; template: BotTemplate }
  | { kind: "deploy"; template: RemoteBotTemplate };

function formatConfigValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (Array.isArray(value)) {
    if (value.length === 0) return "—";
    return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
  }
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value);
}

function Meta({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0 rounded-xl bg-[var(--surface-2)] px-3 py-2">
      <div className="text-[11px] text-[var(--text-3)]">{label}</div>
      <div className="mt-0.5 break-all font-mono text-[11.5px] text-[var(--text-1)]" title={value}>
        {value || "—"}
      </div>
    </div>
  );
}

export function TemplatesPage() {
  const queryClient = useQueryClient();
  const { bots, bot, botId, setBotId } = useActiveBot();
  const [tab, setTab] = useState<"bot" | "deploy">("bot");
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  const [renameTarget, setRenameTarget] = useState<BotTemplate | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renameDesc, setRenameDesc] = useState("");

  const [saveFromBotOpen, setSaveFromBotOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveDesc, setSaveDesc] = useState("");

  const [deployEditor, setDeployEditor] = useState<{ template: RemoteBotTemplate | null } | null>(
    null,
  );
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formCaps, setFormCaps] = useState<RemoteBotCapability[]>(["tools"]);

  const [deleteTarget, setDeleteTarget] = useState<{
    kind: "bot" | "deploy";
    id: string;
    name: string;
  } | null>(null);

  const botTemplatesQuery = useQuery({
    queryKey: BOT_TPL_KEY,
    queryFn: () => api.botTemplates(),
  });
  const deployTemplatesQuery = useQuery({
    queryKey: DEPLOY_TPL_KEY,
    queryFn: () => api.remoteBotTemplates(),
  });
  const meQuery = useQuery({
    queryKey: ["auth", "me"],
    queryFn: () => api.me(),
    staleTime: 60_000,
  });

  const canManage =
    meQuery.data?.principal?.role === "owner" || meQuery.data?.principal?.role === "admin";
  const botTemplates = botTemplatesQuery.data?.templates ?? [];
  const deployTemplates = deployTemplatesQuery.data?.templates ?? [];

  const renameBot = useMutation({
    mutationFn: (input: { id: string; name: string; description?: string }) =>
      api.renameBotTemplate(input.id, {
        name: input.name,
        description: input.description,
      }),
    onSuccess: (data) => {
      toast.success("已更新模板");
      setRenameTarget(null);
      if (detail?.kind === "bot" && detail.template.id === data.template.id) {
        setDetail({ kind: "bot", template: data.template });
      }
      void queryClient.invalidateQueries({ queryKey: BOT_TPL_KEY });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const saveFromBot = useMutation({
    mutationFn: (input: { botId: string; name: string; description?: string }) =>
      api.saveBotTemplate(input.botId, {
        name: input.name,
        description: input.description,
      }),
    onSuccess: () => {
      toast.success("已从当前 Bot 创建模板");
      setSaveFromBotOpen(false);
      void queryClient.invalidateQueries({ queryKey: BOT_TPL_KEY });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const saveDeploy = useMutation({
    mutationFn: (input: {
      id?: string;
      name: string;
      description?: string;
      capabilities: RemoteBotCapability[];
    }) => api.saveRemoteBotTemplate(input),
    onSuccess: () => {
      toast.success("部署模板已保存");
      setDeployEditor(null);
      void queryClient.invalidateQueries({ queryKey: DEPLOY_TPL_KEY });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteTemplate = useMutation({
    mutationFn: (input: { kind: "bot" | "deploy"; id: string }) =>
      input.kind === "bot"
        ? api.deleteBotTemplate(input.id)
        : api.deleteRemoteBotTemplate(input.id),
    onSuccess: (_data, input) => {
      toast.success("已删除模板");
      if (detail?.kind === input.kind && detail.template.id === input.id) setDetail(null);
      setDeleteTarget(null);
      void queryClient.invalidateQueries({
        queryKey: input.kind === "bot" ? BOT_TPL_KEY : DEPLOY_TPL_KEY,
      });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  async function doExport(
    kind: "bot" | "deploy",
    id: string,
    name: string,
  ): Promise<void> {
    const key = `${kind}:${id}`;
    setExporting(key);
    try {
      const blob =
        kind === "bot" ? await api.exportBotTemplate(id) : await api.exportRemoteBotTemplate(id);
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `${name}.hltemplate.zip`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      toast.success("已导出模板包");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setExporting(null);
    }
  }

  function openDeployEditor(template?: RemoteBotTemplate): void {
    setDeployEditor({ template: template ?? null });
    setFormName(template?.name ?? "");
    setFormDesc(template?.description ?? "");
    setFormCaps(template?.capabilities?.length ? template.capabilities : ["tools"]);
  }

  function openSaveFromBot(): void {
    setSaveName(bot ? `${bot.name} 模板` : "");
    setSaveDesc("");
    setSaveFromBotOpen(true);
  }

  const detailConfigEntries =
    detail?.kind === "bot"
      ? Object.entries(detail.template.config).filter(
          ([, value]) =>
            value !== undefined &&
            value !== null &&
            !(Array.isArray(value) && value.length === 0) &&
            !(typeof value === "string" && value.trim() === ""),
        )
      : [];

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<FileText size={16} />}
          title="模板"
          subtitle="管理 Bot 模板与部署模板，快速复用已有配置与远端能力组合。"
          actions={
            <Button
              variant="ghost"
              size="sm"
              icon={<RefreshCw size={13} />}
              loading={botTemplatesQuery.isFetching || deployTemplatesQuery.isFetching}
              onClick={() => {
                void botTemplatesQuery.refetch();
                void deployTemplatesQuery.refetch();
              }}
              aria-label="刷新"
              title="刷新"
            >
              <span className="hidden sm:inline">刷新</span>
            </Button>
          }
        />
      }
    >
      <div data-testid="templates-page" className="space-y-4">
        <ActiveBotBanner
          bot={bot}
          bots={bots}
          onSelect={setBotId}
          hint="Bot 模板可从当前 Bot 另存；创建 Bot 时套用模型、工具、Skills、MCP、连接器与人格配置。"
        />

        <Tabs value={tab} onValueChange={(value) => setTab(value as "bot" | "deploy")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TabsList className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap">
              <TabsTrigger value="bot" className="shrink-0 whitespace-nowrap">
                Bot 模板 · {botTemplates.length}
              </TabsTrigger>
              <TabsTrigger value="deploy" className="shrink-0 whitespace-nowrap">
                部署模板 · {deployTemplates.length}
              </TabsTrigger>
            </TabsList>
            {tab === "bot" ? (
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                disabled={!botId}
                onClick={openSaveFromBot}
              >
                从当前 Bot 另存
              </Button>
            ) : canManage ? (
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                onClick={() => openDeployEditor()}
              >
                新建部署模板
              </Button>
            ) : null}
          </div>

          <TabsContent value="bot" className="mt-3 space-y-3">
            {botTemplatesQuery.isLoading ? (
              <LoadingState label="正在加载 Bot 模板…" />
            ) : botTemplatesQuery.isError && !botTemplatesQuery.data ? (
              <ErrorState
                title="无法加载 Bot 模板"
                message={errorMessage(botTemplatesQuery.error)}
                onRetry={() => void botTemplatesQuery.refetch()}
              />
            ) : botTemplates.length === 0 ? (
              <EmptyState
                fill
                icon={<FileText size={20} />}
                title="还没有 Bot 模板"
                description="Bot 模板在创建 Bot 时选择，用于套用模型、工具、Skills、MCP、连接器与人格等配置。可以从当前 Bot 另存创建第一个模板。"
                action={
                  <Button
                    variant="primary"
                    icon={<Plus size={13} />}
                    disabled={!botId}
                    onClick={openSaveFromBot}
                  >
                    从当前 Bot 另存
                  </Button>
                }
              />
            ) : (
              <div className="grid gap-2">
                {botTemplates.map((template) => (
                  <Card
                    key={template.id}
                    className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                          {template.name}
                        </span>
                        <Badge tone="neutral" className="max-w-full truncate">
                          {template.config.model ? `模型 ${template.config.model}` : "沿用当前模型"}
                        </Badge>
                        <Badge tone="outline">{Object.keys(template.config).length} 项配置</Badge>
                      </div>
                      {template.description ? (
                        <p className="text-[12px] leading-5 text-[var(--text-2)]">
                          {template.description}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--text-3)]">
                        <span>更新于 {formatTime(template.updatedAt)}</span>
                        {template.config.enabledSkills?.length ? (
                          <span>Skills {template.config.enabledSkills.length}</span>
                        ) : null}
                        {template.config.enabledMcpServers?.length ? (
                          <span>MCP {template.config.enabledMcpServers.length}</span>
                        ) : null}
                        {template.config.enabledConnectors?.length ? (
                          <span>连接器 {template.config.enabledConnectors.length}</span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setDetail({ kind: "bot", template })}
                      >
                        详情
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<Pencil size={12} />}
                        onClick={() => {
                          setRenameTarget(template);
                          setRenameName(template.name);
                          setRenameDesc(template.description ?? "");
                        }}
                      >
                        重命名
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<Download size={12} />}
                        loading={exporting === `bot:${template.id}`}
                        onClick={() => void doExport("bot", template.id, template.name)}
                      >
                        导出
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="sm"
                        icon={<Trash2 size={12} />}
                        onClick={() =>
                          setDeleteTarget({ kind: "bot", id: template.id, name: template.name })
                        }
                      >
                        删除
                      </Button>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </TabsContent>

          <TabsContent value="deploy" className="mt-3 space-y-3">
            {meQuery.data && !canManage ? (
              <div className="text-[11.5px] text-[var(--text-3)]">
                仅所有者和管理员可以新建、编辑或删除部署模板。
              </div>
            ) : null}
            {meQuery.isError ? (
              <div className="text-[11.5px] text-[var(--warning)]">
                无法读取当前账号权限，仅展示部署模板列表。
              </div>
            ) : null}
            {deployTemplatesQuery.isLoading ? (
              <LoadingState label="正在加载部署模板…" />
            ) : deployTemplatesQuery.isError && !deployTemplatesQuery.data ? (
              <ErrorState
                title="无法加载部署模板"
                message={errorMessage(deployTemplatesQuery.error)}
                onRetry={() => void deployTemplatesQuery.refetch()}
              />
            ) : deployTemplates.length === 0 ? (
              <EmptyState
                fill
                icon={<FileText size={20} />}
                title="还没有部署模板"
                description="部署模板声明远端 Bot 实例启用哪些能力，部署时随 worker 下发。"
                action={
                  canManage ? (
                    <Button
                      variant="primary"
                      icon={<Plus size={13} />}
                      onClick={() => openDeployEditor()}
                    >
                      新建部署模板
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="grid gap-2">
                {deployTemplates.map((template) => (
                  <Card
                    key={template.id}
                    className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="min-w-0 max-w-full truncate text-[13.5px] font-semibold text-[var(--text-1)]">
                          {template.name}
                        </span>
                        {template.builtin ? <Badge tone="neutral">内置</Badge> : null}
                        <Badge tone="outline">v{template.version}</Badge>
                      </div>
                      {template.description ? (
                        <p className="text-[12px] leading-5 text-[var(--text-2)]">
                          {template.description}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap gap-1">
                        {template.capabilities.map((capability) => (
                          <Badge key={capability} tone="brand">
                            {CAP_LABELS[capability] ?? capability}
                          </Badge>
                        ))}
                      </div>
                      <div className="text-[11px] text-[var(--text-3)]">
                        更新于 {formatTime(template.updatedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setDetail({ kind: "deploy", template })}
                      >
                        详情
                      </Button>
                      {!template.builtin && canManage ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Pencil size={12} />}
                          onClick={() => openDeployEditor(template)}
                        >
                          编辑
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<Download size={12} />}
                        loading={exporting === `deploy:${template.id}`}
                        onClick={() => void doExport("deploy", template.id, template.name)}
                      >
                        导出
                      </Button>
                      {!template.builtin && canManage ? (
                        <Button
                          variant="danger-ghost"
                          size="sm"
                          icon={<Trash2 size={12} />}
                          onClick={() =>
                            setDeleteTarget({
                              kind: "deploy",
                              id: template.id,
                              name: template.name,
                            })
                          }
                        >
                          删除
                        </Button>
                      ) : null}
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>

      <Modal
        open={Boolean(detail)}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
        title={detail?.template.name ?? "模板详情"}
        description={detail?.kind === "bot" ? "Bot 模板" : "部署模板"}
        size="lg"
        footer={
          detail ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<Download size={12} />}
                loading={exporting === `${detail.kind}:${detail.template.id}`}
                onClick={() =>
                  void doExport(detail.kind, detail.template.id, detail.template.name)
                }
              >
                导出模板
              </Button>
              <Button variant="primary" size="sm" onClick={() => setDetail(null)}>
                关闭
              </Button>
            </>
          ) : null
        }
      >
        {detail?.kind === "bot" ? (
          <div className="space-y-3">
            {detail.template.description ? (
              <p className="text-[12.5px] leading-5 text-[var(--text-2)]">
                {detail.template.description}
              </p>
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              <Meta label="模板 ID" value={detail.template.id} />
              <Meta label="创建时间" value={formatTime(detail.template.createdAt)} />
              <Meta label="更新时间" value={formatTime(detail.template.updatedAt)} />
              <Meta label="配置项" value={`${Object.keys(detail.template.config).length} 项`} />
            </div>
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-[var(--text-2)]">配置</div>
              {detailConfigEntries.length === 0 ? (
                <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-3)]">
                  没有额外配置，将沿用目标 Bot 的当前设置。
                </div>
              ) : (
                detailConfigEntries.map(([key, value]) => (
                  <div key={key} className="rounded-xl bg-[var(--surface-2)] px-3 py-2">
                    <div className="font-mono text-[11px] text-[var(--text-3)]">{key}</div>
                    <div className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11.5px] leading-4 text-[var(--text-1)]">
                      {formatConfigValue(value)}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : detail?.kind === "deploy" ? (
          <div className="space-y-3">
            {detail.template.description ? (
              <p className="text-[12.5px] leading-5 text-[var(--text-2)]">
                {detail.template.description}
              </p>
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              <Meta label="模板 ID" value={detail.template.id} />
              <Meta label="版本" value={`v${detail.template.version}`} />
              <Meta label="创建时间" value={formatTime(detail.template.createdAt)} />
              <Meta label="更新时间" value={formatTime(detail.template.updatedAt)} />
            </div>
            <div className="space-y-1.5">
              <div className="text-[11.5px] font-medium text-[var(--text-2)]">能力声明</div>
              <div className="flex flex-wrap gap-1.5">
                {detail.template.capabilities.map((capability) => (
                  <Badge key={capability} tone="brand">
                    {CAP_LABELS[capability] ?? capability}
                  </Badge>
                ))}
              </div>
              {detail.template.builtin ? (
                <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-3)]">
                  内置部署模板不可编辑或删除，但可导出。
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (!open && !renameBot.isPending) setRenameTarget(null);
        }}
        title="编辑 Bot 模板"
        description={renameTarget ? `模板 ID：${renameTarget.id}` : undefined}
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={renameBot.isPending}
              onClick={() => setRenameTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={renameBot.isPending}
              disabled={!renameName.trim()}
              onClick={() => {
                if (!renameTarget) return;
                renameBot.mutate({
                  id: renameTarget.id,
                  name: renameName.trim(),
                  description: renameDesc.trim() || undefined,
                });
              }}
            >
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <FieldLabel htmlFor="bot-template-rename-name">名称</FieldLabel>
            <Input
              id="bot-template-rename-name"
              value={renameName}
              onChange={(event) => setRenameName(event.target.value)}
              placeholder="模板名称"
            />
          </div>
          <div>
            <FieldLabel htmlFor="bot-template-rename-desc">说明</FieldLabel>
            <Input
              id="bot-template-rename-desc"
              value={renameDesc}
              onChange={(event) => setRenameDesc(event.target.value)}
              placeholder="可选"
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={saveFromBotOpen}
        onOpenChange={(open) => {
          if (!open && !saveFromBot.isPending) setSaveFromBotOpen(false);
        }}
        title="从当前 Bot 另存为模板"
        description={
          bot
            ? `将 ${bot.name} 的模型、工具、Skills、MCP、连接器与人格配置保存为可复用模板。`
            : "未找到当前 Bot"
        }
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={saveFromBot.isPending}
              onClick={() => setSaveFromBotOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saveFromBot.isPending}
              disabled={!botId || !saveName.trim()}
              onClick={() => {
                if (!botId) return;
                saveFromBot.mutate({
                  botId,
                  name: saveName.trim(),
                  description: saveDesc.trim() || undefined,
                });
              }}
            >
              保存模板
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <FieldLabel htmlFor="bot-template-save-name">模板名称</FieldLabel>
            <Input
              id="bot-template-save-name"
              value={saveName}
              onChange={(event) => setSaveName(event.target.value)}
              placeholder="例如：研究助理模板"
            />
          </div>
          <div>
            <FieldLabel htmlFor="bot-template-save-desc">说明</FieldLabel>
            <Input
              id="bot-template-save-desc"
              value={saveDesc}
              onChange={(event) => setSaveDesc(event.target.value)}
              placeholder="可选"
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(deployEditor)}
        onOpenChange={(open) => {
          if (!open && !saveDeploy.isPending) setDeployEditor(null);
        }}
        title={deployEditor?.template ? `编辑 ${deployEditor.template.name}` : "新建部署模板"}
        description="声明远端 Bot 实例启用哪些能力，部署时随 worker 下发。"
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={saveDeploy.isPending}
              onClick={() => setDeployEditor(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saveDeploy.isPending}
              disabled={!formName.trim() || formCaps.length === 0}
              onClick={() =>
                saveDeploy.mutate({
                  id: deployEditor?.template?.id,
                  name: formName.trim(),
                  description: formDesc.trim() || undefined,
                  capabilities: formCaps,
                })
              }
            >
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <FieldLabel htmlFor="deploy-template-name">名称</FieldLabel>
            <Input
              id="deploy-template-name"
              value={formName}
              onChange={(event) => setFormName(event.target.value)}
              placeholder="例如：标准远端实例"
            />
          </div>
          <div>
            <FieldLabel htmlFor="deploy-template-desc">说明</FieldLabel>
            <Input
              id="deploy-template-desc"
              value={formDesc}
              onChange={(event) => setFormDesc(event.target.value)}
              placeholder="可选"
            />
          </div>
          <div>
            <FieldLabel>能力声明</FieldLabel>
            <div className="grid gap-2 sm:grid-cols-2">
              {REMOTE_BOT_CAPABILITIES.map((capability) => (
                <div
                  key={capability}
                  className="flex items-center gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-2"
                >
                  <Checkbox
                    checked={formCaps.includes(capability)}
                    onCheckedChange={(checked) =>
                      setFormCaps((prev) =>
                        checked === true
                          ? Array.from(new Set([...prev, capability]))
                          : prev.filter((item) => item !== capability),
                      )
                    }
                    aria-label={CAP_LABELS[capability]}
                  />
                  <span className="text-[12px] text-[var(--text-1)]">
                    {CAP_LABELS[capability]}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteTemplate.isPending) setDeleteTarget(null);
        }}
        title="删除模板"
        description={
          deleteTarget
            ? deleteTarget.kind === "bot"
              ? `删除 Bot 模板「${deleteTarget.name}」？此操作不可撤销。`
              : `删除部署模板「${deleteTarget.name}」？此操作不可撤销。`
            : undefined
        }
        confirmLabel="删除"
        destructive
        busy={deleteTemplate.isPending}
        onConfirm={() => {
          if (deleteTarget) {
            deleteTemplate.mutate({ kind: deleteTarget.kind, id: deleteTarget.id });
          }
        }}
      />
    </PageLayout>
  );
}
