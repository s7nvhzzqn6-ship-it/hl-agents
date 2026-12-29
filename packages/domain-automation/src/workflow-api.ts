import { randomUUID } from "node:crypto";
import { Cron } from "croner";
import type { BotOptionView, HostEvent, NotificationChannel, NotificationDeliveryView, ScheduledTaskRunView, WorkflowDefinition, WorkflowRunView, WorkflowStep, WorkflowStepRecord, WorkflowsView } from "@hl/contracts";
import { isLegalWorkflowTransition } from "@hl/orchestration";
import { HttpError } from "@hl/contracts";
import { WorkflowError, WorkflowStore, workflowOwnerId } from "./workflows.ts";
import { evaluateWorkflowExpression } from "./workflow-expression.ts";

const MAX_STEPS_PER_RUN = 50;

interface AgentResult {
  status: "succeeded" | "failed";
  summary?: string;
  error?: string;
  output?: unknown;
}

interface Ctx {
  workflows: WorkflowStore;
  workspace: string;
  workflowActiveRuns: Set<string>;
  runWorkflowForTrigger(
    workflowId: string,
    trigger?: ScheduledTaskRunView["trigger"],
    source?: { taskId: string; runId: string },
  ): Promise<string>;
  continueWorkflowRun(runId: string): Promise<WorkflowRunView | null>;
  resumeWaitStep(runId: string): Promise<WorkflowRunView | null>;
  patchScheduledRun(
    taskId: string,
    runId: string,
    patch: Partial<ScheduledTaskRunView>,
  ): Promise<ScheduledTaskRunView | null>;
  runWorkflowAgent(botId: string, prompt: string, stepId: string): Promise<AgentResult>;
  /** 持久化人工卡点：首次创建/恢复待审批记录；返回当前状态（pending 表示等待用户）。 */
  ensureWorkflowApproval(input: {
    id: string;
    runId: string;
    stepId: string;
    botId: string;
    title: string;
    context: string;
    timeoutMs: number;
  }): Promise<"pending" | "approved" | "rejected" | "expired">;
  dispatchWorkflowNotification(
    event: {
      kind: "workflow.finished" | "approval.requested";
      title: string;
      message: string;
      status?: string;
      workflowName: string;
      stepLabel?: string;
      summary?: string;
      error?: string;
      createdAt: number;
    },
    channels: NotificationChannel[] | undefined,
  ): Promise<NotificationDeliveryView[]>;
  scheduledTaskBots(): Promise<BotOptionView[]>;
  broadcastHost(event: HostEvent): void;
  logger?: (event: Record<string, unknown>) => void;
}

