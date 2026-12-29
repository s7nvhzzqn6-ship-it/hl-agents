import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play } from "lucide-react";
import type { MemoryTidyView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Button,
  Checkbox,
  FieldLabel,
  Input,
  Modal,
  Select,
  Switch,
  toast,
} from "../../../ui/index.ts";
import { errorMessage } from "../shared.tsx";
import { invalidateMemory } from "./invalidate.ts";
import { shortDateTime, summaryText } from "./helpers.ts";

export function MemoryTidySettingsModal({
  botId,
  open,
  tidy,
  onClose,
  onRun,
  running,
}: {
  botId: string;
  open: boolean;
  tidy: MemoryTidyView | null;
  onClose: () => void;
  onRun: (includeLegacy: boolean) => void;
  running: boolean;
}) {
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(true);
  const [model, setModel] = useState("");
  const [callBudget, setCallBudget] = useState("4");
  const [tokenBudget, setTokenBudget] = useState("60000");
  const [includeLegacy, setIncludeLegacy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setEnabled(tidy?.config.enabled ?? true);
    setModel(tidy?.config.model ?? "");
    setCallBudget(String(tidy?.config.callBudget ?? 4));
    setTokenBudget(String(tidy?.config.tokenBudget ?? 60_000));
    setIncludeLegacy(false);
  }, [open, tidy]);

  const settingsQuery = useQuery({
    queryKey: ["bot-settings-models", botId],
    queryFn: () => api.botSettings(botId),
    enabled: open && Boolean(botId),
    retry: false,
  });
  const models = settingsQuery.data?.models ?? [];

  const saveMutation = useMutation({
    mutationFn: () =>
      api.updateMemoryTidyConfig(botId, {
        enabled,
        model,
        callBudget: Math.max(1, Number(callBudget) || 4),
        tokenBudget: Math.max(1000, Number(tokenBudget) || 60_000),
      }),
    onSuccess: () => {
      invalidateMemory(queryClient, botId);
      toast.success("整理设置已保存");
      onClose();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const today = tidy
    ? `今日已用 ${tidy.todayCalls} 次 / ${tidy.todayTokens.toLocaleString("zh-CN")} token`
    : "";

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !saveMutation.isPending) onClose();
      }}
      title="自学习 · 夜间记忆维护"
      description={
        tidy?.lastRunAt
          ? `上次整理 ${shortDateTime(tidy.lastRunAt)}：${summaryText(tidy.lastSummary)}`
          : "尚未整理"
      }
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saveMutation.isPending}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => saveMutation.mutate()}
            loading={saveMutation.isPending}
          >
            保存设置
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">启用夜间记忆维护</div>
            <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
              由自学习在每晚 {tidy?.config.hour ?? 3}:00 左右分批整理当天待处理回合，直到预算用完；关闭后仍可手动「立即整理」。
            </div>
          </div>
          <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="启用夜间记忆维护" />
        </div>

        <div>
          <FieldLabel htmlFor="tidy-model">整理模型</FieldLabel>
          <Select id="tidy-model" value={model} onChange={(event) => setModel(event.target.value)}>
            <option value="">跟随 Bot 当前模型</option>
            {model && !models.includes(model) ? <option value={model}>{model}</option> : null}
            {models.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="tidy-call-budget">每日调用上限</FieldLabel>
            <Input
              id="tidy-call-budget"
              type="number"
              min={1}
              max={100}
              value={callBudget}
              onChange={(event) => setCallBudget(event.target.value)}
              className="text-right tabular-nums"
            />
          </div>
          <div>
            <FieldLabel htmlFor="tidy-token-budget">每日 token 上限</FieldLabel>
            <Input
              id="tidy-token-budget"
              type="number"
              min={1000}
              step={1000}
              value={tokenBudget}
              onChange={(event) => setTokenBudget(event.target.value)}
              className="text-right tabular-nums"
            />
          </div>
        </div>

        {today ? <p className="text-[11.5px] text-[var(--text-3)]">{today}；自动整理与手动整理共用预算。</p> : null}
        {tidy?.lastError ? (
          <p className="text-[11.5px] text-[var(--warning)]">上次失败：{tidy.lastError}</p>
        ) : null}

        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
          <label className="flex items-start gap-2 text-[12px] text-[var(--text-2)]">
            <Checkbox
              checked={includeLegacy}
              onCheckedChange={(checked) => setIncludeLegacy(checked === true)}
              aria-label="同时整理历史原始记录"
              className="mt-0.5"
            />
            <span>
              同时整理历史原始记录
              <span className="mt-0.5 block text-[11.5px] leading-5 text-[var(--text-3)]">
                升级前的旧情景默认不会被自动整理，勾选后随本次手动整理一起归纳。
              </span>
            </span>
          </label>
          <Button
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={() => onRun(includeLegacy)}
            loading={running}
            icon={<Play size={11} />}
          >
            立即整理
          </Button>
        </div>
      </div>
    </Modal>
  );
}
