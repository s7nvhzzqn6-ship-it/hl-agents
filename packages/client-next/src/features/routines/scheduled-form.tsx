import { useEffect, useState } from "react";
import type {
  NotificationChannel,
  ScheduleRepeat,
  ScheduledTaskInput,
  ScheduledTaskView,
  TaskTrigger,
  WorkflowDefinition,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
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

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WATCH_EVENTS = ["add", "change", "unlink"] as const;

export interface ScheduledBotChoice {
  id: string;
  name: string;
  status: string;
}

type TriggerMode = "schedule" | "file" | "webhook";
type EventKind = (typeof WATCH_EVENTS)[number];

function initialBotId(task: ScheduledTaskView | null, bots: ScheduledBotChoice[], activeBotId: string | null): string {
  const activeBots = bots.filter((bot) => bot.status === "active");
  return (
    (task?.botId && bots.some((bot) => bot.id === task.botId) ? task.botId : null) ??
    (activeBotId && bots.some((bot) => bot.id === activeBotId) ? activeBotId : null) ??
    activeBots[0]?.id ??
    bots[0]?.id ??
    activeBotId ??
    ""
  );
}

export function ScheduledTaskFormModal({
  task,
  bots,
  workflows,
  activeBotId,
  saving,
  onClose,
  onSave,
}: {
  task: ScheduledTaskView | null;
  bots: ScheduledBotChoice[];
  workflows: WorkflowDefinition[];
  activeBotId: string | null;
  saving: boolean;
  onClose: () => void;
  onSave: (input: ScheduledTaskInput) => Promise<void>;
}) {
  const [name, setName] = useState(task?.name ?? "");
  const [targetMode, setTargetMode] = useState<"prompt" | "workflow">(
    task?.workflowId ? "workflow" : bots.length === 0 && workflows.length > 0 ? "workflow" : "prompt",
  );
  const [workflowId, setWorkflowId] = useState(task?.workflowId ?? workflows[0]?.id ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [botId, setBotId] = useState(() => initialBotId(task, bots, activeBotId));
  const [repeat, setRepeat] = useState<ScheduleRepeat>(task?.repeat ?? "daily");
  const [time, setTime] = useState(task?.time ?? "09:00");
  const [cron, setCron] = useState(task?.cron ?? "0 9 * * 1-5");
  const [weekday, setWeekday] = useState(task?.weekday ?? 1);
  const [endDate, setEndDate] = useState(task?.endDate ?? "");
  const [triggerMode, setTriggerMode] = useState<TriggerMode>(task?.trigger?.type ?? "schedule");
  const [watchPaths, setWatchPaths] = useState(
    task?.trigger?.type === "file" ? task.trigger.paths.join("\n") : "",
  );
  const [watchEvents, setWatchEvents] = useState<EventKind[]>(
    task?.trigger?.type === "file" ? (task.trigger.events ?? ["add", "change"]) : ["add", "change"],
  );
  const [debounceMs, setDebounceMs] = useState(
    task?.trigger?.type === "file" ? String(task.trigger.debounceMs ?? 1000) : "1000",
  );
  const [webhookDescription, setWebhookDescription] = useState(
    task?.trigger?.type === "webhook" ? (task.trigger.description ?? "") : "",
  );
  const [channels, setChannels] = useState<NotificationChannel[]>(task?.notifications ?? []);
  const [silent, setSilent] = useState(task?.silent ?? false);
  const [connectorId, setConnectorId] = useState("");
  const [connectorTool, setConnectorTool] = useState("");
  const [connectorMessage, setConnectorMessage] = useState(
    "{{task.name}} {{run.status}}：{{run.summary}}",
  );
  const [preview, setPreview] = useState<number[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const targetBotId = botId || activeBotId || "";
  const valid =
    name.trim().length > 0 &&
    (targetMode === "workflow"
      ? Boolean(workflowId)
      : prompt.trim().length > 0 && Boolean(targetBotId)) &&
    (triggerMode === "schedule"
      ? repeat === "cron"
        ? cron.trim().length > 0
        : time.trim().length > 0
      : triggerMode === "file"
        ? watchPaths.trim().length > 0
        : true);

  useEffect(() => {
    if (triggerMode !== "schedule") {
      setPreview([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .scheduledTaskPreview({
          repeat,
          ...(repeat === "cron" ? { cron: cron.trim() } : { time, ...(repeat === "weekly" ? { weekday } : {}) }),
          ...(endDate.trim() ? { endDate: endDate.trim() } : {}),
        })
        .then((result) => {
          if (!cancelled) setPreview(Array.isArray(result.nextRunAt) ? result.nextRunAt : []);
        })
        .catch(() => {
          if (!cancelled) setPreview([]);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [triggerMode, repeat, time, cron, weekday, endDate]);

  function toggleWatchEvent(event: EventKind): void {
    setWatchEvents((current) =>
      current.includes(event) ? current.filter((value) => value !== event) : [...current, event],
    );
  }

  async function submit(): Promise<void> {
    if (!valid || saving) return;
    setFormError(null);
    let trigger: TaskTrigger | null = null;
    if (triggerMode === "file") {
      trigger = {
        type: "file",
        paths: watchPaths
          .split(/[\n,]/)
          .map((value) => value.trim())
          .filter(Boolean),
        events: watchEvents.length > 0 ? watchEvents : ["change"],
        debounceMs: Math.max(0, Number(debounceMs) || 0),
      };
    } else if (triggerMode === "webhook") {
      trigger = {
        type: "webhook",
        ...(webhookDescription.trim() ? { description: webhookDescription.trim() } : {}),
      };
    }
    const schedule =
      triggerMode === "schedule"
        ? repeat === "cron"
          ? { cron: cron.trim() }
          : { time, ...(repeat === "weekly" ? { weekday } : {}) }
        : {};
    const input: ScheduledTaskInput = {
      name: name.trim(),
      ...(targetMode === "workflow"
        ? { workflowId }
        : { prompt: prompt.trim(), botId: targetBotId }),
      repeat,
      ...schedule,
      ...(triggerMode === "schedule" && endDate.trim() ? { endDate: endDate.trim() } : {}),
      trigger,
      notifications: channels,
      silent,
    };
    try {
      await onSave(input);
    } catch (error) {
      setFormError(errorMessage(error));
    }
  }

  const botChoices = bots.length > 0 ? bots : [];

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={task ? "编辑定时任务" : "新建定时任务"}
      description="到点后自动执行；支持定时、文件变化与 Webhook 触发。时间使用本地时区。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!valid}
            onClick={() => void submit()}
            data-testid="scheduled-task-save"
          >
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        {formError ? <ErrorState title="保存失败" message={formError} /> : null}
        <div>
          <FieldLabel htmlFor="scheduled-task-name">任务名称</FieldLabel>
          <Input
            id="scheduled-task-name"
            data-testid="scheduled-task-name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：看看今日股票"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="scheduled-task-target">执行内容</FieldLabel>
            <Select
              id="scheduled-task-target"
              value={targetMode}
              onChange={(event) => setTargetMode(event.target.value === "workflow" ? "workflow" : "prompt")}
            >
              <option value="prompt">Bot 指令</option>
              <option value="workflow">工作流</option>
            </Select>
          </div>
          {targetMode === "workflow" ? (
            <div>
              <FieldLabel htmlFor="scheduled-task-workflow">选择工作流</FieldLabel>
              <Select
                id="scheduled-task-workflow"
                value={workflowId}
                onChange={(event) => setWorkflowId(event.target.value)}
                disabled={workflows.length === 0}
              >
                {workflows.length === 0 ? <option value="">暂无工作流</option> : null}
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflow.name}
                  </option>
                ))}
              </Select>
            </div>
          ) : botChoices.length > 0 ? (
            <div>
              <FieldLabel htmlFor="scheduled-task-bot">执行 Bot</FieldLabel>
              <Select
                id="scheduled-task-bot"
                value={botId}
                onChange={(event) => setBotId(event.target.value)}
              >
                {botChoices.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}（{bot.id}）
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <div className="self-end text-[12px] text-[var(--text-3)]">
              没有可用的 Bot，请先创建或启用 Bot。
            </div>
          )}
        </div>

        {targetMode === "prompt" ? (
          <div>
            <FieldLabel htmlFor="scheduled-task-prompt">定时指令</FieldLabel>
            <Textarea
              id="scheduled-task-prompt"
              data-testid="scheduled-task-prompt"
              value={prompt}
              maxLength={2000}
              rows={5}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="到点后发给 Bot 的指令…"
            />
            <div className="mt-1 text-right text-[11px] text-[var(--text-3)]">{prompt.length}/2000</div>
          </div>
        ) : (
          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-2)]">
            将触发所选工作流；运行记录可在工作流页面查看。
          </div>
        )}

        <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--hairline)] px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">静默运行</div>
            <div className="mt-0.5 text-[11.5px] leading-5 text-[var(--text-3)]">
              结果只写入运行记录，不显示在任何对话窗口；适合定期巡检类任务。
            </div>
          </div>
          <Switch
            checked={silent}
            onCheckedChange={setSilent}
            aria-label="静默运行"
          />
        </div>

        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--text-1)]">通知通道</span>
            <div className="flex flex-wrap gap-1.5">
              <Button
                size="xs"
                variant="secondary"
                onClick={() =>
                  setChannels((current) =>
                    current.some((channel) => channel.type === "desktop")
                      ? current
                      : [...current, { type: "desktop" }],
                  )
                }
              >
                + 桌面通知
              </Button>
              <Button
                size="xs"
                variant="secondary"
                disabled={!connectorId.trim() || !connectorTool.trim()}
                onClick={() =>
                  setChannels((current) => [
                    ...current,
                    {
                      type: "connector",
                      connectorId: connectorId.trim(),
                      tool: connectorTool.trim(),
                      messageTemplate: connectorMessage,
                    },
                  ])
                }
              >
                + 连接器推送
              </Button>
            </div>
          </div>
          {channels.length === 0 ? (
            <p className="text-[11.5px] text-[var(--text-3)]">未配置时只保留应用内运行记录。</p>
          ) : (
            <ul className="space-y-1.5">
              {channels.map((channel, index) => (
                <li
                  key={`${channel.type}-${index}`}
                  className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1.5 text-[12px]"
                >
                  <span className="min-w-0 flex-1 truncate text-[var(--text-2)]">
                    {channel.type === "desktop"
                      ? "桌面系统通知"
                      : channel.type === "connector"
                        ? `连接器 ${channel.connectorId} · ${channel.tool}`
                        : `技能 ${channel.botId} · ${channel.skillName}`}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setChannels((current) => current.filter((_, i) => i !== index))}
                  >
                    移除
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input
              value={connectorId}
              aria-label="连接器 id"
              onChange={(event) => setConnectorId(event.target.value)}
              placeholder="连接器 id"
            />
            <Input
              value={connectorTool}
              aria-label="工具名"
              onChange={(event) => setConnectorTool(event.target.value)}
              placeholder="工具名"
            />
            <Input
              value={connectorMessage}
              aria-label="消息模板"
              onChange={(event) => setConnectorMessage(event.target.value)}
              placeholder="消息模板"
            />
          </div>
          <p className="mt-1.5 text-[11px] leading-4 text-[var(--text-3)]">
            支持变量：{"{{task.name}}"}、{"{{run.status}}"}、{"{{run.summary}}"}、{"{{run.error}}"}；密钥请存到保险库并在连接器通道的 secrets 中声明。
          </p>
        </div>

        <div>
          <FieldLabel htmlFor="scheduled-task-trigger-mode">触发方式</FieldLabel>
          <Select
            id="scheduled-task-trigger-mode"
            data-testid="scheduled-task-trigger-mode"
            value={triggerMode}
            onChange={(event) => setTriggerMode(event.target.value as TriggerMode)}
          >
            <option value="schedule">定时触发</option>
            <option value="file">文件变化</option>
            <option value="webhook">Webhook</option>
          </Select>
        </div>

        {triggerMode === "schedule" ? (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <FieldLabel htmlFor="scheduled-task-repeat">重复</FieldLabel>
                <Select
                  id="scheduled-task-repeat"
                  value={repeat}
                  onChange={(event) => setRepeat(event.target.value as ScheduleRepeat)}
                >
                  <option value="once">一次</option>
                  <option value="daily">每天</option>
                  <option value="weekly">每周</option>
                  <option value="cron">Cron 表达式</option>
                </Select>
              </div>
              {repeat === "cron" ? (
                <div className="sm:col-span-2">
                  <FieldLabel htmlFor="scheduled-task-cron">Cron 表达式（分 时 日 月 周）</FieldLabel>
                  <Input
                    id="scheduled-task-cron"
                    data-testid="scheduled-task-cron"
                    value={cron}
                    onChange={(event) => setCron(event.target.value)}
                    placeholder="0 9 * * 1-5"
                    className="font-mono"
                  />
                </div>
              ) : (
                <div>
                  <FieldLabel htmlFor="scheduled-task-time">时间</FieldLabel>
                  <Input
                    id="scheduled-task-time"
                    type="time"
                    value={time}
                    onChange={(event) => setTime(event.target.value)}
                  />
                </div>
              )}
              {repeat === "weekly" ? (
                <div>
                  <FieldLabel htmlFor="scheduled-task-weekday">星期</FieldLabel>
                  <Select
                    id="scheduled-task-weekday"
                    value={weekday}
                    onChange={(event) => setWeekday(Number(event.target.value))}
                  >
                    {WEEKDAYS.map((label, index) => (
                      <option key={label} value={index}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </div>
              ) : null}
              <div>
                <FieldLabel htmlFor="scheduled-task-end-date">有效期至（可选）</FieldLabel>
                <Input
                  id="scheduled-task-end-date"
                  type="date"
                  value={endDate}
                  onChange={(event) => setEndDate(event.target.value)}
                />
              </div>
            </div>
            {preview.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-[11.5px] text-[var(--text-2)]">
                <span className="text-[var(--text-3)]">接下来：</span>
                {preview.slice(0, 3).map((at) => (
                  <Badge key={at} tone="outline">
                    {formatDateTime(at)}
                  </Badge>
                ))}
              </div>
            ) : null}
          </>
        ) : null}

        {triggerMode === "file" ? (
          <div className="space-y-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <div>
              <FieldLabel htmlFor="scheduled-task-watch-paths">监视路径（绝对路径，每行一个）</FieldLabel>
              <Textarea
                id="scheduled-task-watch-paths"
                data-testid="scheduled-task-watch-paths"
                rows={3}
                value={watchPaths}
                onChange={(event) => setWatchPaths(event.target.value)}
                placeholder={"D:\\work\\reports"}
                className="font-mono text-[12px]"
              />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[12px] text-[var(--text-2)]">
              {WATCH_EVENTS.map((event) => (
                <label key={event} className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={watchEvents.includes(event)}
                    onChange={() => toggleWatchEvent(event)}
                  />
                  {event}
                </label>
              ))}
              <label className="inline-flex items-center gap-1.5">
                防抖（毫秒）
                <Input
                  type="number"
                  min={0}
                  max={60000}
                  value={debounceMs}
                  onChange={(event) => setDebounceMs(event.target.value)}
                  className="h-8 w-24"
                />
              </label>
            </div>
            <p className="text-[11px] leading-4 text-[var(--text-3)]">
              路径需在 Bot 工作区内；Windows/macOS 支持目录递归，Linux 仅监视指定目录本身。
            </p>
          </div>
        ) : null}

        {triggerMode === "webhook" ? (
          <div>
            <FieldLabel htmlFor="scheduled-task-webhook-desc">备注（可选）</FieldLabel>
            <Input
              id="scheduled-task-webhook-desc"
              value={webhookDescription}
              onChange={(event) => setWebhookDescription(event.target.value)}
              maxLength={120}
              placeholder="例如：邮件自动化转发"
            />
            <p className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
              保存后会得到一次性 Webhook 地址与令牌，可在任务卡片中轮换令牌。
            </p>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
