import type { BotStatus } from "@hl/contracts";
import type { BotRegistry } from "./bots.ts";
import type { WorkflowStore } from "@hl/domain-automation";
import type { ConversationState } from "@hl/domain-bots";
import { HttpError } from "@hl/contracts";

interface Ctx {
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  workflows: WorkflowStore;
  scheduledTasksView(botId?: string): Promise<{ tasks: Array<{ id: string; enabled: boolean }> }>;
  setScheduledTaskEnabled(id: string, enabled: boolean): Promise<unknown>;
  deleteScheduledTask(id: string): Promise<void>;
  workflowsView(botId?: string): Promise<{ workflows: Array<{ id: string; enabled: boolean }> }>;
  setWorkflowEnabled(id: string, enabled: boolean): Promise<unknown>;
  deleteWorkflow(id: string): Promise<void>;
  syncFileTriggers(): Promise<void>;
  /** 重新加载 Bot 运行时、知识库与摘要（恢复归档时使用） */
  loadBotRuntime(botId: string): Promise<void>;
  deleteConversationBot(botId: string): Promise<boolean>;
  deleteInboxForBot(botId: string): Promise<void>;
  discardFactProposalsForBot(botId: string): Promise<number>;
  deleteVaultForBot(botId: string): Promise<number>;
  recomputeUnread(): Promise<void>;
  refreshBotProfiles?: () => Promise<void>;
  broadcastHost(event: { type: string; id?: string; action?: string }): void;
  changeBotStatus(
    botId: string,
    status: BotStatus,
  ): Promise<{
    id: string;
    status: BotStatus;
    disabledScheduledTasks: number;
    disabledWorkflows: number;
  }>;
}

/** 归档会级联禁用该 Bot 名下的定时任务与工作流；恢复不自动重新启用。 */
export const botLifecycle = {
  archiveBot(this: Ctx, botId: string): Promise<unknown> {
    return this.changeBotStatus(botId, "retired");
  },

  restoreBot(this: Ctx, botId: string): Promise<unknown> {
    return this.changeBotStatus(botId, "active");
  },

  /**
   * 彻底删除一个 Bot。只允许删除已归档（retired）且非 main 的 Bot。
   * 只清 Bot 元数据与对话数据，绝不触碰用户工作区文件。
   */
  async deleteBot(this: Ctx, botId: string): Promise<{
    id: string;
    deletedScheduledTasks: number;
    deletedWorkflows: number;
    deletedVaultItems: number;
    discardedProposals: number;
    workspaceUntouched: string | null;
  }> {
    if (botId === "main") {
      throw new HttpError(422, "MAIN_BOT_IMMUTABLE", "main Bot 不可删除");
    }
    const definition = await this.registry.get(botId);
    if (!definition) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (definition.status !== "retired") {
      throw new HttpError(409, "BOT_NOT_RETIRED", "只能彻底删除已归档的 Bot");
    }

    // 1. 定时任务：删除该 Bot 名下所有任务（含 workflowId 类型，其 owner 由工作流决定）
    const tasks = await this.scheduledTasksView(botId);
    for (const task of tasks.tasks) {
      try {
        await this.deleteScheduledTask(task.id);
      } catch {
        // 任务可能正在运行；归档后不会再触发，跳过即可
      }
    }
    await this.syncFileTriggers();

    // 2. 工作流：扫描全部步骤，不只 definition.botId（非首个 agent 步骤也可能指向它）
    const allWorkflows = await this.workflows.listWorkflows();
    let deletedWorkflows = 0;
    for (const workflow of allWorkflows) {
      const referencesBot =
        workflow.botId === botId ||
        workflow.steps.some((step) => step.type === "agent" && step.botId === botId);
      if (!referencesBot) continue;
      try {
        await this.deleteWorkflow(workflow.id);
        deletedWorkflows += 1;
      } catch {
        // 忽略单个工作流删除失败，继续清理其余数据
      }
    }

    // 3. 全局关联数据
    const discardedProposals = await this.discardFactProposalsForBot(botId);
    await this.deleteInboxForBot(botId);
    const deletedVaultItems = await this.deleteVaultForBot(botId);

    // 4. 删数据目录（只删 Bot 元数据与对话数据，工作区文件保留）
    const workspace = (await this.states.get(botId)?.profile.workspace) ?? null;
    await this.deleteConversationBot(botId);
    await this.registry.remove(botId);

    // 5. 内存态与缓存
    this.states.delete(botId);
    await this.recomputeUnread();
    await this.refreshBotProfiles?.();
    this.broadcastHost({ type: "bot.changed", id: botId, action: "deleted" });

    return {
      id: botId,
      deletedScheduledTasks: tasks.tasks.length,
      deletedWorkflows,
      deletedVaultItems,
      discardedProposals,
      workspaceUntouched: workspace,
    };
  },

  async changeBotStatus(this: Ctx, botId: string, status: BotStatus): Promise<{
    id: string;
    status: BotStatus;
    disabledScheduledTasks: number;
    disabledWorkflows: number;
  }> {
    if (botId === "main") {
      throw new HttpError(422, "MAIN_BOT_IMMUTABLE", "main Bot 不可归档或暂停");
    }
    const existing = await this.registry.get(botId);
    if (!existing) throw new HttpError(404, "BOT_NOT_FOUND", "bot not found");
    if (existing.status === status) {
      return { id: botId, status, disabledScheduledTasks: 0, disabledWorkflows: 0 };
    }

    let disabledScheduledTasks = 0;
    let disabledWorkflows = 0;
    if (status === "retired") {
      // 归档：禁用该 Bot 名下仍在启用的定时任务与工作流，避免后台持续失败
      const [tasks, workflows] = await Promise.all([
        this.scheduledTasksView(botId),
        this.workflowsView(botId),
      ]);
      for (const task of tasks.tasks) {
        if (task.enabled) {
          await this.setScheduledTaskEnabled(task.id, false);
          disabledScheduledTasks += 1;
        }
      }
      for (const workflow of workflows.workflows) {
        if (workflow.enabled) {
          await this.setWorkflowEnabled(workflow.id, false);
          disabledWorkflows += 1;
        }
      }
      await this.syncFileTriggers();
    }

    const updated = await this.registry.setStatus(botId, status);
    // 内存态同步：归档后从 states 驱逐（后续请求由 ensureState 抛 404）；
    // paused / active 则更新驻留 state 的状态，让 botSummaries 立即反映。
    if (status === "retired") {
      this.states.delete(botId);
    } else {
      // 侧栏列表只读内存态：恢复归档必须重新加载，否则要等重启才出现
      await this.loadBotRuntime(botId);
      const resident = this.states.get(botId);
      if (resident) resident.status = status;
    }
    await this.refreshBotProfiles?.();
    this.broadcastHost({ type: "bot.changed", id: botId, action: "status" });
    return {
      id: updated.id,
      status: updated.status,
      disabledScheduledTasks,
      disabledWorkflows,
    };
  },
};

export type BotLifecycle = {
  [K in keyof typeof botLifecycle]: (...args: Parameters<(typeof botLifecycle)[K]>) => ReturnType<(typeof botLifecycle)[K]>;
};
