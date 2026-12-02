import { randomUUID } from "node:crypto";
import type {
  CoordinationRequest,
  HostEvent,
  Material,
  MemoryScope,
  SpecialistProfile,
  TaskBrief,
} from "@hl/protocol";
import type { Tool, ToolResult } from "@hl/agent-core";
import { DEFAULT_BOT_ID, type BotDefinition, type BotRegistry } from "../../bots.ts";
import {
  TaskError,
  TaskStore,
  taskView,
  type TaskBriefInput,
  type TaskRecord,
  type TaskResultInput,
} from "../../tasks.ts";

export type SpecialistDirectoryEntry = {
  id: string;
  name: string;
  domain: string;
  capabilities: string[];
  purpose: string;
  tools: Array<{ name: string; purpose: string; sideEffects: string }>;
};

interface Ctx {
  registry: BotRegistry;
  /** 只用来读运行时显示名，避免改名尚未同步到 registry */
  states: Map<string, { profile: { name: string } }>;
  tasks: TaskStore;
  botTasks: Map<string, string>;
  broadcastHost(event: HostEvent): void;
  logger?: (event: Record<string, unknown>) => void;
  cancel(botId: string): Promise<string>;
  dispatchTask(
    target: BotDefinition,
    record: TaskRecord,
    requesterBotId?: string,
    requesterTurnId?: string,
  ): Promise<ToolResult>;
  deliverAsyncNote(
    botId: string,
    content: string,
    triggerPrompt: string,
    logContext?: Record<string, unknown>,
  ): Promise<void>;
  enqueueTaskFactProposals(record: TaskRecord): Promise<void>;
  isTaskTarget(bot: BotDefinition): boolean;
  isWorker(bot: BotDefinition): boolean;
  displayName(bot: BotDefinition): string;
  specialistFor(bot: BotDefinition): SpecialistProfile | undefined;
  findSpecialist(raw: string): Promise<BotDefinition | null>;
  findSpecialistByDomain(domain: string): Promise<BotDefinition | null>;
  specialistDirectory(): Promise<SpecialistDirectoryEntry[]>;
  taskMemoryScope(profile: MemoryScope, requested: Partial<MemoryScope> | undefined): MemoryScope;
  findOpenTask(assigneeId: string, goal: string): Promise<TaskRecord | null>;
  renderTaskPrompt(brief: TaskBrief, resumed?: boolean, target?: BotDefinition): string;
}

function formatCoordinationRequestNote(request: CoordinationRequest): string {
  const lines = [
    "[协作请求] " + request.requestId,
    "来源 Bot：" + request.fromBotId + (request.sourceTaskId ? "（任务 " + request.sourceTaskId + "）" : ""),
    "需要领域：" + request.neededDomain,
    "原因：" + request.reason,
    "目标：" + request.goal,
    "紧急度：" + (request.urgency ?? "normal"),
  ];
  if (request.materials.length) {
    lines.push(
      "材料：",
      ...request.materials.map((item) => "- " + (item.label || item.kind || "材料") + (item.ref ? " → " + item.ref : "")),
    );
  }
  if (request.constraints.length) lines.push("约束：", ...request.constraints.map((item) => "- " + item));
  if (request.doNot.length) lines.push("禁止：", ...request.doNot.map((item) => "- " + item));
  lines.push("请用 task_specialists / task_assign 异步派发；不要等待本 Bot。");
  const text = lines.join("\n");
  return text.length > 8_000 ? text.slice(0, 8_000) + "\n[truncated]" : text;
}

