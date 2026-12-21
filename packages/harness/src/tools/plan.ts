import type { Tool, ToolResult } from "@hl/agent-core";
import {
  PLAN_MAX_STEPS,
  PLAN_MAX_STEP_CHARS,
  PLAN_TOOL_NAME,
  type PlanStepStatus,
} from "@hl/contracts";
import { asObject, fail, InputError } from "./input.ts";

export type { PlanStepStatus } from "@hl/contracts";

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

const STATUSES: PlanStepStatus[] = ["pending", "in_progress", "done"];

function parseSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) throw new InputError("steps must be an array");
  if (raw.length === 0) throw new InputError("steps must not be empty");
  if (raw.length > PLAN_MAX_STEPS) {
    throw new InputError("steps must be at most " + PLAN_MAX_STEPS);
  }
  const steps = raw.map((item, index): PlanStep => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new InputError("steps[" + index + "] must be an object");
    }
    const entry = item as Record<string, unknown>;
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (!text) throw new InputError("steps[" + index + "].text is required");
    if (text.length > PLAN_MAX_STEP_CHARS) {
      throw new InputError(
        "steps[" + index + "].text is too long (max " + PLAN_MAX_STEP_CHARS + " chars)",
      );
    }
    const status = typeof entry.status === "string" ? entry.status : "pending";
    if (!STATUSES.includes(status as PlanStepStatus)) {
      throw new InputError("steps[" + index + "].status must be pending, in_progress or done");
    }
    return { text, status: status as PlanStepStatus };
  });
  if (steps.filter((step) => step.status === "in_progress").length > 1) {
    throw new InputError("at most one step may be in_progress");
  }
  return steps;
}

function marker(status: PlanStepStatus): string {
  if (status === "done") return "[x]";
  if (status === "in_progress") return "[~]";
  return "[ ]";
}

function formatPlan(steps: PlanStep[]): string {
  const done = steps.filter((step) => step.status === "done").length;
  const lines = steps.map(
    (step, index) => marker(step.status) + " " + (index + 1) + ". " + step.text,
  );
  const reminder =
    done === steps.length
      ? ""
      : "\n提醒：推进每一步时再次调用 update_plan 更新状态，最终回复前把已完成步骤标为 done。";
  return "计划（" + done + "/" + steps.length + " 完成）：\n" + lines.join("\n") + reminder;
}

/**
 * 外化任务计划：每次传入完整步骤列表整体覆盖，避免增量合并产生歧义。
 * content 写进对话历史供模型回看；meta.plan 供宿主与界面展示进度。
 */
export function createPlanTool(): Tool {
  return {
    name: PLAN_TOOL_NAME,
    description:
      "Create or replace the step checklist for the current task. " +
      "Pass the full list every time (it overwrites the previous plan), with each step marked pending, in_progress or done. " +
      "Call this tool AGAIN whenever a step starts or finishes: mark the step in_progress before working on it, " +
      "then mark it done and advance the next step immediately after finishing. " +
      "Never create a plan once and leave it stale; before the final reply all finished steps must be done. " +
      "At most one step may be in_progress. Use it for multi-step work so the user can follow progress; " +
      "keep 3-7 steps (at most " + PLAN_MAX_STEPS + "). Skip it for one-step tasks.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Ordered steps for the current task; the full list, not a diff",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "One short actionable step" },
              status: {
                type: "string",
                enum: STATUSES,
                description: "pending, in_progress or done",
              },
            },
            required: ["text", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
    async run(raw): Promise<ToolResult> {
      let steps: PlanStep[];
      try {
        const input = asObject(raw);
        steps = parseSteps(input.steps);
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
      const content = formatPlan(steps);
      return { ok: true, content, meta: { plan: { steps } } };
    },
  };
}
