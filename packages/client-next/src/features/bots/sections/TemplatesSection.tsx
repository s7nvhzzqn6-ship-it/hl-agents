import { useState } from "react";
import { BookmarkPlus, Trash2 } from "lucide-react";
import type { BotTemplate } from "@hl/contracts";
import {
  Badge,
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
  Textarea,
} from "../../../ui/kit/index.ts";
import { ConfirmDialog } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../shared.tsx";
import { formatDateTime } from "../helpers/botHelpers.ts";
import {
  useBotTemplatesQuery,
  useDeleteBotTemplate,
  useSaveBotTemplate,
} from "../hooks/useTemplates.ts";

export function TemplatesSection({ botId, botName }: { botId: string; botName: string }) {
  const templatesQuery = useBotTemplatesQuery();
  const saveMutation = useSaveBotTemplate(botId);
  const deleteMutation = useDeleteBotTemplate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<BotTemplate | null>(null);

  const templates = templatesQuery.data?.templates ?? [];

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      await saveMutation.mutateAsync({
        name: trimmed,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      setName("");
      setDescription("");
    } catch {
      // 错误提示由 mutation hook 统一弹出
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    try {
      await deleteMutation.mutateAsync(deleteTarget.id);
      setDeleteTarget(null);
    } catch {
      // 错误提示由 mutation hook 统一弹出
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-1.5">
              <BookmarkPlus size={14} className="text-[var(--text-3)]" />
              另存为 Bot 模板
            </CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              保存「{botName}」的模型、工具、Skills、MCP、连接器、人格等配置；不包含名字、头像和工作目录。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <FieldLabel htmlFor="bot-template-name">模板名称</FieldLabel>
            <Input
              id="bot-template-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={60}
              placeholder="例如：资料整理助理模板"
              spellCheck={false}
              disabled={saveMutation.isPending}
            />
          </div>
          <div>
            <FieldLabel htmlFor="bot-template-desc">说明（可选）</FieldLabel>
            <Textarea
              id="bot-template-desc"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={2}
              maxLength={200}
              placeholder="这个模板适合什么场景"
              disabled={saveMutation.isPending}
            />
          </div>
          <div className="flex justify-end">
            <Button
              variant="primary"
              icon={<BookmarkPlus size={14} />}
              className="min-h-10 sm:min-h-9"
              loading={saveMutation.isPending}
              disabled={!name.trim() || saveMutation.isPending}
              onClick={() => void save()}
            >
              保存模板
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>已保存模板</CardTitle>
          <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">{templates.length} 个</span>
        </CardHeader>
        <CardContent>
          {templatesQuery.isLoading && !templatesQuery.data ? (
            <LoadingState label="正在加载模板…" />
          ) : templatesQuery.isError && !templatesQuery.data ? (
            <ErrorState
              title="加载模板失败"
              message={errorMessage(templatesQuery.error)}
              onRetry={() => void templatesQuery.refetch()}
              className="mx-0 max-w-none"
            />
          ) : templates.length === 0 ? (
            <EmptyState
              title="还没有模板"
              description="把当前 Bot 保存为模板后，创建新助理时可直接套用配置。"
              className="mx-0 max-w-none"
            />
          ) : (
            <div className="space-y-2">
              {templates.map((template) => (
                <div
                  key={template.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium text-[var(--text-1)]">{template.name}</span>
                      <Badge tone="outline">模板</Badge>
                    </div>
                    {template.description ? (
                      <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-2)]">{template.description}</p>
                    ) : null}
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-3)]">
                      <span>更新于 {formatDateTime(template.updatedAt)}</span>
                      <span>工具 {template.config.enabledTools?.length ?? 0}</span>
                      <span>技能 {(template.config.enabledSkills?.length ?? 0) + (template.config.enabledSkillsWsl?.length ?? 0) + (template.config.enabledSkillsRemote?.length ?? 0)}</span>
                      <span>MCP {template.config.enabledMcpServers?.length ?? 0}</span>
                      <span>连接器 {template.config.enabledConnectors?.length ?? 0}</span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    icon={<Trash2 size={13} />}
                    disabled={deleteMutation.isPending}
                    onClick={() => setDeleteTarget(template)}
                  >
                    删除
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleteTarget(null);
        }}
        title="删除模板"
        description={deleteTarget ? `确认删除模板「${deleteTarget.name}」？已使用该模板创建的 Bot 不受影响。` : undefined}
        confirmLabel="删除"
        destructive
        busy={deleteMutation.isPending}
        onConfirm={remove}
      />
    </div>
  );
}
