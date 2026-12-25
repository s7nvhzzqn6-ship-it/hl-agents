import type { Tool, ToolResult } from "@hl/agent-core";
import type { ScheduledTaskView, WorkflowDefinition } from "@hl/contracts";

interface Ctx {
  scheduledTasksView(botId?: string): Promise<{ tasks: ScheduledTaskView[] }>;
  createScheduledTask(raw: unknown): Promise<ScheduledTaskView>;
  updateScheduledTask(id: string, patch: unknown): Promise<ScheduledTaskView>;
  setScheduledTaskEnabled(id: string, enabled: boolean): Promise<ScheduledTaskView>;
  deleteScheduledTask(id: string): Promise<void>;
  workflowsView(botId?: string): Promise<{ workflows: WorkflowDefinition[] }>;
  createWorkflow(raw: unknown): Promise<WorkflowDefinition>;
  updateWorkflow(id: string, patch: unknown): Promise<WorkflowDefinition>;
  setWorkflowEnabled(id: string, enabled: boolean): Promise<WorkflowDefinition>;
  deleteWorkflow(id: string): Promise<void>;
  runWorkflow(workflowId: string): Promise<string>;
}

const ok = (content: string): ToolResult => ({ ok: true, content });
const failed = (code: string, error: unknown): ToolResult => {
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, content: message, error: { code, message, retryable: false } };
};

/** 只允许操作当前 Bot 名下的对象，避免 Bot 跨 Bot 改动任务/工作流 */
async function requireOwned(
  ctx: Ctx,
  botId: string,
  kind: "schedule" | "workflow",
  id: unknown,
): Promise<string> {
  if (typeof id !== "string" || !id.trim()) throw new Error("id is required");
  const ids =
    kind === "schedule"
      ? new Set((await ctx.scheduledTasksView(botId)).tasks.map((item) => item.id))
      : new Set((await ctx.workflowsView(botId)).workflows.map((item) => item.id));
  if (!ids.has(id)) throw new Error(`${kind} not found or not owned by this bot: ${id}`);
  return id;
}

type ToolSpec = Pick<Tool, "name" | "description" | "risk" | "idempotent" | "inputSchema">;

function automationTool(
  code: string,
  spec: ToolSpec,
  run: (input: Record<string, unknown>) => Promise<string>,
): Tool {
  return {
    ...spec,
    run: async (raw) => {
      try {
        return ok(await run(raw as Record<string, unknown>));
      } catch (error) {
        return failed(code, error);
      }
    },
  };
}

/**
 * 定时任务与工作流管理工具：直接调用宿主内部 API，不经 HTTP、不需要鉴权。
 * 创建的任务/工作流强制归属当前 Bot；跨 Bot 的协作通过工作流 agent 步骤的 botId 实现。
 */
