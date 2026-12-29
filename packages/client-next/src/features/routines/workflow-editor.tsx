import { useState } from "react";
import type {
  NotificationChannel,
  ScheduledTaskView,
  WorkflowDefinition,
  WorkflowStep,
} from "@hl/contracts";
import { Plus } from "lucide-react";
import {
  Badge,
  Button,
  ErrorState,
  FieldLabel,
  Input,
  Select,
  Switch,
  Textarea,
} from "../../ui/kit/index.ts";
import { Modal } from "../../ui/overlays/index.ts";
import { errorMessage, formatDateTime } from "./helpers.ts";
import { STEP_LABELS, WORKFLOW_TEMPLATES } from "./workflow-templates.ts";


export interface WorkflowBotChoice {
  id: string;
  name: string;
  status: string;
}

function blankStep(type: WorkflowStep["type"], ids: string[], botId: string): WorkflowStep {
  const id = "step-" + Math.random().toString(36).slice(2, 8);
  if (type === "agent") return { id, label: "Bot 步骤", type, botId, prompt: "" };
  if (type === "condition") {
    return {
      id,
      label: "条件分支",
      type,
      expression: 'steps.<步骤id>.status == "succeeded"',
      onTrue: ids[0] ?? id,
      onFalse: ids[0] ?? id,
    };
  }
  if (type === "approval") return { id, label: "人工卡点", type, title: "请确认", onReject: "abort" };
  if (type === "notify") {
    return { id, label: "通知", type, message: "{{workflow.name}} 完成", channels: [{ type: "desktop" }] };
  }
  return { id, label: "等待", type, durationMs: 60_000 };
}

