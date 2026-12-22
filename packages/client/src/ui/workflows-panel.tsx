import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  BotOptionView,
  NotificationChannel,
  ScheduledTaskView,
  WorkflowDefinition,
  WorkflowRunView,
  WorkflowStep,
  WorkflowsView,
} from "@hl/contracts";
import { api } from "../core/index.ts";
import { ResizablePanel } from "./dialog-resize.tsx";
import { readViewCache, writeViewCache } from "./app/view-cache.ts";

const STEP_LABELS: Record<WorkflowStep["type"], string> = {
  agent: "Bot 步骤",
  condition: "条件分支",
  approval: "人工卡点",
  notify: "通知",
  wait: "等待",
};

const RUN_LABELS: Record<WorkflowRunView["status"], string> = {
  running: "运行中",
  waiting_approval: "等待审批",
  waiting: "等待中",
  succeeded: "成功",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消",
};

/** 模板不绑定具体 Bot，创建时用当前主助手补全。 */
type TemplateStep<T = WorkflowStep> = T extends { type: "agent" } ? Omit<T, "botId"> : T;

const TEMPLATES: Array<{ name: string; steps: TemplateStep[] }> = [
  {
    name: "日报汇总",
    steps: [
      { id: "build", label: "生成日报", type: "agent", prompt: "汇总今天的关键信息，生成日报" },
      {
        id: "check",
        label: "判断是否成功",
        type: "condition",
        expression: 'steps.build.status == "succeeded"',
        onTrue: "notify",
        onFalse: "fail_notice",
      },
      { id: "notify", label: "发送日报", type: "notify", message: "{{workflow.name}} 完成", channels: [{ type: "desktop" }] },
      {
        id: "fail_notice",
        label: "失败提醒",
        type: "notify",
        message: "日报生成失败：{{run.error}}",
        channels: [{ type: "desktop" }],
      },
    ],
  },
  {
    name: "文件到达处理",
    steps: [
      { id: "handle", label: "处理文件", type: "agent", prompt: "处理新到达的文件 {{event.path}}" },
      { id: "done", label: "处理结果", type: "notify", message: "文件处理完成", channels: [{ type: "desktop" }] },
    ],
  },
  {
    name: "审批后发布",
    steps: [
      { id: "draft", label: "生成草稿", type: "agent", prompt: "准备发布内容" },
      { id: "review", label: "人工确认", type: "approval", title: "确认发布内容", onReject: "abort" },
      { id: "publish", label: "发布通知", type: "notify", message: "已发布", channels: [{ type: "desktop" }] },
    ],
  },
];

