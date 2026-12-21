import { randomUUID } from "node:crypto";
import type {
  NotificationChannel,
  NotificationDeliveryView,
  ScheduledTaskRunView,
  StartTurnResult,
} from "@hl/contracts";
import type { ConnectorCallInput, ConnectorLibrary } from "../connector-library.ts";
import { NotificationDispatcher } from "../notifications.ts";
import type { ScheduledTaskRecord, ScheduledTaskStore } from "../scheduled-tasks.ts";
import type { CredentialVault } from "../vault.ts";

type WorkflowNotificationEvent = {
  kind: "workflow.finished" | "approval.requested";
  title: string;
  message: string;
  status?: string;
  workflowName: string;
  stepLabel?: string;
  summary?: string;
  error?: string;
  createdAt: number;
};

/** 工作流与通知桥接需要的 BotManager 能力。 */
interface Ctx {
  scheduledTasks: ScheduledTaskStore;
  connectors: ConnectorLibrary;
  vault: CredentialVault;
  logger?: (event: Record<string, unknown>) => void;
  executeScheduledTask(
    task: ScheduledTaskRecord,
    scheduledAt: number,
    trigger?: ScheduledTaskRunView["trigger"],
    options?: { internal?: boolean; idPrefix?: string },
  ): Promise<ScheduledTaskRunView>;
  startTurn(
    botId: string,
    input: string,
    clientTurnId: string,
    options?: { internal?: boolean },
  ): Promise<StartTurnResult>;
}

const notificationDispatcher = new NotificationDispatcher();

async function callConnector(
  ctx: Ctx,
  input: ConnectorCallInput,
): Promise<{ ok: boolean; error?: { message: string } }> {
  return await ctx.connectors.call(input);
}

async function resolveSecret(ctx: Ctx, ref: string): Promise<string | null> {
  const value = await ctx.vault.resolve(ref);
  if (value === null) return null;
  const itemId = ref.startsWith("vault://") ? ref.slice("vault://".length).split("/")[0] ?? "" : "";
  if (itemId) {
    await ctx.vault
      .recordUse({ itemId, botId: "automation", purpose: "notification" })
      .catch(() => undefined);
  }
  return value;
}

async function startSkill(ctx: Ctx, botId: string, prompt: string): Promise<unknown> {
  return await ctx.startTurn(botId, prompt, "notify-" + randomUUID(), { internal: true });
}

export const workflowGlue = {
  async patchScheduledRun(
    this: Ctx,
    taskId: string,
    runId: string,
    patch: Partial<ScheduledTaskRunView>,
  ): Promise<ScheduledTaskRunView | null> {
    return await this.scheduledTasks.patchRun(taskId, runId, patch);
  },

  /** 工作流 agent 步骤复用定时任务的 Bot 执行路径，但不写定时任务运行记录。 */
  async runWorkflowAgent(
    this: Ctx,
    botId: string,
    prompt: string,
    stepId: string,
  ): Promise<{ status: "succeeded" | "failed"; summary?: string; error?: string }> {
    const now = Date.now();
    const task: ScheduledTaskRecord = {
      id: "wf-" + stepId,
      name: "工作流步骤",
      prompt,
      botId,
      repeat: "once",
      time: "00:00",
      enabled: true,
      nextRunAt: 0,
      createdAt: now,
      updatedAt: now,
      runs: [],
    };
    const result = await this.executeScheduledTask(task, now, undefined, {
      internal: true,
      idPrefix: "wf",
    });
    return {
      status: result.status === "succeeded" ? "succeeded" : "failed",
      summary: result.summary,
      error: result.error,
    };
  },

  async dispatchWorkflowNotification(
    this: Ctx,
    event: WorkflowNotificationEvent,
    channels: NotificationChannel[] | undefined,
  ): Promise<NotificationDeliveryView[]> {
    return await notificationDispatcher.dispatch(event, channels, {
      callConnector: (input) => callConnector(this, input),
      resolveSecret: (ref) => resolveSecret(this, ref),
      startSkill: (botId, prompt) => startSkill(this, botId, prompt),
      logger: this.logger,
    });
  },

  /** 通知通道的执行边界：连接器调用、保险库解析与技能触发都从这里进入。 */
  async notificationCallConnector(
    this: Ctx,
    input: ConnectorCallInput,
  ): Promise<{ ok: boolean; error?: { message: string } }> {
    return await callConnector(this, input);
  },

  async notificationResolveSecret(this: Ctx, ref: string): Promise<string | null> {
    return await resolveSecret(this, ref);
  },

  async notificationStartSkill(this: Ctx, botId: string, prompt: string): Promise<unknown> {
    return await startSkill(this, botId, prompt);
  },
};

export type WorkflowGlue = {
  [K in keyof typeof workflowGlue]: (
    ...args: Parameters<(typeof workflowGlue)[K]>
  ) => ReturnType<(typeof workflowGlue)[K]>;
};
