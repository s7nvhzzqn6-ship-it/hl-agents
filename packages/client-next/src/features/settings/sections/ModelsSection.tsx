import { useEffect, useState, type FormEvent } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { ModelEntryView } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  Select,
} from "../../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../../ui/overlays/index.ts";
import {
  errorMessage,
  modelsDraftFrom,
  modelsSchema,
  providerLabel,
  type ModelsDraft,
} from "../schema.ts";
import { Field, FormActions, FormError, type SectionProps } from "../shared.tsx";
import { ModelEditorModal } from "./ModelEditorModal.tsx";

function toModelInput(entry: ModelEntryView) {
  return {
    name: entry.name,
    provider: entry.provider,
    model: entry.model,
    baseUrl: entry.baseUrl,
    fallbackApiKeyRef: entry.fallbackApiKeyRef ?? "",
    supportsImages: entry.supportsImages,
    supportsVideo: entry.supportsVideo,
    videoTransport: entry.videoTransport,
    ...(entry.videoMaxBytes ? { videoMaxBytes: entry.videoMaxBytes } : {}),
    ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
    ...(entry.pricing ? { pricing: entry.pricing } : {}),
  };
}

export function ModelsSection({ view, saving, onSave }: SectionProps) {
  const [draft, setDraft] = useState<ModelsDraft>(() => modelsDraftFrom(view));
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<ModelEntryView | null>(null);
  const [deleting, setDeleting] = useState<ModelEntryView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    setDraft(modelsDraftFrom(view));
    setError(null);
  }, [view.model, view.fallbackModel, view.fastModel]);

  const dirty =
    draft.model !== view.model ||
    draft.fallbackModel !== view.fallbackModel ||
    draft.fastModel !== view.fastModel;

  const modelOptions = view.models.map((entry) => ({
    name: entry.name,
    label: `${entry.name} · ${entry.model}`,
  }));
  if (draft.model && !modelOptions.some((option) => option.name === draft.model)) {
    modelOptions.push({ name: draft.model, label: draft.model });
  }
  const fallbackOptions = view.models.filter((entry) => entry.name !== draft.model);
  if (draft.fallbackModel && !fallbackOptions.some((entry) => entry.name === draft.fallbackModel)) {
    fallbackOptions.push({
      name: draft.fallbackModel,
      provider: view.models[0]?.provider ?? "deepseek",
      model: "",
      baseUrl: "",
      hasApiKey: false,
      supportsImages: false,
      supportsVideo: false,
      videoTransport: "auto",
    });
  }
  const fastOptions = view.models.map((entry) => ({
    name: entry.name,
    label: `${entry.name} · ${entry.model}`,
  }));
  if (draft.fastModel && !fastOptions.some((option) => option.name === draft.fastModel)) {
    fastOptions.push({ name: draft.fastModel, label: draft.fastModel });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const parsed = modelsSchema.safeParse(draft);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    setError(null);
    try {
      const updated = await onSave(parsed.data);
      setDraft(modelsDraftFrom(updated));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function confirmDelete(): Promise<void> {
    const target = deleting;
    if (!target || deleteBusy) return;
    setDeleteBusy(true);
    try {
      const models = view.models.filter((entry) => entry.name !== target.name).map(toModelInput);
      await onSave({
        models,
        ...(view.fallbackModel === target.name ? { fallbackModel: "" } : {}),
        ...(view.fastModel === target.name ? { fastModel: "" } : {}),
      });
      setDeleting(null);
    } catch (caught) {
      toast.error(`删除模型失败：${errorMessage(caught)}`);
    } finally {
      setDeleteBusy(false);
    }
  }

  const sameFastModel = Boolean(draft.fastModel && draft.model && draft.fastModel === draft.model);

  return (
    <div className="space-y-4">
      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>模型分工与备用模型</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                默认模型负责理解、规划、验收，简单任务直接完成；复杂/长耗时任务可委派给执行模型运行子代理。未选择执行模型时不启用子代理分工；备用模型仅在主模型失败且未输出内容时切换。
              </p>
            </div>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-3">
            <Field label="默认模型">
              <Select
                value={draft.model}
                disabled={saving || modelOptions.length === 0}
                onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              >
                {modelOptions.length === 0 ? <option value="">暂无模型</option> : null}
                {modelOptions.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="备用模型" hint="留空表示不启用降级。">
              <Select
                value={draft.fallbackModel}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, fallbackModel: event.target.value })}
              >
                <option value="">不启用（单模型）</option>
                {fallbackOptions.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.model ? `${entry.name} · ${entry.model}` : entry.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="执行模型"
              hint="留空表示不启用子代理分工，全部由默认模型完成。推荐选择更快、更便宜的模型（如 Flash）承接复杂子任务。"
            >
              <Select
                value={draft.fastModel}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, fastModel: event.target.value })}
              >
                <option value="">不启用分工（全部由默认模型完成）</option>
                {fastOptions.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            {sameFastModel ? (
              <p className="text-[11.5px] leading-4 text-[var(--text-3)] sm:col-span-3">
                执行模型与默认模型相同，分工不会降低成本。
              </p>
            ) : null}
          </CardContent>
        </Card>
        <FormError message={error} />
        <FormActions
          dirty={dirty}
          saving={saving}
          submitLabel="保存模型选择"
          onReset={() => {
            setDraft(modelsDraftFrom(view));
            setError(null);
          }}
        />
      </form>

      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>模型池</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              {view.models.length} 个模型 · 默认 {view.model || "未设置"}
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon={<Plus size={13} />}
            disabled={saving}
            onClick={() => {
              setEditing(null);
              setEditorOpen(true);
            }}
          >
            添加模型
          </Button>
        </CardHeader>
        <CardContent className="space-y-2">
          {view.models.length === 0 ? (
            <EmptyState title="暂无模型" description="点击右上角「添加模型」创建模型条目。" />
          ) : (
            view.models.map((entry) => (
              <div
                key={entry.name}
                className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-1)]">
                        {entry.name}
                      </span>
                      {entry.name === view.model ? <Badge tone="brand">默认</Badge> : null}
                      {entry.name === view.fallbackModel ? <Badge tone="info">备用</Badge> : null}
                      {entry.name === view.fastModel ? <Badge tone="success">执行模型</Badge> : null}
                      <Badge tone="neutral">{providerLabel(entry.provider)}</Badge>
                      {entry.hasApiKey ? <Badge tone="success">密钥已配置</Badge> : null}
                      {entry.supportsImages ? <Badge tone="outline">支持图片</Badge> : null}
                      {entry.supportsVideo ? <Badge tone="outline">支持视频</Badge> : null}
                    </div>
                    <div className="mt-1 truncate font-mono text-[11.5px] text-[var(--text-3)]">
                      {entry.model} · {entry.baseUrl}
                    </div>
                    {entry.pricing ? (
                      <div className="mt-1 text-[11.5px] text-[var(--text-3)]">
                        单价 / 百万 token：输入 {entry.pricing.inputPerMillion} · 输出{" "}
                        {entry.pricing.outputPerMillion}
                        {entry.pricing.peak ? " · 含高峰档" : ""}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1 [&_button]:min-h-9 sm:[&_button]:min-h-7">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      icon={<Pencil size={12} />}
                      disabled={saving}
                      onClick={() => {
                        setEditing(entry);
                        setEditorOpen(true);
                      }}
                    >
                      编辑
                    </Button>
                    <Button
                      type="button"
                      variant="danger-ghost"
                      size="xs"
                      icon={<Trash2 size={12} />}
                      disabled={saving || view.models.length <= 1}
                      title={view.models.length <= 1 ? "至少保留一个模型" : undefined}
                      onClick={() => setDeleting(entry)}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <ModelEditorModal
        open={editorOpen}
        onOpenChange={(open) => {
          setEditorOpen(open);
          if (!open) setEditing(null);
        }}
        existing={editing}
        view={view}
        saving={saving}
        onSave={onSave}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) setDeleting(null);
        }}
        title={`删除模型「${deleting?.name ?? ""}」？`}
        description="该模型的 API Key 引用会一并移除；引用它的 Bot 需要重新选择模型。此操作不可撤销。"
        confirmLabel="删除模型"
        destructive
        busy={deleteBusy}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