function templateInput(template: (typeof TEMPLATES)[number], botId: string): Partial<WorkflowDefinition> {
  return {
    name: template.name,
    botId,
    steps: template.steps.map((step) => (step.type === "agent" ? { ...step, botId } : step)),
    enabled: true,
    draft: true,
  };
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

function WorkflowEditor({
  initial,
  bots,
  triggers,
  currentBotId,
  onSave,
  onClose,
  onError,
  onAddTrigger,
}: {
  initial: WorkflowDefinition | "new" | null;
  bots: BotOptionView[];
  triggers: ScheduledTaskView[];
  currentBotId: string;
  onSave: (definition: Partial<WorkflowDefinition>) => Promise<void>;
  onClose: () => void;
  onError: (message: string) => void;
  onAddTrigger: (
    workflowId: string,
    mode: "cron" | "file" | "webhook",
    options?: { cron?: string; path?: string },
  ) => Promise<void>;
}) {
  const template = initial === "new" || !initial ? TEMPLATES[0]! : null;
  const activeBots = bots.filter((bot) => bot.status === "active");
  const defaultBotId =
    activeBots.find((bot) => bot.id === currentBotId)?.id ??
    activeBots[0]?.id ??
    currentBotId;
  const [name, setName] = useState(initial && initial !== "new" ? initial.name : template?.name ?? "");
  const [steps, setSteps] = useState<WorkflowStep[]>(
    initial && initial !== "new"
      ? structuredClone(initial.steps)
      : (template?.steps ?? []).map((entry) =>
          entry.type === "agent" ? { ...entry, botId: defaultBotId } : entry,
        ),
  );
  const [selected, setSelected] = useState(0);
  const [enabled, setEnabled] = useState(initial && initial !== "new" ? initial.enabled : true);
  const [draft, setDraft] = useState(initial && initial !== "new" ? initial.draft : true);
  const [saving, setSaving] = useState(false);
  const [triggerMode, setTriggerMode] = useState<"cron" | "file" | "webhook">("cron");
  const [cronExpression, setCronExpression] = useState("0 9 * * 1-5");
  const [triggerPath, setTriggerPath] = useState("");
  const workflowId = initial && initial !== "new" ? initial.id : "";
  const step = steps[selected];
  const ids = steps.map((entry) => entry.id);

  function patchStep(patch: Partial<WorkflowStep>): void {
    setSteps((current) => current.map((entry, index) => (index === selected ? { ...entry, ...patch } as WorkflowStep : entry)));
  }

  async function submit(): Promise<void> {
    if (!name.trim() || steps.length === 0 || saving) return;
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        botId: initial && initial !== "new" ? initial.botId ?? defaultBotId : defaultBotId,
        steps,
        enabled,
        draft,
      });
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm">
      <ResizablePanel
        storageKey="hl.dialog.size.workflow-editor"
        defaultWidth={1024}
        className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-black/[0.06] px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] font-semibold text-zinc-900">
              {initial && initial !== "new" ? "编辑工作流" : "新建工作流"}
            </h2>
            <p className="mt-0.5 text-[12px] text-zinc-500">拓扑固定；Bot 只参与 Bot 步骤，分支由宿主判定</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg px-2 py-1 text-[13px] text-zinc-500 hover:bg-black/[0.05]">
            ×
          </button>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap gap-3">
            <label className="min-w-[220px] flex-1">
              <span className="mb-1 block text-[12px] font-medium text-zinc-600">流程名称</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                className="h-9 w-full rounded-lg border border-black/[0.09] px-3 text-[13px]"
              />
            </label>
            <label className="flex items-center gap-2 text-[12px] text-zinc-600">
              <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
              启用
            </label>
            <label className="flex items-center gap-2 text-[12px] text-zinc-600">
              <input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} />
              草稿
            </label>
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-[240px_1fr]">
            <div className="rounded-xl border border-black/[0.06] bg-zinc-50 p-2">
              <div className="mb-2 flex flex-wrap gap-1">
                {(Object.keys(STEP_LABELS) as Array<WorkflowStep["type"]>).map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => {
                      setSteps((current) => [
                        ...current,
                        blankStep(type, current.map((entry) => entry.id), defaultBotId),
                      ]);
                      setSelected(steps.length);
                    }}
                    className="rounded-lg bg-white px-2 py-1 text-[12px] text-zinc-700 ring-1 ring-black/10"
                  >
                    + {STEP_LABELS[type]}
                  </button>
                ))}
              </div>
              <ol className="space-y-1">
                {steps.map((entry, index) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      onClick={() => setSelected(index)}
                      className={
                        "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[12px] " +
                        (index === selected ? "bg-zinc-900 text-white" : "bg-white text-zinc-700 hover:bg-zinc-100")
                      }
                    >
                      <span className="font-mono text-[11.5px] opacity-60">{index + 1}</span>
                      <span className="min-w-0 flex-1 truncate">{entry.label || entry.id}</span>
                    </button>
                    <div className="mt-1 flex justify-end gap-2 text-[11.5px] text-zinc-400">
                      <button
                        type="button"
                        disabled={index === 0}
                        onClick={() => {
                          const next = [...steps];
                          [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
                          setSteps(next);
                          setSelected(index - 1);
                        }}
                      >
                        上移
                      </button>
                      <button
                        type="button"
                        disabled={index === steps.length - 1}
                        onClick={() => {
                          const next = [...steps];
                          [next[index + 1], next[index]] = [next[index]!, next[index + 1]!];
                          setSteps(next);
                          setSelected(index + 1);
                        }}
                      >
                        下移
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSteps((current) => current.filter((_, i) => i !== index));
                          setSelected(Math.max(0, index - 1));
                        }}
                        className="hover:text-rose-600"
                      >
                        删除
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            </div>

            <div className="rounded-xl border border-black/[0.06] p-4">
              {step ? (
                <div className="space-y-3">
                  <div className="text-[12px] font-medium text-zinc-500">{STEP_LABELS[step.type]}</div>
                  <label className="block">
                    <span className="mb-1 block text-[12px] text-zinc-600">显示名称</span>
                    <input
                      value={step.label ?? ""}
                      onChange={(event) => patchStep({ label: event.target.value })}
                      className="h-9 w-full rounded-lg border border-black/[0.09] px-3 text-[13px]"
                    />
                  </label>
                  {step.type === "agent" ? (
                    <>
                      <div className="rounded-lg border border-black/[0.06] bg-zinc-50 p-2.5">
                        <div className="text-[12px] text-zinc-600">执行 Bot</div>
                        <p className="mt-0.5 text-[12px] text-zinc-700" data-testid="workflow-step-bot-auto">
                          自动使用 {bots.find((bot) => bot.id === step.botId)?.name ?? "当前 Bot"}
                          <span className="ml-1 text-zinc-400">
                            {step.botId === defaultBotId ? "（当前 Bot）" : "（沿用原 Bot）"}
                          </span>
                        </p>
                      </div>
                      <label className="block">
                        <span className="mb-1 block text-[12px] text-zinc-600">指令</span>
                        <textarea
                          rows={5}
                          value={step.prompt}
                          onChange={(event) => patchStep({ prompt: event.target.value })}
                          className="w-full rounded-lg border border-black/[0.09] p-2 text-[13px]"
                        />
                      </label>
                    </>
                  ) : null}
                  {step.type === "condition" ? (
                    <>
                      <label className="block">
                        <span className="mb-1 block text-[12px] text-zinc-600">
                          表达式（steps.&lt;id&gt;.status / contains / exists）
                        </span>
                        <input
                          value={step.expression}
                          onChange={(event) => patchStep({ expression: event.target.value })}
                          className="h-9 w-full rounded-lg border border-black/[0.09] px-3 font-mono text-[12px]"
                        />
                      </label>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {(["onTrue", "onFalse"] as const).map((key) => (
                          <label key={key} className="block">
                            <span className="mb-1 block text-[12px] text-zinc-600">
                              {key === "onTrue" ? "成立时跳到" : "否则跳到"}
                            </span>
                            <select
                              value={step[key]}
                              onChange={(event) => patchStep({ [key]: event.target.value })}
                              className="h-9 w-full rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
                            >
                              {ids.map((id) => (
                                <option key={id} value={id}>{id}</option>
                              ))}
                            </select>
                          </label>
                        ))}
                      </div>
                    </>
                  ) : null}
                  {step.type === "approval" ? (
                    <>
                      <label className="block">
                        <span className="mb-1 block text-[12px] text-zinc-600">审批标题</span>
                        <input
                          value={step.title}
                          onChange={(event) => patchStep({ title: event.target.value })}
                          className="h-9 w-full rounded-lg border border-black/[0.09] px-3 text-[13px]"
                        />
                      </label>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="block">
                          <span className="mb-1 block text-[12px] text-zinc-600">超时（毫秒）</span>
                          <input
                            type="number"
                            min={1000}
                            value={step.timeoutMs ?? 86400000}
                            onChange={(event) => patchStep({ timeoutMs: Number(event.target.value) })}
                            className="h-9 w-full rounded-lg border border-black/[0.09] px-3 text-[13px]"
                          />
                        </label>
                        <label className="block">
                          <span className="mb-1 block text-[12px] text-zinc-600">拒绝去向</span>
                          <select
                            value={step.onReject}
                            onChange={(event) => patchStep({ onReject: event.target.value })}
                            className="h-9 w-full rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
                          >
                            <option value="abort">终止流程</option>
                            {ids.map((id) => (
                              <option key={id} value={id}>{id}</option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </>
                  ) : null}
                  {step.type === "notify" ? (
                    <>
                      <label className="block">
                        <span className="mb-1 block text-[12px] text-zinc-600">消息模板</span>
                        <textarea
                          rows={3}
                          value={step.message}
                          onChange={(event) => patchStep({ message: event.target.value })}
                          className="w-full rounded-lg border border-black/[0.09] p-2 text-[13px]"
                        />
                      </label>
                      <label className="flex items-center gap-2 text-[12px] text-zinc-600">
                        <input
                          type="checkbox"
                          checked={step.channels.some((channel) => channel.type === "desktop")}
                          onChange={(event) => {
                            const channels: NotificationChannel[] = event.target.checked
                              ? [...step.channels, { type: "desktop" }]
                              : step.channels.filter((channel) => channel.type !== "desktop");
                            patchStep({ channels });
                          }}
                        />
                        桌面通知
                      </label>
                    </>
                  ) : null}
                  {step.type === "wait" ? (
                    <label className="block">
                      <span className="mb-1 block text-[12px] text-zinc-600">等待毫秒</span>
                      <input
                        type="number"
                        min={100}
                        value={step.durationMs ?? 60_000}
                        onChange={(event) => patchStep({ durationMs: Number(event.target.value) })}
                        className="h-9 w-full rounded-lg border border-black/[0.09] px-3 text-[13px]"
                      />
                    </label>
                  ) : null}
                </div>
              ) : (
                <p className="text-[12px] text-zinc-500">请添加一个步骤</p>
              )}
            </div>
          </div>

          <div className="mt-4 rounded-xl border border-black/[0.06] bg-zinc-50 p-3">
            <div className="text-[12px] font-medium text-zinc-600">触发器</div>
            {workflowId ? (
              <>
                <ul className="mt-2 space-y-1 text-[12px] text-zinc-600">
                  {triggers.length === 0 ? <li className="text-zinc-400">尚未配置触发器，可手动运行</li> : null}
                  {triggers.map((trigger) => (
                    <li key={trigger.id} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate">{trigger.name}</span>
                      <span>{trigger.trigger?.type ?? "定时"}</span>
                      <span>{trigger.enabled ? "启用" : "暂停"}</span>
                    </li>
                  ))}
                </ul>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <select
                    value={triggerMode}
                    onChange={(event) => setTriggerMode(event.target.value as typeof triggerMode)}
                    className="h-8 rounded-lg border border-black/[0.09] bg-white px-2 text-[12px]"
                  >
                    <option value="cron">Cron 触发</option>
                    <option value="file">文件变化</option>
                    <option value="webhook">Webhook</option>
                  </select>
                  {triggerMode === "cron" ? (
                    <input
                      value={cronExpression}
                      aria-label="Cron 表达式"
                      onChange={(event) => setCronExpression(event.target.value)}
                      placeholder="0 9 * * 1-5"
                      className="h-8 w-40 rounded-lg border border-black/[0.09] bg-white px-2 font-mono text-[12px]"
                    />
                  ) : null}
                  {triggerMode === "file" ? (
                    <input
                      value={triggerPath}
                      aria-label="监听目录"
                      onChange={(event) => setTriggerPath(event.target.value)}
                      placeholder="绝对路径，例如 D:\\work\\reports"
                      className="h-8 min-w-[220px] flex-1 rounded-lg border border-black/[0.09] bg-white px-2 font-mono text-[12px]"
                    />
                  ) : null}
                  <button
                    type="button"
                    onClick={() => {
                      if (triggerMode === "cron" && !cronExpression.trim()) {
                        onError("请输入 Cron 表达式");
                        return;
                      }
                      if (triggerMode === "file" && !triggerPath.trim()) {
                        onError("请输入要监视的绝对路径");
                        return;
                      }
                      void onAddTrigger(workflowId, triggerMode, {
                        cron: cronExpression.trim(),
                        path: triggerPath.trim(),
                      }).catch(onError);
                    }}
                    className="h-8 rounded-lg bg-zinc-900 px-3 text-[12px] text-white"
                  >
                    添加触发器
                  </button>
                </div>
              </>
            ) : (
              <p className="mt-1 text-[12px] text-zinc-400">保存后可添加定时 / 文件 / Webhook 触发器</p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-black/[0.06] px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-lg bg-black/[0.05] px-4 py-2 text-[12px] text-zinc-700">
            取消
          </button>
          <button
            type="button"
            disabled={!name.trim() || steps.length === 0 || saving}
            onClick={() => void submit()}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-[12px] text-white disabled:opacity-40"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </ResizablePanel>
    </div>
  );
}

export function WorkflowsPage({
  onClose,
  onError,
  refreshToken,
  focusRunId,
  onOpenScheduled,
  currentBotId,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  refreshToken: number;
  focusRunId?: string | null;
  onOpenScheduled: () => void;
  currentBotId: string;
}) {
  const [view, setView] = useState<WorkflowsView | null>(() =>
    readViewCache<WorkflowsView>("workflows:" + currentBotId),
  );
  const [triggers, setTriggers] = useState<ScheduledTaskView[]>([]);
  const [tab, setTab] = useState<"definitions" | "runs" | "approvals">("definitions");
  const [editing, setEditing] = useState<WorkflowDefinition | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [webhookToken, setWebhookToken] = useState<string | null>(null);

  useEffect(() => {
    if (focusRunId) setTab("runs");
  }, [focusRunId]);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [workflows, scheduled] = await Promise.all([
        api.workflows(currentBotId),
        api.scheduledTasks(currentBotId),
      ]);
      setView(writeViewCache("workflows:" + currentBotId, workflows));
      setTriggers(scheduled.tasks.filter((task) => !!task.workflowId));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  }, [onError, currentBotId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const approvals = useMemo(
    () => (view?.runs ?? []).filter((run) => run.status === "waiting_approval"),
    [view],
  );
  const ownerBotId = useMemo(() => {
    const bots = view?.bots ?? [];
    if (bots.some((bot) => bot.id === currentBotId && bot.status === "active")) return currentBotId;
    return bots.find((bot) => bot.status === "active")?.id ?? currentBotId;
  }, [view, currentBotId]);

  async function act(run: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    try {
      await run();
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function save(definition: Partial<WorkflowDefinition>): Promise<void> {
    if (!editing) return;
    if (editing === "new") await api.workflowCreate(definition);
    else await api.workflowUpdate(editing.id, definition);
    setEditing(null);
    await load();
  }

  async function addTrigger(
    workflowId: string,
    mode: "cron" | "file" | "webhook",
    options?: { cron?: string; path?: string },
  ): Promise<void> {
    const saved = await api.scheduledTaskCreate({
      name: "工作流触发器",
      workflowId,
      ...(mode === "cron"
        ? { repeat: "cron" as const, cron: options?.cron || "0 9 * * 1-5" }
        : {
            repeat: "daily" as const,
            time: "09:00",
            ...(mode === "file"
              ? {
                  trigger: {
                    type: "file" as const,
                    paths: [options?.path ?? ""],
                    debounceMs: 1000,
                  },
                }
              : { trigger: { type: "webhook" as const } }),
          }),
    });
    if (saved.webhookToken) setWebhookToken(saved.webhookToken);
    await load();
  }

  function renderRun(run: WorkflowRunView): ReactNode {
    return (
      <article key={run.id} className="rounded-xl border border-black/[0.06] bg-white px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{run.workflowName}</span>
          <span className="rounded-full bg-black/[0.05] px-2 py-px text-[11.5px] text-zinc-600">
            {RUN_LABELS[run.status]}
          </span>
          <span className="text-[12px] text-zinc-400">{new Date(run.startedAt).toLocaleString("zh-CN")}</span>
        </div>
        {run.error ? <p className="mt-1 text-[12px] text-rose-600">{run.error}</p> : null}
        <ol className="mt-2 space-y-1 border-l border-black/[0.08] pl-3 text-[12px] text-zinc-600">
          {run.stepRecords.map((record) => (
            <li key={record.stepId}>
              {record.label} · {record.status}
              {record.branch ? ` → ${record.branch}` : ""}
              {record.summary ? ` · ${record.summary.slice(0, 80)}` : ""}
            </li>
          ))}
        </ol>
        {run.status === "waiting_approval" && run.pendingApprovalId ? (
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(() => api.resolveApproval(run.pendingApprovalId!, false))}
              className="rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-700 disabled:opacity-40"
            >
              拒绝
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(() => api.resolveApproval(run.pendingApprovalId!, true))}
              className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white disabled:opacity-40"
            >
              批准
            </button>
          </div>
        ) : null}
        {run.status === "running" || run.status === "waiting" || run.status === "waiting_approval" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act(() => api.workflowCancel(run.id))}
            className="mt-2 rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-700 disabled:opacity-40"
          >
            停止
          </button>
        ) : null}
        {run.status === "failed" || run.status === "interrupted" || run.status === "cancelled" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act(() => api.workflowRetry(run.id))}
            className="mt-2 rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-700 disabled:opacity-40"
          >
            重试
          </button>
        ) : null}
      </article>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#fbfbfa]" data-testid="workflows-page">
      <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.06] px-5 py-3.5">
        <button type="button" onClick={onClose} aria-label="关闭 工作流" className="rounded-lg px-2 py-1 text-zinc-500">
          ×
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold text-zinc-900">工作流</h1>
          <p className="truncate text-[12px] text-zinc-500">固定步骤流程：Bot 步骤、条件分支、人工卡点与通知</p>
        </div>
        <button
          type="button"
          data-testid="workflow-back-to-scheduled"
          onClick={onOpenScheduled}
          className="h-9 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 hover:bg-black/[0.09]"
        >
          返回定时任务
        </button>
        <button type="button" onClick={() => void load()} className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-[12px] text-zinc-700">
          刷新
        </button>
        <button
          type="button"
          data-testid="workflow-create"
          onClick={() => setEditing("new")}
          className="rounded-lg bg-zinc-900 px-3 py-2 text-[12px] text-white hover:bg-zinc-700"
        >
          新建工作流
        </button>
      </header>

      {webhookToken ? (
        <div className="mx-5 mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
          Webhook token（仅显示一次）：<code className="font-mono">{webhookToken}</code>
          <button type="button" onClick={() => setWebhookToken(null)} className="ml-2 underline">知道了</button>
        </div>
      ) : null}

      <div className="flex shrink-0 gap-4 border-b border-black/[0.06] px-5">
        {([
          ["definitions", "流程定义"],
          ["runs", "运行记录"],
          ["approvals", `待我审批 (${approvals.length})`],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={
              "border-b-2 py-2.5 text-[13px] transition " +
              (tab === key
                ? "border-zinc-900 font-medium text-zinc-900"
                : "border-transparent text-zinc-500 hover:text-zinc-800")
            }
          >
            {label}
          </button>
        ))}
      </div>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-5">
        {tab === "definitions" ? (
          <section className="mx-auto max-w-4xl space-y-3">
            {(view?.workflows ?? []).length === 0 ? (
              <div className="rounded-2xl border border-dashed border-black/10 bg-white px-4 py-10 text-center">
                <p className="text-[13px] text-zinc-600">还没有工作流</p>
                <p className="mt-1 text-[12px] text-zinc-400">从模板开始，或新建后逐步添加步骤</p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {TEMPLATES.map((template) => (
                    <button
                      key={template.name}
                      type="button"
                      onClick={() => void act(() => api.workflowCreate(templateInput(template, ownerBotId)))}
                      className="rounded-lg border border-black/10 bg-white px-3 py-2 text-[12px] text-zinc-700"
                    >
                      从「{template.name}」开始
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            {(view?.workflows ?? []).map((workflow) => (
              <article key={workflow.id} className="rounded-2xl border border-black/[0.06] bg-white px-4 py-3.5">
                <div className="flex items-center gap-2">
                  <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold">{workflow.name}</h2>
                  <span className="text-[12px] text-zinc-400">{workflow.steps.length} 步</span>
                  <label className="flex items-center gap-1 text-[12px] text-zinc-600">
                    <input
                      type="checkbox"
                      checked={workflow.enabled}
                      onChange={(event) => void act(() => api.workflowSetEnabled(workflow.id, event.target.checked))}
                    />
                    启用
                  </label>
                </div>
                <p className="mt-1 text-[12px] text-zinc-500">
                  所属 Bot：{view?.bots.find((bot) => bot.id === workflow.botId)?.name ?? workflow.botId ?? "当前 Bot"}
                  <span className="mx-1 text-zinc-300">·</span>
                  {workflow.steps.map((step) => step.label || step.id).join(" → ")}
                </p>
                <div className="mt-3 flex justify-end gap-2 text-[12px]">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void act(() => api.workflowRun(workflow.id))}
                    className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-zinc-700 disabled:opacity-40"
                  >
                    立即运行
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditing(workflow)}
                    className="rounded-lg bg-black/[0.05] px-3 py-1.5 text-zinc-700"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm(`删除工作流「${workflow.name}」？`)) {
                        void act(() => api.workflowDelete(workflow.id));
                      }
                    }}
                    className="rounded-lg px-3 py-1.5 text-rose-600 hover:bg-rose-500/10"
                  >
                    删除
                  </button>
                </div>
              </article>
            ))}
          </section>
        ) : (
          <section className="mx-auto max-w-4xl space-y-2">
            {(tab === "approvals" ? approvals : (view?.runs ?? []).map((run) => run)).length === 0 ? (
              <div className="rounded-2xl border border-dashed border-black/10 bg-white px-4 py-12 text-center text-[12px] text-zinc-500">
                {tab === "approvals" ? "没有待审批的运行" : "还没有运行记录"}
              </div>
            ) : (
              (tab === "approvals" ? approvals : (view?.runs ?? [])).map(renderRun)
            )}
          </section>
        )}
      </div>

      {editing ? (
        <WorkflowEditor
          initial={editing}
          bots={view?.bots ?? []}
          triggers={triggers}
          currentBotId={ownerBotId}
          onSave={save}
          onClose={() => setEditing(null)}
          onError={onError}
          onAddTrigger={addTrigger}
        />
      ) : null}
    </div>
  );
}