/** 任务域工具：专助手目录、TaskBrief 派发/续跑/跟进，以及专助手的任务回报。 */
export const taskTools = {
  async specialistDirectory(this: Ctx): Promise<SpecialistDirectoryEntry[]> {
    const bots = await this.registry.list();
    return bots
      .filter((bot) => this.isTaskTarget(bot))
      .map((bot) => ({
        id: bot.id,
        name: bot.name,
        domain: bot.specialist?.domain ?? bot.id,
        capabilities: bot.specialist?.capabilities ?? [bot.purpose || "通用工作"],
        purpose: bot.specialist
          ? bot.specialist.capabilities.join("、") || bot.specialist.domain
          : bot.purpose || bot.name,
        tools: (bot.specialist?.tools ?? []).map((tool) => ({
          name: tool.name,
          purpose: tool.purpose,
          sideEffects: tool.sideEffects,
        })),
      }));
  },

  /**
   * 当前显示名。改名写在 BotSettings 里，可能还没同步到 registry；
   * 解析 @提及 / 委派 / 专助手时用运行时显示名，避免只能用 id 命中。
   */
  displayName(this: Ctx, definition: BotDefinition): string {
    return this.states.get(definition.id)?.profile.name ?? definition.name;
  },

  /** 工作 Bot：非默认主 Bot，既可与用户对话，也可接收主 Bot 派发的任务 */
  isWorker(this: Ctx, bot: BotDefinition): boolean {
    return bot.kind === "main" && bot.id !== DEFAULT_BOT_ID;
  },

  /** 可被 task_assign 派活的目标：专助手与工作 Bot */
  isTaskTarget(this: Ctx, bot: BotDefinition): boolean {
    return (
      bot.status === "active" &&
      ((bot.kind === "sub" && Boolean(bot.specialist)) || this.isWorker(bot))
    );
  },

  /** 工作 Bot 没有独立的 specialist 档案，按 bot id 合成一份，复用现有任务链路 */
  specialistFor(this: Ctx, bot: BotDefinition): SpecialistProfile | undefined {
    if (bot.specialist) return bot.specialist;
    if (!this.isWorker(bot)) return undefined;
    return {
      domain: bot.id,
      capabilities: [bot.purpose || bot.name],
      tools: [],
      memoryScope: {
        readKeys: [`user.${bot.id}`],
        writeKeys: [`user.${bot.id}`],
        privateNotes: true,
      },
      mayWriteSharedFacts: false,
      mayContactUser: false,
      mayContactSpecialists: false,
    };
  },

  async findSpecialist(this: Ctx, raw: string): Promise<BotDefinition | null> {
    const token = raw.replace(/^@/, "").trim().toLowerCase();
    if (!token) return null;
    for (const bot of await this.registry.list()) {
      if (!this.isTaskTarget(bot)) continue;
      if (
        bot.id.toLowerCase() === token ||
        this.displayName(bot).toLowerCase() === token ||
        bot.alias?.toLowerCase() === token
      ) {
        return bot;
      }
    }
    return null;
  },

  /** 按 domain 精确匹配专助手；用于 ask_coordinator 的确定性改派 */
  async findSpecialistByDomain(this: Ctx, domain: string): Promise<BotDefinition | null> {
    const token = domain.trim().toLowerCase();
    if (!token) return null;
    for (const bot of await this.registry.list()) {
      if (!this.isTaskTarget(bot)) continue;
      const domain = bot.specialist?.domain ?? bot.id;
      if (domain.toLowerCase() === token) return bot;
    }
    return null;
  },

  taskMemoryScope(
    this: Ctx,
    profile: MemoryScope,
    requested: Partial<MemoryScope> | undefined,
  ): MemoryScope {
    if (!requested) return profile;
    const readKeys = requested.readKeys
      ? profile.readKeys.filter((key) => requested.readKeys!.includes(key))
      : profile.readKeys;
    const writeKeys = requested.writeKeys
      ? readKeys.filter((key) => requested.writeKeys!.includes(key))
      : readKeys.filter((key) => profile.writeKeys.includes(key));
    return {
      readKeys,
      writeKeys,
      privateNotes: requested.privateNotes ?? profile.privateNotes,
    };
  },

  async findOpenTask(this: Ctx, assigneeId: string, goal: string): Promise<TaskRecord | null> {
    const normalize = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
    const target = normalize(goal);
    for (const record of await this.tasks.listOpen()) {
      if (
        record.brief.assigneeId === assigneeId &&
        normalize(record.brief.goal) === target
      ) {
        return record;
      }
    }
    return null;
  },

  renderTaskPrompt(this: Ctx, brief: TaskBrief, resumed = false, target?: BotDefinition): string {
    // 工作 Bot 可以直接和用户说话；专助手不行。两种目标用同一套 TaskBrief，
    // 只在最后一条协作约束上分流。
    const contactLine =
      target && this.isWorker(target)
        ? "- 你可以直接和用户沟通；完成后必须用 task_report 回报，主助手会汇总。"
        : "- 不要直接联系用户，不要联络其他专助手；跨领域需求写进 caveats 或 nextSuggested，由主助手处理。";
    return [
      "## 主助手派发的任务",
      resumed
        ? "这是同一任务的续跑。用户的新决定与补充材料已追加到 TaskBrief，按最新内容继续执行。"
        : "你正在执行一项由主助手分派的任务。只按下面的 TaskBrief 执行，不要等待用户补充。",
      "",
      "TaskBrief JSON:",
      JSON.stringify(brief, null, 2),
      "",
      "## 完成与回报",
      "- 任务 ID：" + brief.taskId,
      "- 完成后必须调用 task_report 提交结构化结果；status 只能是 succeeded / failed / needs_user。",
      "- needs_user 必须在 userDecisionsNeeded 中逐条列出需要用户决定的事。",
      "- 所有风险、限制与保留意见写进 caveats，不要省略。",
      contactLine,
    ].join("\n");
  },

  /** 主助手工具：查看专助手目录 + 下发一件任务并等待 TaskResult */

  buildCoordinatorTools(this: Ctx, botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string, content?: string): ToolResult => ({
      ok: false,
      content: content ?? message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "task_specialists",
        description:
          "List specialist bots that can receive tasks. Each entry has id, name, domain and capabilities. " +
          "Call this before task_assign when you do not know the right specialist.",
        risk: "read",
        idempotent: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        run: async () => {
          try {
            return ok(JSON.stringify(await this.specialistDirectory(), null, 2));
          } catch (error) {
            return toolError(
              "TASK_DIRECTORY_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "task_list",
        description:
          "List tracked tasks by status/assignee. Call this before creating a new task so you do not duplicate work already in flight.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            status: { type: "string" },
            assigneeId: { type: "string" },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          try {
            const input = raw as { status?: unknown; assigneeId?: unknown; limit?: unknown };
            const status = typeof input.status === "string" ? input.status : undefined;
            const records = await this.tasks.list({
              status: status as never,
              assigneeId: typeof input.assigneeId === "string" ? input.assigneeId : undefined,
              limit: typeof input.limit === "number" ? input.limit : 50,
            });
            return ok(
              JSON.stringify(
                records.map((record) => {
                  const view = taskView(record);
                  return {
                    taskId: view.taskId,
                    assigneeId: view.assigneeId,
                    domain: view.domain,
                    goal: view.goal,
                    status: view.status,
                    priority: view.priority,
                    updatedAt: view.updatedAt,
                  };
                }),
                null,
                2,
              ),
            );
          } catch (error) {
            return toolError(
              "TASK_LIST_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
      {
        name: "task_detail",
        description:
          "Get the full TaskBrief, attempts and TaskResult for one taskId. Use it when the user asks for details that are not in the compact result.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { taskId?: unknown };
          const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
          if (!taskId) return toolError("TASK_INVALID", "taskId is required");
          const record = await this.tasks.get(taskId);
          if (!record) return toolError("TASK_NOT_FOUND", "task not found: " + taskId);
          return ok(JSON.stringify(taskView(record), null, 2));
        },
      },
      {
        name: "task_assign",
        description:
          "Submit exactly one task to one specialist asynchronously and return immediately. " +
          "Call task_list first to avoid duplicates and task_specialists to choose one specialist. " +
          "Requires a complete brief: goal, acceptance, materials, constraints and doNot. " +
          "Returns immediately; the TaskResult is delivered back asynchronously.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            assigneeId: { type: "string", description: "specialist id, name or alias" },
            domain: { type: "string", description: "must match the specialist profile domain" },
            goal: { type: "string", description: "one sentence, verifiable" },
            acceptance: { type: "array", items: { type: "string" }, minItems: 1 },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
            doNot: { type: "array", items: { type: "string" } },
            deadline: { type: "string" },
            priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
            memoryScope: { type: "object" },
            followUpOf: { type: "string", description: "previous task id for a closed-task follow-up" },
          },
          required: ["assigneeId", "domain", "goal", "acceptance", "materials", "constraints", "doNot"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as Partial<TaskBriefInput> & { assigneeId?: unknown; goal?: unknown };
          if (typeof input.assigneeId !== "string" || !input.assigneeId.trim()) {
            return toolError("TASK_INVALID", "assigneeId is required");
          }
          if (typeof input.goal !== "string" || !input.goal.trim()) {
            return toolError("TASK_INVALID", "goal is required");
          }
          if (input.goal.trim().length > 300) {
            return toolError("TASK_INVALID", "goal must be at most 300 characters");
          }
          if (
            !Array.isArray(input.acceptance) ||
            input.acceptance.length === 0 ||
            !input.acceptance.every(
              (item) => typeof item === "string" && item.trim().length > 0,
            )
          ) {
            return toolError("TASK_INVALID", "acceptance must be a non-empty string array");
          }
          for (const field of ["materials", "constraints", "doNot"] as const) {
            if (!Array.isArray(input[field])) {
              return toolError("TASK_INVALID", field + " must be an array (empty array allowed)");
            }
          }
          if (
            input.deadline !== undefined &&
            (typeof input.deadline !== "string" || Number.isNaN(Date.parse(input.deadline)))
          ) {
            return toolError("TASK_INVALID", "deadline must be an ISO timestamp");
          }
          if (typeof input.followUpOf === "string" && input.followUpOf.trim()) {
            const parent = await this.tasks.get(input.followUpOf.trim());
            if (!parent) {
              return toolError("TASK_NOT_FOUND", "followUpOf task not found: " + input.followUpOf);
            }
          }
          const target = await this.findSpecialist(input.assigneeId);
          if (!target || !this.specialistFor(target)) {
            const candidates = await this.specialistDirectory();
            return toolError(
              "ASSIGNEE_INVALID",
              "unknown or inactive specialist: " + input.assigneeId,
              JSON.stringify(
                { error: "ASSIGNEE_INVALID", assigneeId: input.assigneeId, candidates },
                null,
                2,
              ),
            );
          }
          const domain = typeof input.domain === "string" ? input.domain.trim() : "";
          if (!domain || domain !== this.specialistFor(target)!.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "task domain must match specialist domain: " + this.specialistFor(target)!.domain,
              JSON.stringify(
                { error: "DOMAIN_MISMATCH", expected: this.specialistFor(target)!.domain, candidates: await this.specialistDirectory() },
                null,
                2,
              ),
            );
          }
          const existing = await this.findOpenTask(target.id, input.goal);
          if (existing && existing.status !== "assigned") {
            return ok(
              JSON.stringify(
                {
                  reused: true,
                  task: taskView(existing),
                  hint:
                    existing.status === "needs_user"
                      ? "waiting for the user; after the user decides, call task_resume with this taskId"
                      : "this task is already in progress",
                },
                null,
                2,
              ),
            );
          }

          let record: TaskRecord;
          if (existing) {
            // 上次分派失败留下的 assigned 任务：复用原任务重试，不另建一条
            record = existing;
          } else {
            try {
              record = await this.tasks.create({
                ...(input as TaskBriefInput),
                taskId: undefined,
                assigneeId: target.id,
                domain,
                memoryScope: this.taskMemoryScope(this.specialistFor(target)!.memoryScope, input.memoryScope),
              });
            } catch (error) {
              return toolError(
                error instanceof TaskError ? error.code : "TASK_INVALID",
                error instanceof Error ? error.message : String(error),
              );
            }
            this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });
          }

          return await this.dispatchTask(target, record, botId, ctx.turnId);
        },
      },
      {
        name: "task_resume",
        description:
          "Resume a needs_user task with the user's decision and any new materials. " +
          "Reuses the same taskId and starts a new attempt; do not create a new task for a follow-up.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            userDecision: { type: "string", description: "the user's choice or correction" },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
          },
          required: ["taskId"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as {
            taskId?: unknown;
            userDecision?: unknown;
            materials?: unknown;
            constraints?: unknown;
          };
          const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
          if (!taskId) return toolError("TASK_INVALID", "taskId is required");
          const record = await this.tasks.get(taskId);
          if (!record) return toolError("TASK_NOT_FOUND", "task not found: " + taskId);
          if (record.status !== "needs_user") {
            return toolError(
              "TASK_NOT_WAITING",
              "only needs_user tasks can be resumed: " + record.status,
            );
          }
          const target = await this.findSpecialist(record.brief.assigneeId);
          if (!target || !this.specialistFor(target)) {
            return toolError(
              "ASSIGNEE_INVALID",
              "assigned specialist is missing or inactive: " + record.brief.assigneeId,
            );
          }
          if (this.specialistFor(target)!.domain !== record.brief.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "specialist domain no longer matches the task: " + record.brief.domain,
            );
          }
          const userDecision =
            typeof input.userDecision === "string" ? input.userDecision.trim() : undefined;
          const materials = Array.isArray(input.materials)
            ? (input.materials as Material[])
            : undefined;
          const constraints = Array.isArray(input.constraints)
            ? input.constraints.filter((item): item is string => typeof item === "string")
            : undefined;
          if (
            !userDecision &&
            (!materials || materials.length === 0) &&
            (!constraints || constraints.length === 0)
          ) {
            return toolError(
              "TASK_INVALID",
              "resume requires userDecision, materials or constraints",
            );
          }
          let updated: TaskRecord;
          try {
            updated = await this.tasks.appendBrief(taskId, {
              note: userDecision,
              materials,
              constraints,
            });
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
          this.broadcastHost({ type: "task.changed", id: taskId, action: "status" });
          return await this.dispatchTask(target, updated, botId, ctx.turnId);
        },
      },
      {
        name: "task_followup",
        description:
          "Append new materials, constraints or a user note to an open task. " +
          "If the task is running, the update is queued for the next attempt; " +
          "if it is assigned or needs_user, the task is dispatched immediately.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            userNote: { type: "string" },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
          },
          required: ["taskId"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as {
            taskId?: unknown;
            userNote?: unknown;
            materials?: unknown;
            constraints?: unknown;
          };
          const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
          if (!taskId) return toolError("TASK_INVALID", "taskId is required");
          const record = await this.tasks.get(taskId);
          if (!record) return toolError("TASK_NOT_FOUND", "task not found: " + taskId);
          if (
            record.status === "succeeded" ||
            record.status === "failed" ||
            record.status === "cancelled"
          ) {
            return toolError(
              "TASK_TERMINAL",
              "task is already finished; use task_assign with followUpOf or task_switch",
            );
          }
          const target = await this.findSpecialist(record.brief.assigneeId);
          if (!target || !this.specialistFor(target)) {
            return toolError(
              "ASSIGNEE_INVALID",
              "assigned specialist is missing or inactive: " + record.brief.assigneeId,
            );
          }
          const note = typeof input.userNote === "string" ? input.userNote.trim() : undefined;
          const materials = Array.isArray(input.materials)
            ? (input.materials as Material[])
            : undefined;
          const constraints = Array.isArray(input.constraints)
            ? input.constraints.filter((item): item is string => typeof item === "string")
            : undefined;
          if (
            !note &&
            (!materials || materials.length === 0) &&
            (!constraints || constraints.length === 0)
          ) {
            return toolError(
              "TASK_INVALID",
              "follow-up requires userNote, materials or constraints",
            );
          }
          let updated: TaskRecord;
          try {
            updated = await this.tasks.queueFollowUp(taskId, {
              note,
              materials,
              constraints,
            });
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
          this.broadcastHost({ type: "task.changed", id: taskId, action: "status" });
          if (updated.status === "running") {
            return ok(
              JSON.stringify(
                {
                  queued: true,
                  task: taskView(updated),
                  message: "task is running; materials appended and queued for the next attempt",
                },
                null,
                2,
              ),
            );
          }
          return await this.dispatchTask(target, updated, botId, ctx.turnId);
        },
      },
      {
        name: "task_switch",
        description:
          "Move an open task to another specialist or domain. Cancels the old task if still open, " +
          "creates a new task with followUpOf set, and dispatches it.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            fromTaskId: { type: "string" },
            assigneeId: { type: "string" },
            domain: { type: "string" },
            goal: { type: "string" },
            acceptance: { type: "array", items: { type: "string" }, minItems: 1 },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
            doNot: { type: "array", items: { type: "string" } },
            deadline: { type: "string" },
            priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
          },
          required: ["fromTaskId", "assigneeId", "domain", "goal", "acceptance"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const input = raw as Partial<TaskBriefInput> & {
            fromTaskId?: unknown;
            assigneeId?: unknown;
            goal?: unknown;
          };
          const fromTaskId =
            typeof input.fromTaskId === "string" ? input.fromTaskId.trim() : "";
          if (!fromTaskId) return toolError("TASK_INVALID", "fromTaskId is required");
          const parent = await this.tasks.get(fromTaskId);
          if (!parent) {
            return toolError("TASK_NOT_FOUND", "task not found: " + fromTaskId);
          }
          if (typeof input.assigneeId !== "string" || !input.assigneeId.trim()) {
            return toolError("TASK_INVALID", "assigneeId is required");
          }
          if (typeof input.goal !== "string" || !input.goal.trim()) {
            return toolError("TASK_INVALID", "goal is required");
          }
          const target = await this.findSpecialist(input.assigneeId);
          if (!target || !this.specialistFor(target)) {
            return toolError(
              "ASSIGNEE_INVALID",
              "unknown or inactive specialist: " + input.assigneeId,
            );
          }
          const domain = typeof input.domain === "string" ? input.domain.trim() : "";
          if (!domain || domain !== this.specialistFor(target)!.domain) {
            return toolError(
              "DOMAIN_MISMATCH",
              "task domain must match specialist domain: " + this.specialistFor(target)!.domain,
            );
          }
          let record: TaskRecord;
          try {
            record = await this.tasks.create({
              ...(input as TaskBriefInput),
              taskId: undefined,
              assigneeId: target.id,
              domain,
              followUpOf: fromTaskId,
              memoryScope: this.taskMemoryScope(this.specialistFor(target)!.memoryScope, input.memoryScope),
            });
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_INVALID",
              error instanceof Error ? error.message : String(error),
            );
          }
          this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });

          const parentOpen =
            parent.status !== "succeeded" &&
            parent.status !== "failed" &&
            parent.status !== "cancelled";
          if (parentOpen) {
            try {
              await this.tasks.cancel(fromTaskId, "switched to " + record.brief.taskId);
              if (parent.status === "running") {
                await this.cancel(parent.brief.assigneeId).catch(() => undefined);
              }
              this.broadcastHost({
                type: "task.changed",
                id: fromTaskId,
                action: "status",
              });
            } catch (error) {
              this.logger?.({
                event: "web.task.switch.cancel-error",
                taskId: fromTaskId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          return await this.dispatchTask(target, record, botId, ctx.turnId);
        },
      },
    ];
  },

  buildSpecialistTaskTools(this: Ctx, botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "ask_coordinator",
        description:
          "Ask the main assistant to bring in another specialist. Returns immediately; the main assistant dispatches asynchronously and reports the result back to you/the user.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            neededDomain: { type: "string", description: "domain of the specialist you need" },
            reason: { type: "string", description: "why your current task needs help" },
            goal: { type: "string" },
            materials: { type: "array", items: { type: "object" } },
            constraints: { type: "array", items: { type: "string" } },
            doNot: { type: "array", items: { type: "string" } },
            urgency: { type: "string", enum: ["low", "normal", "high", "urgent"] },
          },
          required: ["neededDomain", "reason", "goal", "materials", "constraints", "doNot"],
          additionalProperties: false,
        },
        run: async (raw) => {
          const activeTaskId = this.botTasks.get(botId);
          const input = raw as {
            neededDomain?: unknown;
            reason?: unknown;
            goal?: unknown;
            materials?: unknown;
            constraints?: unknown;
            doNot?: unknown;
            urgency?: unknown;
          };
          for (const field of ["neededDomain", "reason", "goal"] as const) {
            if (typeof input[field] !== "string" || !input[field]!.toString().trim()) {
              return toolError("TASK_INVALID", field + " is required");
            }
          }
          for (const field of ["materials", "constraints", "doNot"] as const) {
            if (!Array.isArray(input[field])) {
              return toolError("TASK_INVALID", field + " must be an array");
            }
          }
          const request: CoordinationRequest = {
            requestId: "coord-" + randomUUID(),
            fromBotId: botId,
            ...(activeTaskId ? { sourceTaskId: activeTaskId } : {}),
            neededDomain: (input.neededDomain as string).trim(),
            reason: (input.reason as string).trim(),
            goal: (input.goal as string).trim(),
            materials: input.materials as CoordinationRequest["materials"],
            constraints: input.constraints as string[],
            doNot: input.doNot as string[],
            ...(input.urgency
              ? { urgency: input.urgency as CoordinationRequest["urgency"] }
              : {}),
            createdAt: new Date().toISOString(),
          };
          await this.deliverAsyncNote(
            DEFAULT_BOT_ID,
            formatCoordinationRequestNote(request),
            "收到专助手的协作请求，请按 TaskBrief 流程异步派发合适的专助手。",
            { event: "web.task.coordination.error", requestId: request.requestId },
          );
          const target = await this.findSpecialistByDomain(request.neededDomain);
          if (!target || !this.specialistFor(target)) {
            return ok(
              JSON.stringify(
                {
                  accepted: true,
                  requestId: request.requestId,
                  coordination: "pending",
                  message: "已请求主助手协调；当前没有匹配该领域的专助手，结果会异步回填。",
                },
                null,
                2,
              ),
            );
          }
          const existing = await this.findOpenTask(target.id, request.goal);
          if (existing) {
            return ok(
              JSON.stringify(
                {
                  accepted: true,
                  requestId: request.requestId,
                  coordination: "reused",
                  taskId: existing.brief.taskId,
                  message: "该协作目标已有进行中的任务，复用原任务。",
                },
                null,
                2,
              ),
            );
          }
          const record = await this.tasks.create({
            assigneeId: target.id,
            domain: this.specialistFor(target)!.domain,
            goal: request.goal,
            acceptance: [request.goal],
            materials: request.materials,
            constraints: request.constraints,
            doNot: request.doNot,
            ...(request.urgency ? { priority: request.urgency } : {}),
            memoryScope: this.taskMemoryScope(this.specialistFor(target)!.memoryScope, undefined),
          });
          this.broadcastHost({ type: "task.changed", id: record.brief.taskId, action: "created" });
          const dispatched = await this.dispatchTask(target, record, DEFAULT_BOT_ID);
          return ok(
            JSON.stringify(
              {
                accepted: true,
                requestId: request.requestId,
                coordination: "dispatched",
                taskId: record.brief.taskId,
                message: "主助手已异步派出另一名专助手；结果会回填主对话。",
                dispatch: JSON.parse(dispatched.content),
              },
              null,
              2,
            ),
          );
        },
      },
      {
        name: "task_report",
        description:
          "Report the final TaskResult for the task bound to this turn. Call once when done. " +
          "Use status succeeded, failed or needs_user; needs_user requires userDecisionsNeeded.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            status: { type: "string", enum: ["succeeded", "failed", "needs_user"] },
            summary: { type: "string" },
            deliverables: { type: "array", items: { type: "object" } },
            caveats: { type: "array", items: { type: "string" } },
            factsToRemember: { type: "array", items: { type: "object" } },
            userDecisionsNeeded: { type: "array", items: { type: "string" } },
            nextSuggested: { type: "string" },
          },
          required: ["taskId", "status", "summary"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          const activeTaskId = this.botTasks.get(botId);
          if (!activeTaskId) {
            return toolError("TASK_NOT_ACTIVE", "no task is bound to this turn");
          }
          const input = raw as { taskId?: unknown } & Record<string, unknown>;
          if (input.taskId !== activeTaskId) {
            return toolError("TASK_MISMATCH", "taskId does not match the task bound to this turn");
          }
          try {
            const resultInput = { ...input } as unknown as TaskResultInput;
            resultInput.taskId = activeTaskId;
            const updated = await this.tasks.finish(activeTaskId, resultInput);
            this.broadcastHost({
              type: "task.changed",
              id: activeTaskId,
              action: "result",
            });
            await this.enqueueTaskFactProposals(updated);
            return ok(JSON.stringify(taskView(updated), null, 2));
          } catch (error) {
            return toolError(
              error instanceof TaskError ? error.code : "TASK_REPORT_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
      },
    ];
  },

  /** Bot 间协作工具：把任务委派给另一个 Bot 并等待回复 */
};

export type TaskTools = {
  [K in keyof typeof taskTools]: (...args: Parameters<(typeof taskTools)[K]>) => ReturnType<(typeof taskTools)[K]>;
};