export function WorkflowEditorModal({
  initial,
  bots,
  triggers,
  currentBotId,
  saving,
  onClose,
  onSave,
  onAddTrigger,
}: {
  initial: WorkflowDefinition | null;
  bots: WorkflowBotChoice[];
  triggers: ScheduledTaskView[];
  currentBotId: string;
  saving: boolean;
  onClose: () => void;
  onSave: (definition: Partial<WorkflowDefinition>) => Promise<void>;
  onAddTrigger: (
    workflowId: string,
    mode: "cron" | "file" | "webhook",
    options?: { cron?: string; path?: string },
  ) => Promise<void>;
}) {
  const template = initial ? null : WORKFLOW_TEMPLATES[0]!;
  const activeBots = bots.filter((bot) => bot.status === "active");
  const defaultBotId =
    activeBots.find((bot) => bot.id === currentBotId)?.id ??
    activeBots[0]?.id ??
    currentBotId ??
    bots[0]?.id ??
    "";
  const [name, setName] = useState(initial ? initial.name : template?.name ?? "");
  const [steps, setSteps] = useState<WorkflowStep[]>(() =>
    initial
      ? structuredClone(initial.steps)
      : (template?.steps ?? []).map((step) =>
          step.type === "agent" ? ({ ...step, botId: defaultBotId } as WorkflowStep) : (step as WorkflowStep),
        ),
  );
  const [selected, setSelected] = useState(0);
  const [enabled, setEnabled] = useState(initial ? initial.enabled : true);
  const [draft, setDraft] = useState(initial ? initial.draft : true);
  const [formError, setFormError] = useState<string | null>(null);
  const [triggerMode, setTriggerMode] = useState<"cron" | "file" | "webhook">("cron");
  const [cronExpression, setCronExpression] = useState("0 9 * * 1-5");
  const [triggerPath, setTriggerPath] = useState("");
  const [addingTrigger, setAddingTrigger] = useState(false);

  const workflowId = initial?.id ?? "";
  const step = steps[selected];
  const ids = steps.map((entry) => entry.id);

  function patchStep(patch: Partial<WorkflowStep>): void {
    setSteps((current) =>
      current.map((entry, index) =>
        index === selected ? ({ ...entry, ...patch } as WorkflowStep) : entry,
      ),
    );
  }

  function addStep(type: WorkflowStep["type"]): void {
    setSteps((current) => [...current, blankStep(type, current.map((entry) => entry.id), defaultBotId)]);
    setSelected(steps.length);
  }

  function moveStep(index: number, delta: -1 | 1): void {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    setSteps((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
    setSelected(target);
  }

  function removeStep(index: number): void {
    setSteps((current) => current.filter((_, i) => i !== index));
    setSelected((current) => Math.max(0, current >= index ? current - 1 : current));
  }

  async function submit(): Promise<void> {
    if (!name.trim() || steps.length === 0 || saving) return;
    setFormError(null);
    try {
      await onSave({
        name: name.trim(),
        botId: initial ? initial.botId ?? defaultBotId : defaultBotId,
        steps,
        enabled,
        draft,
      });
    } catch (error) {
      setFormError(errorMessage(error));
    }
  }

  async function addTrigger(): Promise<void> {
    if (!workflowId || addingTrigger) return;
    if (triggerMode === "cron" && !cronExpression.trim()) {
      setFormError("请输入 Cron 表达式");
      return;
    }
    if (triggerMode === "file" && !triggerPath.trim()) {
      setFormError("请输入要监视的绝对路径");
      return;
    }
    setAddingTrigger(true);
    setFormError(null);
    try {
      await onAddTrigger(workflowId, triggerMode, {
        cron: cronExpression.trim(),
        path: triggerPath.trim(),
      });
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setAddingTrigger(false);
    }
  }

  const stepBotChoices = bots.some((bot) => bot.id === (step?.type === "agent" ? step.botId : ""))
    ? bots
    : step?.type === "agent"
      ? [{ id: step.botId, name: `${step.botId}（原 Bot）`, status: "active" }, ...bots]
      : bots;

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={initial ? "编辑工作流" : "新建工作流"}
      description="拓扑固定；Bot 只参与 Bot 步骤，分支与审批由宿主判定。"
      size="xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!name.trim() || steps.length === 0}
            onClick={() => void submit()}
            data-testid="workflow-save"
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {formError ? <ErrorState title="操作失败" message={formError} /> : null}
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[220px] flex-1">
            <FieldLabel htmlFor="workflow-name">流程名称</FieldLabel>
            <Input
              id="workflow-name"
              data-testid="workflow-name"
              value={name}
              maxLength={60}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：日报汇总"
            />
          </div>
          <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
            <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="启用工作流" />
            启用
          </label>
          <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
            <Switch checked={draft} onCheckedChange={setDraft} aria-label="草稿" />
            草稿
          </label>
        </div>

        <div className="grid gap-4 md:grid-cols-[260px_minmax(0,1fr)]">
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-2">
            <div className="mb-2 flex flex-wrap gap-1">
              {(Object.keys(STEP_LABELS) as Array<WorkflowStep["type"]>).map((type) => (
                <Button key={type} size="xs" variant="secondary" onClick={() => addStep(type)}>
                  <Plus size={11} />
                  {STEP_LABELS[type]}
                </Button>
              ))}
            </div>
            <ol className="space-y-1">
              {steps.map((entry, index) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(index)}
                    className={
                      "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[12px] transition " +
                      (index === selected
                        ? "bg-[var(--accent)] text-[var(--accent-text)]"
                        : "bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-3)]")
                    }
                  >
                    <span className="font-mono text-[11px] opacity-60">{index + 1}</span>
                    <span className="min-w-0 flex-1 truncate">{entry.label || entry.id}</span>
                  </button>
                  <div className="mt-1 flex justify-end gap-1.5 text-[11px] text-[var(--text-3)]">
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveStep(index, -1)}
                      className="disabled:opacity-40"
                    >
                      上移
                    </button>
                    <button
                      type="button"
                      disabled={index === steps.length - 1}
                      onClick={() => moveStep(index, 1)}
                      className="disabled:opacity-40"
                    >
                      下移
                    </button>
                    <button
                      type="button"
                      onClick={() => removeStep(index)}
                      className="text-[var(--danger)]"
                    >
                      删除
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          </div>

          <div className="rounded-xl border border-[var(--hairline)] p-4">
            {step ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-semibold text-[var(--text-2)]">
                    {STEP_LABELS[step.type]}
                  </span>
                  <Badge tone="outline">{step.id}</Badge>
                </div>
                <div>
                  <FieldLabel htmlFor="workflow-step-label">显示名称</FieldLabel>
                  <Input
                    id="workflow-step-label"
                    value={step.label ?? ""}
                    onChange={(event) => patchStep({ label: event.target.value })}
                  />
                </div>

                {step.type === "agent" ? (
                  <>
                    <div>
                      <FieldLabel htmlFor="workflow-step-bot">执行 Bot</FieldLabel>
                      <Select
                        id="workflow-step-bot"
                        value={step.botId}
                        onChange={(event) => patchStep({ botId: event.target.value })}
                      >
                        {stepBotChoices.map((bot) => (
                          <option key={bot.id} value={bot.id}>
                            {bot.name}
                            {bot.id === defaultBotId ? "（当前 Bot）" : ""}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div>
                      <FieldLabel htmlFor="workflow-step-prompt">指令</FieldLabel>
                      <Textarea
                        id="workflow-step-prompt"
                        data-testid="workflow-prompt"
                        rows={5}
                        value={step.prompt}
                        maxLength={2000}
                        onChange={(event) => patchStep({ prompt: event.target.value })}
                        placeholder="这个步骤要交给 Bot 完成什么…"
                      />
                    </div>
                    <div>
                      <FieldLabel htmlFor="workflow-step-output">输出变量名（可选）</FieldLabel>
                      <Input
                        id="workflow-step-output"
                        value={step.outputKey ?? ""}
                        onChange={(event) =>
                          patchStep({ outputKey: event.target.value.trim() || undefined })
                        }
                        placeholder="例如 report"
                      />
                    </div>
                  </>
                ) : null}

                {step.type === "condition" ? (
                  <>
                    <div>
                      <FieldLabel htmlFor="workflow-step-expression">
                        表达式（steps.&lt;id&gt;.status / contains / exists）
                      </FieldLabel>
                      <Input
                        id="workflow-step-expression"
                        value={step.expression}
                        onChange={(event) => patchStep({ expression: event.target.value })}
                        className="font-mono text-[12px]"
                      />
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <FieldLabel htmlFor="workflow-step-on-true">成立时跳到</FieldLabel>
                        <Select
                          id="workflow-step-on-true"
                          value={step.onTrue}
                          onChange={(event) => patchStep({ onTrue: event.target.value })}
                        >
                          {ids.map((id) => (
                            <option key={id} value={id}>
                              {id}
                            </option>
                          ))}
                        </Select>
                      </div>
                      <div>
                        <FieldLabel htmlFor="workflow-step-on-false">否则跳到</FieldLabel>
                        <Select
                          id="workflow-step-on-false"
                          value={step.onFalse}
                          onChange={(event) => patchStep({ onFalse: event.target.value })}
                        >
                          {ids.map((id) => (
                            <option key={id} value={id}>
                              {id}
                            </option>
                          ))}
                        </Select>
                      </div>
                    </div>
                  </>
                ) : null}

                {step.type === "approval" ? (
                  <>
                    <div>
                      <FieldLabel htmlFor="workflow-step-title">审批标题</FieldLabel>
                      <Input
                        id="workflow-step-title"
                        value={step.title}
                        onChange={(event) => patchStep({ title: event.target.value })}
                      />
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <FieldLabel htmlFor="workflow-step-timeout">超时（毫秒）</FieldLabel>
                        <Input
                          id="workflow-step-timeout"
                          type="number"
                          min={1000}
                          value={step.timeoutMs ?? 86_400_000}
                          onChange={(event) =>
                            patchStep({ timeoutMs: Number(event.target.value) || undefined })
                          }
                        />
                      </div>
                      <div>
                        <FieldLabel htmlFor="workflow-step-reject">拒绝去向</FieldLabel>
                        <Select
                          id="workflow-step-reject"
                          value={step.onReject}
                          onChange={(event) => patchStep({ onReject: event.target.value })}
                        >
                          <option value="abort">终止流程</option>
                          {ids.map((id) => (
                            <option key={id} value={id}>
                              {id}
                            </option>
                          ))}
                        </Select>
                      </div>
                    </div>
                  </>
                ) : null}

                {step.type === "notify" ? (
                  <>
                    <div>
                      <FieldLabel htmlFor="workflow-step-message">消息模板</FieldLabel>
                      <Textarea
                        id="workflow-step-message"
                        rows={3}
                        value={step.message}
                        onChange={(event) => patchStep({ message: event.target.value })}
                      />
                    </div>
                    <label className="flex items-center gap-2 text-[12px] text-[var(--text-2)]">
                      <Switch
                        checked={step.channels.some((channel) => channel.type === "desktop")}
                        onCheckedChange={(checked) => {
                          const withoutDesktop = step.channels.filter(
                            (channel) => channel.type !== "desktop",
                          );
                          const next: NotificationChannel[] = checked
                            ? [...withoutDesktop, { type: "desktop" }]
                            : withoutDesktop;
                          patchStep({ channels: next });
                        }}
                        aria-label="桌面通知"
                      />
                      桌面通知
                    </label>
                  </>
                ) : null}

                {step.type === "wait" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <FieldLabel htmlFor="workflow-step-duration">等待毫秒</FieldLabel>
                      <Input
                        id="workflow-step-duration"
                        type="number"
                        min={100}
                        value={step.durationMs ?? 60_000}
                        onChange={(event) =>
                          patchStep({ durationMs: Number(event.target.value) || undefined })
                        }
                      />
                    </div>
                    <div>
                      <FieldLabel htmlFor="workflow-step-cron">等待至 Cron（可选）</FieldLabel>
                      <Input
                        id="workflow-step-cron"
                        value={step.untilCron ?? ""}
                        onChange={(event) =>
                          patchStep({ untilCron: event.target.value.trim() || undefined })
                        }
                        placeholder="0 9 * * *"
                        className="font-mono"
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="text-[12px] text-[var(--text-3)]">请添加一个步骤</p>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
          <div className="text-[12px] font-semibold text-[var(--text-1)]">触发器</div>
          {workflowId ? (
            <>
              <ul className="mt-2 space-y-1 text-[12px] text-[var(--text-2)]">
                {triggers.length === 0 ? (
                  <li className="text-[var(--text-3)]">尚未配置触发器，可手动运行</li>
                ) : null}
                {triggers.map((trigger) => (
                  <li key={trigger.id} className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">{trigger.name}</span>
                    <Badge tone="outline">
                      {trigger.trigger?.type === "file"
                        ? "文件变化"
                        : trigger.trigger?.type === "webhook"
                          ? "Webhook"
                          : "定时"}
                    </Badge>
                    <Badge tone={trigger.enabled ? "success" : "neutral"}>
                      {trigger.enabled ? "启用" : "暂停"}
                    </Badge>
                    {trigger.nextRunAt > 0 && !trigger.trigger ? (
                      <span className="text-[11px] text-[var(--text-3)]">
                        {formatDateTime(trigger.nextRunAt)}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Select
                  value={triggerMode}
                  onChange={(event) =>
                    setTriggerMode(event.target.value as "cron" | "file" | "webhook")
                  }
                  className="h-8 w-auto text-[12px]"
                  aria-label="触发器类型"
                >
                  <option value="cron">Cron 触发</option>
                  <option value="file">文件变化</option>
                  <option value="webhook">Webhook</option>
                </Select>
                {triggerMode === "cron" ? (
                  <Input
                    value={cronExpression}
                    aria-label="Cron 表达式"
                    onChange={(event) => setCronExpression(event.target.value)}
                    placeholder="0 9 * * 1-5"
                    className="h-8 w-40 font-mono text-[12px]"
                  />
                ) : null}
                {triggerMode === "file" ? (
                  <Input
                    value={triggerPath}
                    aria-label="监听目录"
                    onChange={(event) => setTriggerPath(event.target.value)}
                    placeholder="绝对路径，例如 D:\\work\\reports"
                    className="h-8 min-w-[220px] flex-1 font-mono text-[12px]"
                  />
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  loading={addingTrigger}
                  onClick={() => void addTrigger()}
                >
                  添加触发器
                </Button>
              </div>
            </>
          ) : (
            <p className="mt-1 text-[12px] text-[var(--text-3)]">
              保存后可添加定时 / 文件 / Webhook 触发器。
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}