export const automationTools = {
  buildAutomationTools(this: Ctx, botId: string): Tool[] {
    const ctx = this;
    const scheduleError = "SCHEDULE_ERROR";
    const workflowError = "WORKFLOW_ERROR";
    return [
      automationTool(
        scheduleError,
        {
          name: "schedule_create",
          description:
            "Create a scheduled task owned by this bot. Use repeat=cron with a 5-field cron expression " +
            "(minute hour day month weekday), or repeat=once/daily/weekly with time=HH:mm. " +
            "Provide prompt for a normal task, or workflowId to run a workflow. " +
            "Optional trigger instead of time (file watch or webhook), endDate, enabled, notifications. " +
            "Set silent=true to keep results only in run records (no chat window); useful for periodic checks that notify the main bot via bot_notify_main only when there is news.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string", description: "task name, at most 40 chars" },
              prompt: { type: "string", description: "instruction sent to this bot when the task fires" },
              workflowId: { type: "string", description: "run this workflow instead of prompt" },
              repeat: { type: "string", enum: ["once", "daily", "weekly", "cron"] },
              time: { type: "string", description: "HH:mm (24h), required unless repeat=cron or trigger is set" },
              cron: { type: "string", description: "5-field cron, only for repeat=cron" },
              weekday: { type: "number", description: "0=Sunday..6=Saturday, only for weekly" },
              endDate: { type: "string", description: "YYYY-MM-DD, last valid day" },
              enabled: { type: "boolean" },
              silent: { type: "boolean", description: "keep results only in run records, not in chat" },
              trigger: {
                type: "object",
                description: "file watch {type:'file',paths:[absolute paths],events?,debounceMs?} or webhook {type:'webhook',description?}",
              },
              notifications: { type: "array", description: "notification channels" },
            },
            required: ["name", "repeat"],
            additionalProperties: false,
          },
        },
        async (input) => JSON.stringify(await ctx.createScheduledTask({ ...input, botId }), null, 2),
      ),
      automationTool(
        scheduleError,
        {
          name: "schedule_list",
          description: "List scheduled tasks owned by this bot and their recent runs.",
          risk: "read",
          idempotent: true,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        async () => JSON.stringify(await ctx.scheduledTasksView(botId), null, 2),
      ),
      automationTool(
        scheduleError,
        {
          name: "schedule_update",
          description: "Update an owned scheduled task by id. Patch may include name, prompt, repeat, time, cron, weekday, endDate, enabled, silent, trigger, notifications.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, patch: { type: "object" } },
            required: ["id", "patch"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "schedule", input.id);
          if (!input.patch || typeof input.patch !== "object" || Array.isArray(input.patch)) {
            throw new Error("patch must be an object");
          }
          const patch = { ...(input.patch as Record<string, unknown>) };
          delete patch.botId;
          return JSON.stringify(await ctx.updateScheduledTask(id, patch), null, 2);
        },
      ),
      automationTool(
        scheduleError,
        {
          name: "schedule_toggle",
          description: "Enable or disable an owned scheduled task.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, enabled: { type: "boolean" } },
            required: ["id", "enabled"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "schedule", input.id);
          if (typeof input.enabled !== "boolean") throw new Error("enabled must be a boolean");
          return JSON.stringify(await ctx.setScheduledTaskEnabled(id, input.enabled), null, 2);
        },
      ),
      automationTool(
        scheduleError,
        {
          name: "schedule_delete",
          description: "Delete an owned scheduled task by id.",
          risk: "destructive",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "schedule", input.id);
          await ctx.deleteScheduledTask(id);
          return `已删除定时任务 ${id}`;
        },
      ),
      automationTool(
        workflowError,
        {
          name: "workflow_create",
          description:
            "Create a workflow owned by this bot. steps is an ordered array of 1..50 nodes: " +
            "agent {id,botId,prompt,outputKey?}, condition {id,expression,onTrue,onFalse}, " +
            "approval {id,title,timeoutMs?,onReject}, notify {id,message,channels}, " +
            "wait {id,durationMs?|untilCron?}. Condition targets must reference existing step ids. " +
            "Agent steps default to this bot when botId is omitted.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string", description: "workflow name, at most 60 chars" },
              steps: { type: "array", description: "ordered workflow steps, see description" },
              enabled: { type: "boolean" },
              draft: { type: "boolean" },
              notifications: { type: "array", description: "notification channels" },
            },
            required: ["name", "steps"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const steps = Array.isArray(input.steps)
            ? input.steps.map((step) => {
                if (!step || typeof step !== "object" || Array.isArray(step)) return step;
                const item = step as Record<string, unknown>;
                return item.type === "agent" && !item.botId ? { ...item, botId } : item;
              })
            : input.steps;
          return JSON.stringify(await ctx.createWorkflow({ ...input, steps, botId }), null, 2);
        },
      ),
      automationTool(
        workflowError,
        {
          name: "workflow_list",
          description: "List workflows owned by this bot and their recent runs.",
          risk: "read",
          idempotent: true,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        async () => JSON.stringify(await ctx.workflowsView(botId), null, 2),
      ),
      automationTool(
        workflowError,
        {
          name: "workflow_update",
          description: "Update an owned workflow by id. Patch may include name, steps, enabled, draft, notifications.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, patch: { type: "object" } },
            required: ["id", "patch"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "workflow", input.id);
          if (!input.patch || typeof input.patch !== "object" || Array.isArray(input.patch)) {
            throw new Error("patch must be an object");
          }
          const patch = { ...(input.patch as Record<string, unknown>) };
          delete patch.botId;
          return JSON.stringify(await ctx.updateWorkflow(id, patch), null, 2);
        },
      ),
      automationTool(
        workflowError,
        {
          name: "workflow_toggle",
          description: "Enable or disable an owned workflow.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, enabled: { type: "boolean" } },
            required: ["id", "enabled"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "workflow", input.id);
          if (typeof input.enabled !== "boolean") throw new Error("enabled must be a boolean");
          return JSON.stringify(await ctx.setWorkflowEnabled(id, input.enabled), null, 2);
        },
      ),
      automationTool(
        workflowError,
        {
          name: "workflow_run",
          description: "Start a run of an owned workflow and return the run id. The run proceeds in the background.",
          risk: "write",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "workflow", input.id);
          const runId = await ctx.runWorkflow(id);
          return `工作流已启动：${id}，runId=${runId}`;
        },
      ),
      automationTool(
        workflowError,
        {
          name: "workflow_delete",
          description: "Delete an owned workflow by id.",
          risk: "destructive",
          idempotent: false,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
        async (input) => {
          const id = await requireOwned(ctx, botId, "workflow", input.id);
          await ctx.deleteWorkflow(id);
          return `已删除工作流 ${id}`;
        },
      ),
    ];
  },
};

export type AutomationTools = {
  [K in keyof typeof automationTools]: (...args: Parameters<(typeof automationTools)[K]>) => ReturnType<(typeof automationTools)[K]>;
};