function httpWorkflowError(error: unknown): never {
  if (error instanceof WorkflowError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

function stepLabel(step: WorkflowStep): string {
  return step.label || step.id;
}

function withRecord(
  run: WorkflowRunView,
  step: WorkflowStep,
  patch: Partial<WorkflowStepRecord>,
): WorkflowStepRecord[] {
  const record: WorkflowStepRecord = {
    stepId: step.id,
    label: stepLabel(step),
    status: "running",
    startedAt: Date.now(),
    ...patch,
  };
  const index = run.stepRecords.findIndex((entry) => entry.stepId === step.id);
  const records = [...run.stepRecords];
  if (index >= 0) records[index] = { ...records[index]!, ...record };
  else records.push(record);
  return records;
}

function waitDuration(step: Extract<WorkflowStep, { type: "wait" }>): number {
  if (typeof step.durationMs === "number") {
    return Math.min(Math.max(step.durationMs, 100), 2_147_000_000);
  }
  if (step.untilCron) {
    try {
      const next = new Cron(step.untilCron, { paused: true }).nextRun();
      if (next) return Math.min(Math.max(next.getTime() - Date.now(), 100), 2_147_000_000);
    } catch {
      // 非法表达式直接按短等待处理，引擎不会永久挂起
    }
  }
  return 60_000;
}

/** 工作流：步骤拓扑固定，宿主驱动执行；Bot 只参与 agent 步骤。 */
export const workflowApi = {
  workflowHttpError(this: Ctx, error: unknown): never {
    httpWorkflowError(error);
  },

  async runWorkflow(
    this: Ctx,
    workflowId: string,
    trigger?: ScheduledTaskRunView["trigger"],
    source?: { taskId: string; runId: string },
  ): Promise<string> {
    return await this.runWorkflowForTrigger(workflowId, trigger, source);
  },

  async workflowsView(this: Ctx, botId?: string): Promise<WorkflowsView> {
    const view = await this.workflows.view(await this.scheduledTaskBots());
    if (!botId) return { ...view, workspace: this.workspace };
    const workflows = view.workflows.filter((entry) => workflowOwnerId(entry) === botId);
    const ownedIds = new Set(workflows.map((entry) => entry.id));
    return {
      ...view,
      workflows,
      runs: view.runs.filter((run) => ownedIds.has(run.workflowId)),
      workspace: this.workspace,
    };
  },

  async createWorkflow(this: Ctx, raw: unknown): Promise<WorkflowDefinition> {
    try {
      const definition = await this.workflows.saveWorkflow(raw);
      this.broadcastHost({ type: "workflow.changed", id: definition.id, action: "created" });
      return definition;
    } catch (error) {
      httpWorkflowError(error);
    }
  },

  async updateWorkflow(this: Ctx, id: string, patch: unknown): Promise<WorkflowDefinition> {
    const existing = await this.workflows.getWorkflow(id);
    if (!existing) throw new HttpError(404, "WORKFLOW_NOT_FOUND", "workflow not found");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new HttpError(422, "WORKFLOW_INVALID", "patch must be an object");
    }
    try {
      const definition = await this.workflows.saveWorkflow({ ...existing, ...(patch as object), id });
      this.broadcastHost({ type: "workflow.changed", id, action: "updated" });
      return definition;
    } catch (error) {
      httpWorkflowError(error);
    }
  },

  async deleteWorkflow(this: Ctx, id: string): Promise<void> {
    if (!(await this.workflows.removeWorkflow(id))) {
      throw new HttpError(404, "WORKFLOW_NOT_FOUND", "workflow not found");
    }
    this.broadcastHost({ type: "workflow.changed", id, action: "deleted" });
  },

  async setWorkflowEnabled(this: Ctx, id: string, enabled: boolean): Promise<WorkflowDefinition> {
    const definition = await this.workflows.setWorkflowEnabled(id, enabled);
    if (!definition) throw new HttpError(404, "WORKFLOW_NOT_FOUND", "workflow not found");
    this.broadcastHost({ type: "workflow.changed", id, action: "toggled" });
    return definition;
  },

  async runWorkflowForTrigger(
    this: Ctx,
    workflowId: string,
    trigger?: ScheduledTaskRunView["trigger"],
    source?: { taskId: string; runId: string },
  ): Promise<string> {
    const definition = await this.workflows.getWorkflow(workflowId);
    if (!definition) throw new HttpError(404, "WORKFLOW_NOT_FOUND", "workflow not found");
    const now = Date.now();
    const run: WorkflowRunView = {
      id: "wfr-" + randomUUID(),
      workflowId: definition.id,
      workflowName: definition.name,
      definitionSnapshot: structuredClone(definition),
      status: "running",
      stepRecords: [],
      context: {
        event: trigger ? { kind: trigger.kind, summary: trigger.summary } : {},
        vars: {},
        ...(source ? { automation: source } : {}),
      },
      startedAt: now,
      ...(trigger ? { trigger: { kind: trigger.kind, summary: trigger.summary, at: trigger.at } } : {}),
    };
    await this.workflows.createRun(run);
    this.broadcastHost({ type: "workflow.changed", id: definition.id, runId: run.id, action: "run.started" });
    void this.continueWorkflowRun(run.id).catch((error) => {
      this.logger?.({
        event: "web.workflow.run.error",
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
      void this.workflows.patchRun(run.id, {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        endedAt: Date.now(),
      });
    });
    return run.id;
  },

  /** 从当前步骤继续跑；重启后由 recoverWorkflowRuns 重新调度。 */
  async continueWorkflowRun(this: Ctx, runId: string): Promise<WorkflowRunView | null> {
    if (this.workflowActiveRuns.has(runId)) return null;
    this.workflowActiveRuns.add(runId);
    try {
      let run = await this.workflows.getRun(runId);
      if (!run || (run.status !== "running" && run.status !== "waiting_approval")) return run;
      // 状态机校验：入口状态必须是可继续运行的状态（铺路，仅校验不阻断）
      if (!isLegalWorkflowTransition(run.status, "RECOVERED") && run.status !== "running") {
        this.logger?.({ event: "workflow.fsm.illegal_entry", runId, status: run.status });
      }
      // 重启/确认后从等待审批恢复：沿用原审批 id；审批步骤会读取已落盘的裁决或重新挂起等待。
      if (run.status === "waiting_approval") {
        run = (await this.workflows.patchRun(runId, { status: "running" }))!;
      }
      const steps = run.definitionSnapshot.steps;
      let stepId = run.currentStepId ?? steps[0]?.id ?? "";
      let executed = 0;

      while (run.status === "running" && stepId && executed < MAX_STEPS_PER_RUN) {
        const step = steps.find((entry) => entry.id === stepId);
        if (!step) {
          run = (await this.workflows.patchRun(runId, {
            status: "failed",
            error: "STEP_NOT_FOUND",
            endedAt: Date.now(),
          }))!;
          break;
        }
        executed += 1;
        const recordPatch: Partial<WorkflowStepRecord> = { status: "running", startedAt: Date.now() };
        const records = withRecord(run, step, recordPatch);
        run = (await this.workflows.patchRun(runId, { currentStepId: step.id, stepRecords: records }))!;
        this.broadcastHost({
          type: "workflow.changed",
          id: run.workflowId,
          runId,
          action: "step.started",
        });

        let next: string | null = null;
        if (step.type === "agent") {
          const result = await this.runWorkflowAgent(step.botId, step.prompt, step.id);
          const context = {
            ...run.context,
            steps: {
              ...((run.context.steps as Record<string, unknown>) ?? {}),
              [step.id]: { status: result.status, summary: result.summary ?? "", output: result.output },
            },
            vars: {
              ...((run.context.vars as Record<string, unknown>) ?? {}),
              ...(step.outputKey ? { [step.outputKey]: result.output } : {}),
            },
          };
          run = (await this.workflows.patchRun(runId, {
            context,
            stepRecords: withRecord(run, step, {
              status: result.status,
              summary: result.summary,
              error: result.error,
              endedAt: Date.now(),
            }),
          }))!;
          if (result.status === "failed") {
            run = (await this.workflows.patchRun(runId, {
              status: "failed",
              error: result.error ?? "AGENT_STEP_FAILED",
              endedAt: Date.now(),
            }))!;
            break;
          }
          next = steps[steps.findIndex((entry) => entry.id === step.id) + 1]?.id ?? null;
        } else if (step.type === "condition") {
          let branch: string;
          try {
            branch = evaluateWorkflowExpression(step.expression, {
              steps: (run.context.steps as WorkflowExpressionSteps) ?? {},
              event: (run.context.event as Record<string, unknown>) ?? {},
              vars: (run.context.vars as Record<string, unknown>) ?? {},
            })
              ? step.onTrue
              : step.onFalse;
          } catch (error) {
            run = (await this.workflows.patchRun(runId, {
              status: "failed",
              error: "INVALID_EXPRESSION: " + (error instanceof Error ? error.message : String(error)),
              endedAt: Date.now(),
              stepRecords: withRecord(run, step, {
                status: "failed",
                error: "INVALID_EXPRESSION",
                endedAt: Date.now(),
              }),
            }))!;
            break;
          }
          run = (await this.workflows.patchRun(runId, {
            stepRecords: withRecord(run, step, { status: "succeeded", branch, endedAt: Date.now() }),
          }))!;
          next = branch;
        } else if (step.type === "approval") {
          const existingRecord = run.stepRecords.find((entry) => entry.stepId === step.id);
          const approvalId = run.pendingApprovalId ?? existingRecord?.approvalId ?? "wfa-" + randomUUID();
          const persistedDecisions = (run.context.approvals as Record<string, { decision?: string; expired?: boolean }> | undefined) ?? {};
          const persisted = persistedDecisions[approvalId]?.decision;
          let decision: "approved" | "rejected" | "pending" = persisted === "approved" ? "approved" : persisted === "rejected" ? "rejected" : "pending";
          if (decision === "pending") {
            // 先落盘 waiting_approval + 审批记录，再退出执行循环：不再在内存里 await 用户点击。
            if (run.status !== "waiting_approval" || run.pendingApprovalId !== approvalId) {
              run = (await this.workflows.patchRun(runId, {
                status: "waiting_approval",
                pendingApprovalId: approvalId,
                stepRecords: withRecord(run, step, {
                  status: "waiting_approval",
                  approvalId,
                  summary: step.title,
                }),
              }))!;
              this.broadcastHost({
                type: "workflow.changed",
                id: run.workflowId,
                runId,
                action: "approval.requested",
              });
            }
            const status = await this.ensureWorkflowApproval({
              id: approvalId,
              runId,
              stepId: step.id,
              botId: workflowOwnerId(run.definitionSnapshot) ?? "automation",
              title: step.title,
              context: JSON.stringify(run.context).slice(0, 4_000),
              timeoutMs: step.timeoutMs ?? 24 * 60 * 60 * 1000,
            });
            if (status === "pending") {
              // 等用户确认：释放 workflowActiveRuns，确认/超时后由审批中心调用 continueWorkflowRun 恢复。
              return run;
            }
            decision = status === "approved" ? "approved" : "rejected";
            // 审批中心可能刚把裁决写入运行上下文（重启恢复/竞态）：重新读取 run 再继续。
            const refreshedRun = await this.workflows.getRun(runId);
            if (!refreshedRun || refreshedRun.status === "cancelled") return refreshedRun;
            run = refreshedRun;
          }
          if (decision === "approved") {
            run = (await this.workflows.patchRun(runId, {
              status: "running",
              pendingApprovalId: undefined,
              stepRecords: withRecord(run, step, { status: "succeeded", endedAt: Date.now() }),
            }))!;
            next = steps[steps.findIndex((entry) => entry.id === step.id) + 1]?.id ?? null;
          } else if (step.onReject === "abort") {
            run = (await this.workflows.patchRun(runId, {
              status: "cancelled",
              pendingApprovalId: undefined,
              error: "APPROVAL_REJECTED",
              endedAt: Date.now(),
              stepRecords: withRecord(run, step, { status: "failed", endedAt: Date.now() }),
            }))!;
            break;
          } else {
            run = (await this.workflows.patchRun(runId, {
              status: "running",
              pendingApprovalId: undefined,
              stepRecords: withRecord(run, step, { status: "skipped", endedAt: Date.now(), branch: step.onReject }),
            }))!;
            next = step.onReject;
          }
        } else if (step.type === "notify") {
          const deliveries = await this.dispatchWorkflowNotification(
            {
              kind: "workflow.finished",
              title: stepLabel(step),
              message: step.message,
              workflowName: run.workflowName,
              stepLabel: stepLabel(step),
              createdAt: Date.now(),
            },
            step.channels,
          );
          const failedChannels = deliveries.filter((entry) => !entry.ok);
          run = (await this.workflows.patchRun(runId, {
            context: { ...run.context, notifications: deliveries },
            stepRecords: withRecord(run, step, {
              status: "succeeded",
              summary: failedChannels.length
                ? `通知部分失败：${failedChannels.map((entry) => entry.channel).join(", ")}`
                : step.message.slice(0, 500),
              endedAt: Date.now(),
            }),
          }))!;
          next = steps[steps.findIndex((entry) => entry.id === step.id) + 1]?.id ?? null;
        } else {
          const delay = waitDuration(step);
          run = (await this.workflows.patchRun(runId, {
            status: "waiting",
            resumeAt: Date.now() + delay,
            stepRecords: withRecord(run, step, { status: "waiting", summary: "等待中" }),
          }))!;
          const timer = setTimeout(() => {
            void this.resumeWaitStep(runId).catch(() => undefined);
          }, delay);
          timer.unref?.();
          return run;
        }
        stepId = next ?? "";
      }

      if (run.status === "running" && stepId && executed >= MAX_STEPS_PER_RUN) {
        run = (await this.workflows.patchRun(runId, {
          status: "failed",
          error: "STEP_BUDGET_EXCEEDED",
          endedAt: Date.now(),
        }))!;
      } else if (run.status === "running") {
        run = (await this.workflows.patchRun(runId, {
          status: "succeeded",
          currentStepId: undefined,
          endedAt: Date.now(),
        }))!;
      }
      if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") {
        const automation = run.context.automation as { taskId: string; runId: string } | undefined;
        if (automation) {
          await this.patchScheduledRun(automation.taskId, automation.runId, {
            status: run.status === "succeeded" ? "succeeded" : "failed",
            summary: run.status === "succeeded" ? "工作流已完成：" + run.id : run.error ?? "工作流失败",
            error: run.status === "succeeded" ? undefined : run.error ?? "WORKFLOW_FAILED",
          });
        }
        this.broadcastHost({
          type: "workflow.changed",
          id: run.workflowId,
          runId,
          action: "run.finished",
        });
        void this.dispatchWorkflowNotification(
          {
            kind: "workflow.finished",
            title: `${run.workflowName} ${run.status}`,
            message: run.error ?? "工作流已结束",
            status: run.status,
            workflowName: run.workflowName,
            summary: run.error,
            error: run.error,
            createdAt: Date.now(),
          },
          run.definitionSnapshot.notifications,
        ).catch(() => undefined);
      }
      return run;
    } finally {
      this.workflowActiveRuns.delete(runId);
    }
  },

  /** 等待到期后跳过等待步骤本身，直接从下一步继续。 */
  async resumeWaitStep(this: Ctx, runId: string): Promise<WorkflowRunView | null> {
    const run = await this.workflows.getRun(runId);
    if (!run || run.status !== "waiting") return run;
    if ((run.resumeAt ?? 0) > Date.now() + 1_000) return run;
    const steps = run.definitionSnapshot.steps;
    const index = steps.findIndex((step) => step.id === run.currentStepId);
    const nextId = index >= 0 ? (steps[index + 1]?.id ?? "") : "";
    const stepRecords = run.stepRecords.map((record) =>
      record.stepId === run.currentStepId
        ? { ...record, status: "succeeded" as const, endedAt: Date.now() }
        : record,
    );
    const resumed = await this.workflows.patchRun(runId, {
      status: "running",
      currentStepId: nextId,
      resumeAt: undefined,
      stepRecords,
    });
    if (!resumed) return null;
    return await this.continueWorkflowRun(runId);
  },

  /** 重启后恢复：待审批运行重新挂起或按已落盘裁决继续；已到期的等待步骤继续推进。 */
  async recoverWorkflowRuns(this: Ctx): Promise<void> {
    const runs = await this.workflows.listRuns();
    for (const run of runs) {
      if (run.status === "waiting_approval" && run.pendingApprovalId) {
        void this.continueWorkflowRun(run.id).catch(() => undefined);
      } else if (run.status === "waiting" && (run.resumeAt ?? 0) <= Date.now()) {
        void this.resumeWaitStep(run.id).catch(() => undefined);
      }
    }
  },

  async retryWorkflowRun(this: Ctx, runId: string): Promise<WorkflowRunView> {
    const run = await this.workflows.getRun(runId);
    if (!run) throw new HttpError(404, "WORKFLOW_RUN_NOT_FOUND", "workflow run not found");
    const failedIndex = run.stepRecords.findIndex(
      (entry) => entry.status === "failed" || entry.status === "interrupted",
    );
    const fromIndex = failedIndex >= 0 ? failedIndex : 0;
    const stepId = run.definitionSnapshot.steps[fromIndex]?.id ?? "";
    const resumed: WorkflowRunView = {
      ...run,
      status: "running",
      error: undefined,
      endedAt: undefined,
      currentStepId: stepId,
      pendingApprovalId: undefined,
      stepRecords: run.stepRecords.slice(0, fromIndex),
    };
    await this.workflows.patchRun(runId, resumed);
    void this.continueWorkflowRun(runId).catch(() => undefined);
    return resumed;
  },

  /** 取消运行中的工作流（阶段 3）：置整轮与在途步骤为取消态，并从活动集合移除。 */
  async cancelWorkflowRun(this: Ctx, runId: string): Promise<WorkflowRunView> {
    const run = await this.workflows.getRun(runId);
    if (!run) throw new HttpError(404, "WORKFLOW_RUN_NOT_FOUND", "workflow run not found");
    if (run.status !== "running" && run.status !== "waiting" && run.status !== "waiting_approval") {
      return run;
    }
    const cancelled = await this.workflows.cancelRun(runId);
    this.workflowActiveRuns.delete(runId);
    if (!cancelled) throw new HttpError(404, "WORKFLOW_RUN_NOT_FOUND", "workflow run not found");
    return cancelled;
  },
};

type WorkflowExpressionSteps = NonNullable<
  Parameters<typeof evaluateWorkflowExpression>[1]["steps"]
>;

export type WorkflowApi = {
  [K in keyof typeof workflowApi]: (...args: Parameters<(typeof workflowApi)[K]>) => ReturnType<(typeof workflowApi)[K]>;
};
