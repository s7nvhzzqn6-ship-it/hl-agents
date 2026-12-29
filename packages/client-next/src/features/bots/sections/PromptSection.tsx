import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Save } from "lucide-react";
import type { BotSettingsView, ReasoningEffortSetting } from "@hl/contracts";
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
} from "../../../ui/kit/index.ts";
import { errorMessage } from "../shared.tsx";
import { useBotSettingsPatch, useBotSettingsQuery } from "../hooks/useBotData.ts";
import { SoulEditor } from "./SoulEditor.tsx";

const REASONING_OPTIONS: Array<{ value: ReasoningEffortSetting; label: string }> = [
  { value: "auto", label: "Auto（使用模型默认）" },
  { value: "adaptive", label: "Adaptive（规划/纠错 high，执行 low）" },
  { value: "off", label: "Off（关闭思考）" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const promptSchema = z.object({
  model: z.string(),
  reasoningEffort: z.enum(["auto", "adaptive", "off", "low", "medium", "high"]),
  maxSteps: z.number().int("请输入整数").min(1, "最少 1").max(999, "最多 999"),
  maxToolCalls: z.number().int("请输入整数").min(0, "不能小于 0").max(999, "最多 999"),
});

type PromptFormValues = z.infer<typeof promptSchema>;

function toFormValues(settings: BotSettingsView): PromptFormValues {
  return {
    model: settings.model ?? "",
    reasoningEffort: settings.reasoningEffort ?? "auto",
    maxSteps: settings.maxSteps ?? 16,
    maxToolCalls: settings.maxToolCalls ?? 32,
  };
}

export function PromptSection({ botId }: { botId: string }) {
  const settingsQuery = useBotSettingsQuery(botId);
  const { patch, isPending } = useBotSettingsPatch(botId);
  const settings = settingsQuery.data;

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<PromptFormValues>({
    resolver: zodResolver(promptSchema),
    defaultValues: settings ? toFormValues(settings) : undefined,
  });

  useEffect(() => {
    if (!settings) return;
    reset(toFormValues(settings));
    // 仅在模型字段变化时回填，避免人格保存等其他设置更新覆盖未保存草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    settings?.model,
    settings?.reasoningEffort,
    settings?.maxSteps,
    settings?.maxToolCalls,
    reset,
  ]);

  if (settingsQuery.isLoading && !settings) return <LoadingState label="正在加载模型配置…" />;
  if (settingsQuery.isError && !settings) {
    return (
      <ErrorState
        title="加载模型配置失败"
        message={errorMessage(settingsQuery.error)}
        onRetry={() => void settingsQuery.refetch()}
        className="mx-0 max-w-none"
      />
    );
  }
  if (!settings) return <EmptyState title="暂无配置" description="未获取到该 Bot 的可编辑配置。" />;

  const models = Array.from(
    new Set([...(settings.models ?? []), settings.model].map((item) => item?.trim()).filter(Boolean)),
  );

  const submit = handleSubmit(async (values) => {
    const updated = await patch(
      {
        reasoningEffort: values.reasoningEffort,
        maxSteps: values.maxSteps,
        maxToolCalls: values.maxToolCalls,
        ...(values.model ? { model: values.model } : {}),
      },
      "模型配置已保存",
    );
    if (updated) reset(toFormValues(updated));
  });

  return (
    <div className="space-y-4">
      <form onSubmit={submit} className="space-y-4">
        <Card>
          <CardHeader className="flex-wrap gap-y-1">
            <CardTitle className="min-w-0">模型与运行限制</CardTitle>
            <span className="shrink-0 text-[11.5px] text-[var(--text-3)]">修改后对新 Turn 生效</span>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="bot-prompt-model">模型</FieldLabel>
              <Select
                id="bot-prompt-model"
                {...register("model")}
                disabled={isPending || models.length === 0}
                aria-invalid={Boolean(errors.model)}
              >
                {!settings.model ? <option value="">未设置模型</option> : null}
                {models.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </Select>
              {errors.model ? <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.model.message}</p> : null}
            </div>
            <div>
              <FieldLabel htmlFor="bot-prompt-reasoning">思考强度</FieldLabel>
              <Select
                id="bot-prompt-reasoning"
                {...register("reasoningEffort")}
                disabled={isPending}
                aria-invalid={Boolean(errors.reasoningEffort)}
              >
                {REASONING_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
              {errors.reasoningEffort ? (
                <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.reasoningEffort.message}</p>
              ) : null}
            </div>
            <div>
              <FieldLabel htmlFor="bot-prompt-steps">最多 AI 轮数（1–999）</FieldLabel>
              <Input
                id="bot-prompt-steps"
                type="number"
                min={1}
                max={999}
                {...register("maxSteps", { valueAsNumber: true })}
                disabled={isPending}
                aria-invalid={Boolean(errors.maxSteps)}
              />
              {errors.maxSteps ? (
                <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.maxSteps.message}</p>
              ) : null}
            </div>
            <div>
              <FieldLabel htmlFor="bot-prompt-tools">最多操作步数（0–999）</FieldLabel>
              <Input
                id="bot-prompt-tools"
                type="number"
                min={0}
                max={999}
                {...register("maxToolCalls", { valueAsNumber: true })}
                disabled={isPending}
                aria-invalid={Boolean(errors.maxToolCalls)}
              />
              {errors.maxToolCalls ? (
                <p className="mt-1 text-[11.5px] text-[var(--danger)]">{errors.maxToolCalls.message}</p>
              ) : null}
            </div>
            <div className="border-t border-[var(--hairline)] pt-3 text-[11.5px] leading-4 text-[var(--text-3)] sm:col-span-2">
              上下文：{settings.context === "auto-summary" ? "自动摘要" : settings.context} · 配置 ID：
              <span className="break-all font-mono"> {botId}</span>
            </div>
          </CardContent>
        </Card>

        <div className="flex flex-wrap items-center justify-end gap-2 [&_button]:min-h-10 sm:[&_button]:min-h-9">
          <Button
            variant="ghost"
            disabled={!isDirty || isPending}
            onClick={() => reset(toFormValues(settings))}
          >
            重置
          </Button>
          <Button type="submit" variant="primary" icon={<Save size={14} />} loading={isPending} disabled={!isDirty}>
            保存模型配置
          </Button>
        </div>
      </form>

      <SoulEditor settings={settings} patch={patch} saving={isPending} />
    </div>
  );
}
